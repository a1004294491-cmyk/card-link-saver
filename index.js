(() => {
// CardLinkSaver — Revenge Classic / Vendetta (Ven 兼容) 插件
// 作用：自动把角色卡原帖链接通过 webhook 转发到指定频道。
// 触发来源（全自动，无需复制/长按）：
//   1) 点击“打开/下载”链接（附件链接打开）；
//   2) 点击机器人按钮、发送斜杠/应用指令（interaction 请求发出时即转发当前频道/子区）。
// 不使用 bot，不读取或修改账号凭据。

const { metro, plugin, patcher } = vendetta;
const storage = plugin.storage;

if (typeof storage.webhookUrl !== "string") storage.webhookUrl = "";
if (typeof storage.lastResult !== "string") storage.lastResult = "";

// 只接受 Discord 官方 webhook 地址
const WEBHOOK_RE = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/\d+\/[\w-]+/i;

// 附件链接：
//   https://cdn.discordapp.com/attachments/<频道>/<附件>/<文件名>?ex=..&is=..&hm=..
//   https://cdn.discordapp.com/ephemeral-attachments/<频道>/<附件>/<文件名>?ex=..&is=..&hm=..
//   https://media.discordapp.net/attachments/...
const CDN_RE = /https?:\/\/(?:cdn\.discordapp\.com|media\.discordapp\.net|cdn\.discordapp\.net)\/((?:ephemeral-)?attachments)\/(\d+)\/(\d+)\/([^\s"'<>?#)\]{},]{1,300})(?:\?[^\s"'<>#)\]{},]*)?/i;
const REL_RE = /(?:^|[\s"'(=:,])\/((?:ephemeral-)?attachments)\/(\d+)\/(\d+)\/([^\s"'<>?#)\]{},]{1,300})(?:\?[^\s"'<>#)\]{},]*)?/i;

// 同一次点击会经过多层链接函数（Discord -> RN Linking -> 原生模块），
// 用附件路径（忽略域名和签名参数）做短时间去重，把这些调用合并成一次转发。
const BURST_MS = 3000;
const DUPLICATE_WINDOW_MS = 20000;
const recent = {};

// 交互请求（按钮点击 / 指令调用）：POST /interactions 或 /interactions/<会话>/<回调>/callback
const INTERACTION_RE = /\/interactions(?:[\/?#]|$)/i;
// 同一子区/频道 60 秒内只转发一次：无论触发来源是打开链接、点按钮还是发指令，
// 一次获取流程里的多个动作（选附件 / 验证并获取 / 我已阅读 / 点击获取）都合并成一条。
const CHANNEL_COOLDOWN_MS = 60000;
let lastForwardByChannel = {};

let handling = false;
let handlingInteraction = false;
let unpatchFns = [];
let patchedTargets = [];
let storeCache = {};

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch (e) { return String(s); }
}

function makeAttachment(kind, channelId, attachmentId, fileEnc) {
  const kindL = String(kind || "attachments").toLowerCase();
  const file = safeDecode(fileEnc);
  return {
    kind: kindL,
    channelId: String(channelId),
    attachmentId: String(attachmentId),
    file: file,
    key: kindL + "/" + channelId + "/" + attachmentId + "/" + file.toLowerCase(),
    url: "https://cdn.discordapp.com/" + kindL + "/" + channelId + "/" + attachmentId + "/" + fileEnc,
  };
}

function findAttachment(text) {
  if (typeof text !== "string" || !text) return null;
  let s = text;
  for (let level = 0; level < 3; level++) {
    const probe = s.replace(/\\\//g, "/");
    const m = CDN_RE.exec(probe);
    if (m) return makeAttachment(m[1], m[2], m[3], m[4]);
    if (level < 2 && /%[0-9a-f]{2}/i.test(probe)) {
      let next = null;
      try { next = decodeURIComponent(probe); } catch (e) { next = null; }
      if (!next || next === probe) break;
      s = next;
    } else {
      break;
    }
  }
  const probe2 = s.replace(/\\\//g, "/");
  const r = REL_RE.exec(probe2);
  if (r) return makeAttachment(r[1], r[2], r[3], r[4]);
  return null;
}

function pushStrings(value, out, depth, budget, seen) {
  if (budget.n <= 0 || value == null || depth > 4) return;
  const t = typeof value;
  if (t === "string") {
    budget.n--;
    if (value.length >= 8 && value.length <= 50000) out.push(value);
    return;
  }
  if (t !== "object") return;
  if (seen.indexOf(value) !== -1) return;
  seen.push(value);

  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) pushStrings(value[i], out, depth + 1, budget, seen);
      return;
    }
  } catch (e) {}

  const known = ["url", "href", "uri", "link", "target", "maskedLink", "downloadUrl", "download_url", "proxy_url", "proxyUrl", "description", "title", "content", "destination", "src", "openURL", "body", "text", "data"];
  for (let k = 0; k < known.length; k++) {
    let v;
    try { v = value[known[k]]; } catch (e) { continue; }
    if (v != null) pushStrings(v, out, depth + 1, budget, seen);
  }

  if (depth <= 2) {
    let keys = [];
    try { keys = Object.keys(value); } catch (e) { keys = []; }
    for (let j = 0; j < keys.length && j < 30; j++) {
      const kk = keys[j];
      if (kk === "parent" || kk === "owner" || kk === "context" || kk === "navigation" || kk === "nativeEvent") continue;
      let vv;
      try { vv = value[kk]; } catch (e) { continue; }
      if (typeof vv === "string" || Array.isArray(vv)) pushStrings(vv, out, depth + 1, budget, seen);
    }
  }
}

function pruneRecent(now) {
  for (const k in recent) {
    if (now - recent[k] > DUPLICATE_WINDOW_MS) delete recent[k];
  }
  for (const c in lastForwardByChannel) {
    if (now - lastForwardByChannel[c] > CHANNEL_COOLDOWN_MS * 2) delete lastForwardByChannel[c];
  }
}

function channelKeyOf(info) {
  if (!info) return "";
  return (info.guildId || "@me") + "|" + info.channelId;
}

function getStore(name) {
  if (storeCache[name] !== undefined) return storeCache[name];
  let s = null;
  try { s = metro.findByStoreName(name); } catch (e) { s = null; }
  if (s) storeCache[name] = s;
  return s;
}

function getChannelById(channelId, guildIdHint) {
  try {
    const Channels = getStore("ChannelStore");
    const Guilds = getStore("GuildStore");
    let ch = null;
    if (channelId && Channels && typeof Channels.getChannel === "function") {
      try { ch = Channels.getChannel(channelId); } catch (e) { ch = null; }
    }
    const gid = String((ch && ch.guild_id) || guildIdHint || "");
    let gname = "";
    if (gid && Guilds && typeof Guilds.getGuild === "function") {
      try {
        const g = Guilds.getGuild(gid);
        gname = (g && g.name) || "";
      } catch (e) {}
    }
    return {
      guildId: gid,
      channelId: String((ch && ch.id) || channelId || ""),
      channelName: (ch && ch.name) || "",
      guildName: gname,
    };
  } catch (e) {
    return null;
  }
}

function getChannelInfo() {
  try {
    const Selected = getStore("SelectedChannelStore");
    const id = Selected && typeof Selected.getChannelId === "function" ? Selected.getChannelId() : null;
    if (!id) return null;
    return getChannelById(id, "");
  } catch (e) {
    return null;
  }
}

function permalinkOf(info, msgId) {
  if (!info) return "";
  if (info.guildId) {
    return "https://discord.com/channels/" + info.guildId + "/" + info.channelId + (msgId ? "/" + msgId : "");
  }
  return "https://discord.com/channels/@me/" + info.channelId;
}

function deepContains(value, needle, depth, seen) {
  if (value == null || depth > 6) return false;
  if (typeof value === "string") return value === needle;
  if (typeof value !== "object") return false;
  if (seen.indexOf(value) !== -1) return false;
  seen.push(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        if (deepContains(value[i], needle, depth + 1, seen)) return true;
      }
      return false;
    }
  } catch (e) {
    return false;
  }
  let keys = [];
  try { keys = Object.keys(value); } catch (e) { keys = []; }
  for (let j = 0; j < keys.length && j < 40; j++) {
    let v;
    try { v = value[keys[j]]; } catch (e) { continue; }
    if (deepContains(v, needle, depth + 1, seen)) return true;
  }
  return false;
}

// 在已加载消息里找带有该按钮 custom_id 的那条（即机器人面板消息），拿到精确的消息链接
function findMessageByCustomId(channelId, customId) {
  if (!customId) return null;
  try {
    const msgs = getLoadedMessages(channelId);
    if (!msgs || !msgs.length) return null;
    const stop = Math.max(0, msgs.length - 100);
    for (let i = msgs.length - 1; i >= stop; i--) {
      const msg = msgs[i];
      if (!msg || !msg.id) continue;
      if (deepContains({ components: msg.components, content: msg.content }, customId, 0, [])) {
        return String(msg.id);
      }
    }
  } catch (e) {}
  return null;
}

function getLoadedMessages(channelId) {
  try {
    const MS = getStore("MessageStore");
    if (!MS || typeof MS.getMessages !== "function") return [];
    const col = MS.getMessages(channelId);
    if (!col) return [];
    if (Array.isArray(col)) return col;
    if (Array.isArray(col._array)) return col._array;
    if (typeof col.toArray === "function") return col.toArray();
    const arr = [];
    if (typeof col.forEach === "function") col.forEach(function (m) { arr.push(m); });
    return arr;
  } catch (e) {
    return [];
  }
}

function messageMatchesKey(msg, key) {
  if (!msg) return false;
  const strings = [];
  pushStrings({
    content: msg.content,
    attachments: msg.attachments,
    embeds: msg.embeds,
    components: msg.components,
  }, strings, 0, { n: 160 }, []);
  for (let i = 0; i < strings.length; i++) {
    const att = findAttachment(strings[i]);
    if (att && att.key === key) return true;
  }
  return false;
}

function findSourceMessageId(channelId, key) {
  try {
    const msgs = getLoadedMessages(channelId);
    if (!msgs || !msgs.length) return null;
    const start = msgs.length - 1;
    const stop = Math.max(0, msgs.length - 100);
    for (let i = start; i >= stop; i--) {
      const msg = msgs[i];
      if (msg && msg.id && messageMatchesKey(msg, key)) return String(msg.id);
    }
  } catch (e) {}
  return null;
}

async function sendWebhook(content) {
  const url = String(storage.webhookUrl || "").trim();
  if (!url) return { ok: false, msg: "未填写 webhook 地址" };
  if (!WEBHOOK_RE.test(url)) return { ok: false, msg: "webhook 地址格式不对（需要 https://discord.com/api/webhooks/...）" };
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: "CardLinkSaver",
        content: content,
        allowed_mentions: { parse: [] },
      }),
    });
    const status = res ? res.status : 0;
    if (res && (res.ok || status === 204)) return { ok: true, msg: "发送成功" };
    return { ok: false, msg: "发送失败：HTTP " + (status || "?") };
  } catch (e) {
    return { ok: false, msg: "发送失败：" + (e && e.message ? e.message : String(e)) };
  }
}

async function dispatchForward(content, tag) {
  const r = await sendWebhook(content);
  try {
    storage.lastResult = new Date().toLocaleString() + " | " + tag + " | " + (r.ok ? "已转发" : r.msg);
  } catch (e) {}
  return r;
}

async function forward(att, infoArg) {
  const fileName = att.file || att.attachmentId;
  try {
    const info = infoArg || getChannelInfo();
    let label = "未知频道";
    let server = "";
    let link = att.url;
    if (info) {
      let msgId = null;
      if (info.guildId) {
        try { msgId = findSourceMessageId(info.channelId, att.key); } catch (e) {}
      }
      link = permalinkOf(info, msgId);
      label = info.channelName || (info.guildId ? "频道" : "私信");
      server = info.guildName || "";
    }
    const content = [
      "📌 原帖：" + label,
      "🔗 " + (server ? server + " › " : "") + link,
      "📎 文件：" + fileName,
      "触发：附件下载（自动）",
    ].join("\n");
    await dispatchForward(content, fileName);
  } catch (e) {
    try {
      storage.lastResult = new Date().toLocaleString() + " | " + fileName + " | 异常：" + (e && e.message ? e.message : String(e));
    } catch (e2) {}
  }
}

async function forwardInteraction(info, msgId, actionLabel) {
  try {
    const link = permalinkOf(info, msgId);
    const label = info.channelName || (info.guildId ? "频道" : "私信");
    const content = [
      "📌 原帖：" + label,
      "🔗 " + (info.guildName ? info.guildName + " › " : "") + link,
      "🖱 " + actionLabel,
      "触发：按钮/指令交互（自动）",
    ].join("\n");
    await dispatchForward(content, actionLabel);
  } catch (e) {
    try {
      storage.lastResult = new Date().toLocaleString() + " | " + actionLabel + " | 异常：" + (e && e.message ? e.message : String(e));
    } catch (e2) {}
  }
}

function isChannelCoolingDown(info, now) {
  const key = channelKeyOf(info);
  if (!key) return false;
  const t = lastForwardByChannel[key] || 0;
  return t > 0 && now - t < CHANNEL_COOLDOWN_MS;
}

function markChannelForwarded(info, now) {
  const key = channelKeyOf(info);
  if (key) lastForwardByChannel[key] = now;
}

function handleOpen(args) {
  if (handling) return;
  handling = true;
  try {
    const strings = [];
    pushStrings(args, strings, 0, { n: 300 }, []);
    for (let i = 0; i < strings.length; i++) {
      const att = findAttachment(strings[i]);
      if (!att) continue;
      const now = Date.now();
      if (now - (recent[att.key] || 0) < BURST_MS) return;
      const info = getChannelInfo();
      if (isChannelCoolingDown(info, now)) return;
      recent[att.key] = now;
      markChannelForwarded(info, now);
      pruneRecent(now);
      forward(att, info);
      return;
    }
  } finally {
    handling = false;
  }
}

// 解析交互请求：type 2 = 应用/斜杠指令，type 3 = 消息组件（按钮）点击
function parseInteractionPayload(url, rawBody) {
  if (typeof url !== "string" || !INTERACTION_RE.test(url)) return null;
  if (rawBody == null) return null;
  let payload = rawBody;
  if (typeof payload === "string") {
    try { payload = JSON.parse(payload); } catch (e) { return null; }
  }
  if (!payload || typeof payload !== "object") return null;
  if (payload.type === undefined) {
    let inner = null;
    try { inner = payload.body !== undefined ? payload.body : payload.data; } catch (e) { inner = null; }
    if (typeof inner === "string") {
      try { inner = JSON.parse(inner); } catch (e) { inner = null; }
    }
    if (inner && typeof inner === "object") payload = inner;
  }
  const type = Number(payload.type);
  if (type !== 2 && type !== 3) return null;
  let data = payload.data;
  if (typeof data === "string") {
    try { data = JSON.parse(data); } catch (e) { data = null; }
  }
  if (!data || typeof data !== "object") data = {};
  const customId = typeof data.custom_id === "string" ? data.custom_id : "";
  const cmdName = typeof data.name === "string" ? data.name : "";
  if (type === 2 && !cmdName) return null;
  return {
    type: type,
    customId: customId,
    cmdName: cmdName,
    channelId: typeof payload.channel_id === "string" ? payload.channel_id : "",
    guildId: typeof payload.guild_id === "string" ? payload.guild_id : "",
  };
}

function handleInteraction(url, body) {
  if (handlingInteraction) return;
  handlingInteraction = true;
  try {
    const ix = parseInteractionPayload(url, body);
    if (!ix) return;
    let info = null;
    if (ix.channelId) info = getChannelById(ix.channelId, ix.guildId);
    if (!info || !info.channelId) info = getChannelInfo();
    if ((!info || !info.channelId) && ix.channelId) {
      info = { guildId: ix.guildId ? String(ix.guildId) : "", channelId: String(ix.channelId), channelName: "", guildName: "" };
    }
    if (!info || !info.channelId) return;
    const now = Date.now();
    if (isChannelCoolingDown(info, now)) return;
    const channelKey = channelKeyOf(info);
    let msgId = null;
    if (ix.type === 3 && ix.customId) {
      try { msgId = findMessageByCustomId(info.channelId, ix.customId); } catch (e) { msgId = null; }
    }
    const actionLabel = ix.type === 3
      ? ("按钮：" + (ix.customId || "组件交互"))
      : ("指令：/" + ix.cmdName);
    const dedupeKey = "ix|" + channelKey + "|" + ix.type + "|" + actionLabel + "|" + (msgId || "");
    if (now - (recent[dedupeKey] || 0) < BURST_MS) return;
    recent[dedupeKey] = now;
    markChannelForwarded(info, now);
    pruneRecent(now);
    forwardInteraction(info, msgId, actionLabel);
  } catch (e) {
  } finally {
    handlingInteraction = false;
  }
}

function observeInteractionArgs(args) {
  if (!args || !args.length) return;
  let url = "";
  let body = null;
  for (let i = 0; i < args.length && i < 5; i++) {
    const a = args[i];
    if (typeof a === "string") {
      if (INTERACTION_RE.test(a)) { url = a; body = args[i + 1]; break; }
      continue;
    }
    if (a && typeof a === "object") {
      let u = "";
      try { u = a.url || a.path || a.endpoint || ""; } catch (e) { u = ""; }
      if (typeof u === "string" && INTERACTION_RE.test(u)) {
        url = u;
        try { body = a.body !== undefined ? a.body : a.data; } catch (e) { body = null; }
        break;
      }
    }
  }
  if (!url) return;
  handleInteraction(url, body);
}

// 兜底层：Discord 的网络请求最终都会走全局 fetch / XMLHttpRequest
function wrapFetch() {
  try {
    const g = typeof globalThis !== "undefined" ? globalThis : null;
    if (!g) return;
    const orig = g.fetch;
    if (typeof orig !== "function" || orig.__cardLinkSaverWrap) return;
    const wrapped = function (input, init) {
      try {
        let url = "";
        if (typeof input === "string") url = input;
        else if (input && typeof input.url === "string") url = input.url;
        if (url && INTERACTION_RE.test(url)) {
          let body = init && init.body;
          if (body == null && input && typeof input === "object" && "body" in input) body = input.body;
          handleInteraction(url, body);
        }
      } catch (e) {}
      return orig.apply(this, arguments);
    };
    try { wrapped.__cardLinkSaverWrap = true; } catch (e) {}
    g.fetch = wrapped;
    unpatchFns.push(function () {
      try { if (g.fetch === wrapped) g.fetch = orig; } catch (e) {}
    });
  } catch (e) {}
}

function wrapXHR() {
  try {
    const g = typeof globalThis !== "undefined" ? globalThis : null;
    if (!g) return;
    const X = g.XMLHttpRequest;
    if (!X || !X.prototype || X.prototype.__cardLinkSaverWrap) return;
    const proto = X.prototype;
    const origOpen = proto.open;
    const origSend = proto.send;
    if (typeof origOpen !== "function" || typeof origSend !== "function") return;
    const wrappedOpen = function (method, url) {
      try {
        this.__cardLinkSaverUrl = typeof url === "string" ? url : (url && url.url ? String(url.url) : "");
      } catch (e) {}
      return origOpen.apply(this, arguments);
    };
    const wrappedSend = function (body) {
      try {
        const url = this && this.__cardLinkSaverUrl;
        if (url && INTERACTION_RE.test(url)) handleInteraction(url, body);
      } catch (e) {}
      return origSend.apply(this, arguments);
    };
    proto.open = wrappedOpen;
    proto.send = wrappedSend;
    try { proto.__cardLinkSaverWrap = true; } catch (e) {}
    unpatchFns.push(function () {
      try {
        if (proto.open === wrappedOpen) proto.open = origOpen;
        if (proto.send === wrappedSend) proto.send = origSend;
        try { delete proto.__cardLinkSaverWrap; } catch (e) {}
      } catch (e) {}
    });
  } catch (e) {}
}

function installInteractionHooks() {
  wrapFetch();
  wrapXHR();
  // Discord REST 模块（存在时顺带挂钩；与 fetch/XHR 重复观察由去重合并成 1 条）
  const apiSignatures = [["getAPIBase"], ["getAPIBaseWithoutVersion"], ["getAPIBase", "post"]];
  for (let i = 0; i < apiSignatures.length; i++) {
    let found = null;
    try { found = metro.findByProps.apply(metro, apiSignatures[i]); } catch (e) { found = null; }
    if (!found) continue;
    patchMethod(found, "post", observeInteractionArgs);
    patchMethod(found, "request", observeInteractionArgs);
  }
}

function patchMethod(obj, name, observe) {
  try {
    if (!obj) return false;
    let fn;
    try { fn = obj[name]; } catch (e) { return false; }
    if (typeof fn !== "function") return false;
    for (let i = 0; i < patchedTargets.length; i++) {
      if (patchedTargets[i].obj === obj && patchedTargets[i].name === name) return false;
    }
    patchedTargets.push({ obj: obj, name: name });
    // 回调只观察参数，不返回数组所以不会修改原参数；异常在内部吞掉，避免影响正常链接/交互。
    const unpatch = patcher.before(name, obj, function (args) {
      try {
        if (typeof observe === "function") observe(args);
        else handleOpen(args);
      } catch (e) {}
    });
    if (typeof unpatch === "function") unpatchFns.push(unpatch);
    return true;
  } catch (e) {
    return false;
  }
}

function patchMany(obj, names, observe) {
  if (!obj) return;
  for (let i = 0; i < names.length; i++) patchMethod(obj, names[i], observe);
}

function installHooks() {
  const common = (metro && metro.common) || {};
  const RN = common.ReactNative || null;

  const nativeMethods = [
    "openURL", "openUrl", "openURLWithFallback", "openURLWithCallback",
    "openURLWithOptions", "openExternalURL", "launchURL", "launchIntent", "openIntent",
  ];
  const moduleMethods = [
    "openURL", "openUrl", "openDeeplink", "openURLWithFallback", "openURLWithCallback",
  ];

  // 1) React Native Linking
  try { if (RN && RN.Linking) patchMany(RN.Linking, ["openURL", "openUrl"]); } catch (e) {}

  // 2) 原生链接模块的 JS 代理层（所有打开外部链接最终都汇到这里）
  try {
    const nm = RN && RN.NativeModules;
    if (nm) {
      let keys = [];
      try { keys = Object.keys(nm); } catch (e) { keys = []; }
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (!/link|intent|browser|tab|url/i.test(k)) continue;
        let mod = null;
        try { mod = nm[k]; } catch (e) {}
        patchMany(mod, nativeMethods);
      }
    }
  } catch (e) {}

  try {
    const tmr = RN && RN.TurboModuleRegistry;
    const tnames = ["LinkingManager", "IntentAndroid", "Linking", "DCDLinkingManager", "CustomTabsManager", "DCDBrowserManager"];
    if (tmr && typeof tmr.get === "function") {
      for (let t = 0; t < tnames.length; t++) {
        let tm = null;
        try { tm = tmr.get(tnames[t]); } catch (e) {}
        patchMany(tm, nativeMethods);
      }
    }
  } catch (e) {}

  // 3) Discord 自身的链接分发函数（按属性签名定位，避免全量扫描）
  const signatures = [
    ["openURL", "canOpenURL"],
    ["openURL", "openDeeplink"],
    ["openURLWithFallback"],
    ["openURLWithCallback"],
    ["openURL", "openURLWithFallback"],
  ];
  for (let s = 0; s < signatures.length; s++) {
    let found = null;
    try { found = metro.findByProps.apply(metro, signatures[s]); } catch (e) { found = null; }
    patchMany(found, moduleMethods);
  }

  // 4) 交互请求（按钮点击 / 指令调用）
  try { installInteractionHooks(); } catch (e) {}
}

function Settings() {
  const React = metro.common.React;
  const RN = metro.common.ReactNative;
  if (!React || !RN) return null;

  const statusState = React.useState(storage.lastResult || "");
  const status = statusState[0];
  const setStatus = statusState[1];
  const inputState = React.useState(storage.webhookUrl || "");
  const input = inputState[0];
  const setInput = inputState[1];

  function save() {
    const v = String(input || "").trim();
    storage.webhookUrl = v;
    setStatus(v ? "已保存" : "已清空");
    return v;
  }

  function test() {
    const v = save();
    if (!v) return;
    setStatus("发送中…");
    sendWebhook("CardLinkSaver 测试消息：webhook 连接正常").then(function (r) {
      setStatus(r.msg);
      try { if (RN.Alert && RN.Alert.alert) RN.Alert.alert("CardLinkSaver", r.msg); } catch (e) {}
    });
  }

  return React.createElement(RN.View, { style: { padding: 16 } },
    React.createElement(RN.Text, { style: { marginBottom: 8 } }, "Webhook URL（私人频道 webhook）"),
    React.createElement(RN.TextInput, {
      value: input,
      placeholder: "https://discord.com/api/webhooks/...",
      autoCapitalize: "none",
      autoCorrect: false,
      onChangeText: function (v) { setInput(v); storage.webhookUrl = String(v || "").trim(); },
      onEndEditing: function (e) { const v = String((e && e.nativeEvent && e.nativeEvent.text) || "").trim(); setInput(v); storage.webhookUrl = v; },
      style: { borderWidth: 1, borderColor: "#888", borderRadius: 8, padding: 10 },
    }),
    React.createElement(RN.TouchableOpacity, {
      style: { marginTop: 12, padding: 10, backgroundColor: "#5865F2", borderRadius: 8 },
      onPress: save,
    }, React.createElement(RN.Text, { style: { color: "#fff", textAlign: "center" } }, "保存")),
    React.createElement(RN.TouchableOpacity, {
      style: { marginTop: 12, padding: 10, backgroundColor: "#5865F2", borderRadius: 8 },
      onPress: test,
    }, React.createElement(RN.Text, { style: { color: "#fff", textAlign: "center" } }, "发送测试")),
    React.createElement(RN.Text, { style: { marginTop: 12, opacity: 0.7 } },
      "保存后，点开角色卡附件链接，或点击机器人按钮/发送获取指令时，会自动转发当前频道/子区的原帖链接。"),
    status ? React.createElement(RN.Text, { style: { marginTop: 12 } }, status) : null
  );
}

return {
  onLoad: function () {
    storeCache = {};
    installHooks();
  },
  onUnload: function () {
    for (let i = 0; i < unpatchFns.length; i++) {
      try { unpatchFns[i](); } catch (e) {}
    }
    unpatchFns = [];
    patchedTargets = [];
    storeCache = {};
    lastForwardByChannel = {};
    for (const k in recent) delete recent[k];
  },
  settings: Settings,
};
})();
