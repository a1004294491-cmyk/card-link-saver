(() => {
// CardLinkSaver — Revenge Classic / Vendetta (Ven 兼容) 插件
// 作用：打开/下载角色卡附件链接时，自动把原帖链接通过 webhook 转发到指定频道。
// 只监听自动的“打开链接”动作；不使用 bot，不读取或修改账号凭据，不依赖复制/长按等手动操作。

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

let handling = false;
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
}

function getStore(name) {
  if (storeCache[name] !== undefined) return storeCache[name];
  let s = null;
  try { s = metro.findByStoreName(name); } catch (e) { s = null; }
  if (s) storeCache[name] = s;
  return s;
}

function getChannelInfo() {
  try {
    const Selected = getStore("SelectedChannelStore");
    const Channels = getStore("ChannelStore");
    const Guilds = getStore("GuildStore");
    const id = Selected && Selected.getChannelId ? Selected.getChannelId() : null;
    if (!id) return null;
    const ch = Channels && Channels.getChannel ? Channels.getChannel(id) : null;
    if (!ch) return { guildId: "", channelId: String(id), channelName: "", guildName: "" };
    const guildId = ch.guild_id ? String(ch.guild_id) : "";
    let guildName = "";
    if (guildId && Guilds && Guilds.getGuild) {
      try {
        const g = Guilds.getGuild(guildId);
        guildName = (g && g.name) || "";
      } catch (e) {}
    }
    return {
      guildId: guildId,
      channelId: String(ch.id || id),
      channelName: ch.name || "",
      guildName: guildName,
    };
  } catch (e) {
    return null;
  }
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

async function forward(att) {
  const fileName = att.file || att.attachmentId;
  try {
    const info = getChannelInfo();
    let label = "未知频道";
    let server = "";
    let link = att.url;
    if (info) {
      if (info.guildId) {
        let msgId = null;
        try { msgId = findSourceMessageId(info.channelId, att.key); } catch (e) {}
        link = "https://discord.com/channels/" + info.guildId + "/" + info.channelId + (msgId ? "/" + msgId : "");
        label = info.channelName || "频道";
        server = info.guildName || "";
      } else {
        link = "https://discord.com/channels/@me/" + info.channelId;
        label = info.channelName || "私信";
      }
    }
    const content = [
      "📌 原帖：" + label,
      "🔗 " + (server ? server + " › " : "") + link,
      "📎 文件：" + fileName,
      "触发：附件下载（自动）",
    ].join("\n");
    const r = await sendWebhook(content);
    try {
      storage.lastResult = new Date().toLocaleString() + " | " + fileName + " | " + (r.ok ? "已转发" : r.msg);
    } catch (e) {}
  } catch (e) {
    try {
      storage.lastResult = new Date().toLocaleString() + " | " + fileName + " | 异常：" + (e && e.message ? e.message : String(e));
    } catch (e2) {}
  }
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
      recent[att.key] = now;
      pruneRecent(now);
      forward(att);
      return;
    }
  } finally {
    handling = false;
  }
}

function patchMethod(obj, name) {
  try {
    if (!obj) return false;
    let fn;
    try { fn = obj[name]; } catch (e) { return false; }
    if (typeof fn !== "function") return false;
    for (let i = 0; i < patchedTargets.length; i++) {
      if (patchedTargets[i].obj === obj && patchedTargets[i].name === name) return false;
    }
    patchedTargets.push({ obj: obj, name: name });
    // 回调只观察参数，不返回数组所以不会修改原参数；异常在内部吞掉，避免影响正常打开链接。
    const unpatch = patcher.before(name, obj, function (args) {
      try { handleOpen(args); } catch (e) {}
    });
    if (typeof unpatch === "function") unpatchFns.push(unpatch);
    return true;
  } catch (e) {
    return false;
  }
}

function patchMany(obj, names) {
  if (!obj) return;
  for (let i = 0; i < names.length; i++) patchMethod(obj, names[i]);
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
      "保存后，点开角色卡附件的下载/打开链接会自动转发原帖，无需长按或复制。"),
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
    for (const k in recent) delete recent[k];
  },
  settings: Settings,
};
})();
