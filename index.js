(() => {
// CardLinkSaver — Vendetta/Bunny/Revenge (Ven类) 插件
// 监听打开附件链接（CDN 下载），把当前子区原帖链接+标题用 webhook 发到私人频道。
// 不碰 token/cookie。设置里填 webhookUrl。
const { metro, plugin, patcher } = vendetta;
const { findByStoreName, findByProps } = metro;
const storage = plugin.storage;
if (storage.webhookUrl === undefined) storage.webhookUrl = "";
if (storage.onlyThreads === undefined) storage.onlyThreads = true;
if (storage.keywords === undefined) storage.keywords = "下载,自取,领取,download";

let unpatches = [];
const lastSent = {};

function currentChannel() {
  try {
    const Selected = findByStoreName("SelectedChannelStore");
    const Channels = findByStoreName("ChannelStore");
    const Guilds = findByStoreName("GuildStore");
    const id = Selected?.getChannelId?.();
    const ch = id && Channels?.getChannel?.(id);
    if (!ch) return null;
    return {
      guildId: ch.guild_id || "",
      channelId: ch.id,
      channelName: ch.name || "",
      guildName: ch.guild_id ? (Guilds?.getGuild?.(ch.guild_id)?.name || "") : "",
      isThread: ch.type === 11 || ch.type === 12,
    };
  } catch (e) { return null; }
}

async function sendWebhook(content) {
  const url = (storage.webhookUrl || "").trim();
  if (!url) return { ok: false, msg: "webhook 没填喵，先粘贴地址再点保存" };
  if (!/^https:\/\/(discord\.com|discordapp\.com)\/api\/webhooks\//.test(url)) return { ok: false, msg: "webhook 地址不对喵，要 https://discord.com/api/webhooks/ 开头" };
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "CardLinkSaver", content }),
    });
    if (res && (res.ok || res.status === 204)) return { ok: true, msg: "发送成功喵，去私人频道看看" };
    return { ok: false, msg: "发送失败，HTTP " + (res ? res.status : "?") + "，webhook 可能已删/填错" };
  } catch (e) {
    console.error("[CardLinkSaver]", e);
    return { ok: false, msg: "发送失败喵：" + (e && e.message ? e.message : e) };
  }
}

async function forward(fileName) {
  const info = currentChannel();
  if (!info || !info.guildId || !info.channelId) return;
  const now = Date.now();
  // 同频道同文件 4 秒只发一次：一次下载会被多个钩子重复触发
  const dedupKey = info.channelId + "|" + (fileName || "");
  if (now - (lastSent[dedupKey] || 0) < 8000) return;
  lastSent[dedupKey] = now;
  // 清掉过期记录，避免 lastSent 无限涨
  for (const k in lastSent) { if (k !== dedupKey && now - lastSent[k] >= 8000) delete lastSent[k]; }
  lastSent[dedupKey] = now;
  const link = `https://discord.com/channels/${info.guildId}/${info.channelId}`;
  const content = [
    `📌 原帖：${info.channelName}`,
    `🔗 ${info.guildName ? info.guildName + " › " : ""}${link}`,
    fileName ? `文件：${fileName}` : "",
    "触发：附件下载（手机）",
  ].filter(Boolean).join("\n");
  var r = await sendWebhook(content); if (!r.ok) delete lastSent[dedupKey];
}

function extractUrls(v, out, depth) {
  if (!v || depth > 3) return out;
  if (typeof v === "string") { out.push(v); return out; }
  if (Array.isArray(v)) { v.forEach(function (x) { extractUrls(x, out, depth + 1); }); return out; }
  if (typeof v === "object") {
    ["href","url","uri","link","target","maskedLink","downloadUrl","proxy_url","proxyUrl","description","title"].forEach(function (k) { if (v[k]) extractUrls(v[k], out, depth + 1); });
  }
  return out;
}
function maybeDownload() {
  var urls = [];
  for (var i = 0; i < arguments.length; i++) extractUrls(arguments[i], urls, 0);
  for (var j = 0; j < urls.length; j++) {
    var u = urls[j];
    if (!/cdn\.discordapp\.com|media\.discordcdn\.net/.test(u)) continue;
    if (!/\/attachments\//.test(u) && !/\.(png|json|charx|webp|zip)(\?|$)/i.test(u)) continue;
    var fileName = "";
    try { fileName = decodeURIComponent(u.split("/").pop().split("?")[0] || ""); } catch (e) {}
    storage.lastTrigger = u.slice(0, 120);
    forward(fileName);
    return;
  }
}
function hook(obj, name) {
  try {
    if (obj && typeof obj[name] === "function") unpatches.push(patcher.before(name, obj, function (args) { maybeDownload.apply(null, args || []); }));
  } catch (e) {}
}
var HOOK_NAMES = ["openURL","openUrl","openURLWithFallback","openMaskedLink","handleMaskedLink","handleURL","handleUrl","openExternalLink","openLink","navigateToURL","openBrowser","launchURL"];
function hookAll() {
  HOOK_NAMES.forEach(function (name) {
    try { hook(findByProps(name), name); } catch (e) {}
    try {
      if (metro.findAll) metro.findAll(function (m) { return m && typeof m[name] === "function"; }).forEach(function (m) { hook(m, name); });
    } catch (e) {}
  });
  try { hook(findByProps("openURL", "canOpenURL"), "openURL"); } catch (e) {}
  try { hook(metro.common.ReactNative && metro.common.ReactNative.Linking, "openURL"); } catch (e) {}
  try { hook(findByProps("setString", "getString"), "setString"); } catch (e) {}
  try { hook(metro.common.ReactNative && metro.common.ReactNative.Clipboard, "setString"); } catch (e) {}
}


function hookNative() {
  try {
    var RN = metro.common.ReactNative;
    var mods = [];
    if (RN && RN.NativeModules) Object.keys(RN.NativeModules).forEach(function(k){ mods.push(RN.NativeModules[k]); });
    try { var TMR = RN && RN.TurboModuleRegistry; ["LinkingManager","Linking","IntentAndroid","DCDLinkingManager"].forEach(function(n){ try{ var m=TMR&&TMR.get&&TMR.get(n); if(m)mods.push(m);}catch(e){} }); } catch(e){}
    mods.forEach(function(m){ HOOK_NAMES.concat(["openURLWithCallback","launchIntent","openIntent"]).forEach(function(n){ hook(m,n); }); });
  } catch(e){}
  try {
    var FD = findByProps("dispatch","subscribe") || findByStoreName("FluxDispatcher");
    if (FD && FD.dispatch) unpatches.push(patcher.before("dispatch", FD, function(args){ try{ maybeDownload(args[0]); }catch(e){} }));
  } catch(e){}
}
function channelHasCdn() {
  try {
    var info=currentChannel(); if(!info) return "";
    var MS=findByStoreName("MessageStore"); var msgs=MS&&MS.getMessages&&MS.getMessages(info.channelId);
    var arr=(msgs&&msgs._array)||msgs||[];
    for(var i=arr.length-1;i>=0 && i>arr.length-30;i--){ var msg=arr[i]||{}; var urls=[]; extractUrls(msg.content,urls,0); (msg.attachments||[]).forEach(function(a){ extractUrls(a,urls,0); }); (msg.embeds||[]).forEach(function(e){ extractUrls(e,urls,0); }); for(var j=0;j<urls.length;j++){ var m=String(urls[j]).match(/https?:\/\/cdn\.discordapp\.com\/attachments\/[^\s"\\)]+/); if(m) return m[0]; } }
  } catch(e){}
  return "";
}
function hookAppState() {
  try {
    var RN=metro.common.ReactNative; var AS=RN&&RN.AppState; if(!AS||!AS.addEventListener) return;
    var sub=AS.addEventListener("change", function(state){
      if(state==="background"||state==="inactive"){ var u=channelHasCdn(); if(u) maybeDownload(u); }
    });
    unpatches.push(function(){ try{ sub&&sub.remove&&sub.remove(); }catch(e){} });
  } catch(e){}
}

return {
  onLoad() { hookAll(); hookNative(); hookAppState(); },
  onUnload() { unpatches.forEach(u => { try { u(); } catch (e) {} }); unpatches = []; },
  settings: function Settings() {
    var React = metro.common.React;
    var RN = metro.common.ReactNative;
    if (!React || !RN) return null;
    var state = React.useState("");
    var status = state[0], setStatus = state[1];
    var inputState = React.useState(storage.webhookUrl || "");
    var input = inputState[0], setInput = inputState[1];
    function save() {
      storage.webhookUrl = (input || "").trim();
      setStatus(storage.webhookUrl ? "已保存喵" : "已清空喵");
      return storage.webhookUrl;
    }
    function test() {
      save();
      setStatus("发送中喵…");
      // 测试不走 forward：不查当前频道/子区/防抖，设置页也能发
      sendWebhook("CardLinkSaver 测试喵，看到这条说明 webhook 通了").then(function (r) {
        setStatus(r.msg);
        try { if (RN.Alert) RN.Alert.alert("CardLinkSaver", r.msg); } catch (e) {}
      });
    }
    return React.createElement(RN.View, { style: { padding: 16 } },
      React.createElement(RN.Text, { style: { marginBottom: 8 } }, "Webhook URL（私人频道 webhook）"),
      React.createElement(RN.TextInput, {
        value: input,
        placeholder: "https://discord.com/api/webhooks/...",
        autoCapitalize: "none",
        autoCorrect: false,
        onChangeText: function (v) { setInput(v); storage.webhookUrl = v.trim(); },
        onEndEditing: function (e) { var v = (e.nativeEvent.text || "").trim(); setInput(v); storage.webhookUrl = v; },
        style: { borderWidth: 1, borderColor: "#888", borderRadius: 8, padding: 10 }
      }),
      React.createElement(RN.TouchableOpacity, { style: { marginTop: 12, padding: 10, backgroundColor: "#5865F2", borderRadius: 8 }, onPress: save },
        React.createElement(RN.Text, { style: { color: "#fff", textAlign: "center" } }, "保存")),
      React.createElement(RN.TouchableOpacity, { style: { marginTop: 12, padding: 10, backgroundColor: "#5865F2", borderRadius: 8 }, onPress: test },
        React.createElement(RN.Text, { style: { color: "#fff", textAlign: "center" } }, "发送测试")),
      status ? React.createElement(RN.Text, { style: { marginTop: 12 } }, status) : null
    );
  },
};
})();
