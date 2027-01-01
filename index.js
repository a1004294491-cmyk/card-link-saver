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
  const u = String(rawUrl || "");
  if (!/cdn\.discordapp\.com|media\.discordcdn\.net/.test(u)) return;
  if (!/\.(png|json|charx|webp|zip)(\?|$)/i.test(u)) return;
  const fileName = decodeURIComponent(u.split("/").pop()?.split("?")[0] || "");
  forward(fileName);
}

return {
  onLoad() {
    // Hook URL opening (attachment tap -> browser/download)
    try {
      const Linking = findByProps("openURL", "canOpenURL");
      if (Linking?.openURL) unpatches.push(patcher.before("openURL", Linking, (args) => maybeDownload(args[0])));
    } catch (e) {}
    try {
      const Browser = findByProps("openURLWithFallback");
      if (Browser?.openURLWithFallback) unpatches.push(patcher.before("openURLWithFallback", Browser, (args) => maybeDownload(args[0])));
    } catch (e) {}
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
          onChangeText: function (v) { storage.webhookUrl = v.trim(); },
          style: { borderWidth: 1, borderColor: "#888", borderRadius: 8, padding: 10 }
        })
      );
    } catch (e) { return null; }
  },
};
})();
