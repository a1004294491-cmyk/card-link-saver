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

async function forward(fileName) {
  const url = (storage.webhookUrl || "").trim();
  if (!/^https:\/\/(discord\.com|discordapp\.com)\/api\/webhooks\//.test(url)) return;
  const info = currentChannel();
  if (!info?.guildId) return;
  if (storage.onlyThreads && !info.isThread) return;
  const now = Date.now();
  if (now - (lastSent[info.channelId] || 0) < 60000) return;
  lastSent[info.channelId] = now;
  const link = `https://discord.com/channels/${info.guildId}/${info.channelId}`;
  const content = [
    `📌 原帖：${info.channelName}`,
    `🔗 ${info.guildName ? info.guildName + " › " : ""}${link}`,
    fileName ? `文件：${fileName}` : "",
    "触发：附件下载（手机）",
  ].filter(Boolean).join("\n");
  try {
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "CardLinkSaver", content }),
    });
  } catch (e) { console.error("[CardLinkSaver]", e); }
}

function maybeDownload(rawUrl) {
  var u = String(rawUrl || "");
  if (!/cdn\.discordapp\.com|media\.discordcdn\.net/.test(u)) return;
  if (!/\/attachments\//.test(u) && !/\.(png|json|charx|webp|zip)(\?|$)/i.test(u)) return;
  var fileName = "";
  try { fileName = decodeURIComponent(u.split("/").pop().split("?")[0] || ""); } catch (e) {}
  forward(fileName);
}
function hook(obj, name) {
  try {
    if (obj && typeof obj[name] === "function") unpatches.push(patcher.before(name, obj, function (args) { maybeDownload(args && args[0]); }));
  } catch (e) {}
}

return {
  onLoad() {
    // Hook URL opening (attachment tap -> browser/download)
    // 机器人面板「打开下载链接」是 masked link，走 Discord 内部 LinkingUtils，不一定是 RN Linking，全钩
    try { hook(findByProps("openURL", "canOpenURL"), "openURL"); } catch (e) {}
    try { hook(findByProps("openURLWithFallback"), "openURLWithFallback"); } catch (e) {}
    try { hook(findByProps("openURL"), "openURL"); } catch (e) {}
    try { hook(metro.common.ReactNative && metro.common.ReactNative.Linking, "openURL"); } catch (e) {}
    try {
      if (metro.findAll) metro.findAll(function (m) { return m && typeof m.openURL === "function"; }).forEach(function (m) { hook(m, "openURL"); });
    } catch (e) {}
    // 复制下载链接也算触发
    try { hook(findByProps("setString", "getString"), "setString"); } catch (e) {}
    try { hook(metro.common.ReactNative && metro.common.ReactNative.Clipboard, "setString"); } catch (e) {}
  },
  onUnload() { unpatches.forEach(u => { try { u(); } catch (e) {} }); unpatches = []; },
  settings: function Settings() {
    try {
      var React = metro.common.React;
      var RN = metro.common.ReactNative;
      if (!React || !RN) return null;
      return React.createElement(RN.View, { style: { padding: 16 } },
        React.createElement(RN.Text, { style: { marginBottom: 8 } }, "Webhook URL（私人频道 webhook）"),
        React.createElement(RN.TextInput, {
          defaultValue: storage.webhookUrl || "",
          placeholder: "https://discord.com/api/webhooks/...",
          autoCapitalize: "none",
          autoCorrect: false,
          onChangeText: function (v) { storage.webhookUrl = v.trim(); }, onEndEditing: function (e) { storage.webhookUrl = (e.nativeEvent.text || "").trim(); },
          style: { borderWidth: 1, borderColor: "#888", borderRadius: 8, padding: 10 }
        }),
        React.createElement(RN.TouchableOpacity, { style: { marginTop: 12, padding: 10, backgroundColor: "#5865F2", borderRadius: 8 }, onPress: function () { forward("测试"); } },
          React.createElement(RN.Text, { style: { color: "#fff", textAlign: "center" } }, "发送测试"))
      );
    } catch (e) { return null; }
  },
};
})();
