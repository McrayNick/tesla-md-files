
const fs = require('fs');
const os = require('os');
const { getSettings } = require('../database/config');
const handler = require('../lib/handler');
const { generateWAMessageFromContent, prepareWAMessageMedia, proto } = require('@whiskeysockets/baileys');

const REPO_URL = process.env.REPO_URL || 'https://github.com/ignatiusmkuu-spec/Tesla-bot';
const REPO_BUTTON = process.env.REPO_BUTTON || 'SOURCE-CODE';

function toBold(text) {
  return String(text).split('').map((c) => {
    const code = c.charCodeAt(0);
    if (code >= 65 && code <= 90) return String.fromCodePoint(0x1d5d4 + code - 65);
    if (code >= 97 && code <= 122) return String.fromCodePoint(0x1d5ee + code - 97);
    if (code >= 48 && code <= 57) return String.fromCodePoint(0x1d7ec + code - 48);
    return c;
  }).join('');
}

function toBoldItalic(text) {
  return String(text).split('').map((c) => {
    const code = c.charCodeAt(0);
    if (code >= 65 && code <= 90) return String.fromCodePoint(0x1d63c + code - 65);
    if (code >= 97 && code <= 122) return String.fromCodePoint(0x1d656 + code - 97);
    return c;
  }).join('');
}

const CATEGORY_ORDER = ['settings', 'general', 'group', 'downloads', 'ai', 'media', 'logos', 'tools', 'fun', 'sports', 'coding', 'owner', 'prank'];

function commandsByCategory() {
  const byCategory = {};
  for (const plugin of handler.listPlugins()) {
    const category = plugin.category || 'misc';
    if (category === 'menu') continue;
    const names = Array.isArray(plugin.command) ? plugin.command : [plugin.command];
    if (!names[0]) continue;
    (byCategory[category] ||= []).push(names[0]);
  }

  const ordered = {};
  const categories = Object.keys(byCategory);
  const rank = (c) => (CATEGORY_ORDER.includes(c) ? CATEGORY_ORDER.indexOf(c) : CATEGORY_ORDER.length);
  categories.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  for (const category of categories) ordered[category] = byCategory[category];
  return ordered;
}

function ramUsage() {
  const used = process.memoryUsage().rss / 1024 / 1024;
  const total = os.totalmem() / 1024 / 1024 / 1024;
  return `${used.toFixed(0)} MB / ${total.toFixed(1)} GB`;
}

function nairobiDay() {
  return new Date().toLocaleString('en-US', { weekday: 'long', timeZone: 'Africa/Nairobi' });
}

function latencyOf(m, dreadedspeed) {
  const sent = Number(m && m.messageTimestamp && m.messageTimestamp.low !== undefined ? m.messageTimestamp.low : m && m.messageTimestamp);
  const latency = Number.isFinite(sent) && sent > 0 ? Date.now() - sent * 1000 : null;
  return latency !== null && latency >= 0 && latency < 60000 ? latency : Math.round(Number(dreadedspeed) || 0);
}

function buildMenu({ botname, greeting, pushname, prefix, mode, time, speed }) {
  const byCategory = commandsByCategory();
  const total = Object.values(byCategory).reduce((sum, names) => sum + names.length, 0);
  const line = '━━━━━━━━━━━━━━━━━━';
  let menu = `${greeting}\n\n`;
  menu += `╔═════〚 ${toBold(botname)} 〛═════╗\n`;
  menu += `║■╭═╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍\n`;
  menu += `║■┃ ${toBold('User')} : ${pushname}\n`;
  menu += `║■┃ ${toBold('Prefix')} : 【 ${prefix} 】\n`;
  menu += `║■┃ ${toBold('Mode')} : ${String(mode).toUpperCase()}\n`;
  menu += `║■┃ ${toBold('Commands')} : ${total}\n`;
  menu += `║■┃ ${toBold('Speed')} :   ${speed} 𝗠𝘀\n`;
  menu += `║■┃ ${toBold('Time')} : ${time} on ${nairobiDay()}\n`;
  menu += `║■┃ ${toBold('RAM used')} :  ${ramUsage()}\n`;
  menu += `║■╰═╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍\n`;
  menu += `╚═════════════════════╝\n\n`;

  for (const [category, names] of Object.entries(byCategory)) {
    menu += `┌───── 「 ${toBold(category.toUpperCase())} 」 ──┈⊸\n`;
    for (const name of [...names].sort()) menu += `│ │○➛ ${name}\n`;
    menu += `└──────────────┈⊸\n\n`;
  }

  menu += `╭${line}╮\n`;
  menu += ` ${toBoldItalic('✨️A bot beyond the stars✨️')}\n`;
  menu += `╰${line}╯`;
  return { menu, total };
}

async function sendMenuWithButton(client, chat, quoted, { body, footer, media }) {
  const button = {
    name: 'cta_url',
    buttonParamsJson: JSON.stringify({ display_text: REPO_BUTTON, url: REPO_URL, merchant_url: REPO_URL }),
  };
  let header = proto.Message.InteractiveMessage.Header.create({ hasMediaAttachment: false });
  if (media) {
    const prepared = await prepareWAMessageMedia(media, { upload: client.waUploadToServer });
    header = proto.Message.InteractiveMessage.Header.create({ hasMediaAttachment: true, ...prepared });
  }
  const message = generateWAMessageFromContent(chat, {
    viewOnceMessage: {
      message: {
        messageContextInfo: { deviceListMetadata: {}, deviceListMetadataVersion: 2 },
        interactiveMessage: proto.Message.InteractiveMessage.create({
          header,
          body: proto.Message.InteractiveMessage.Body.create({ text: body }),
          footer: proto.Message.InteractiveMessage.Footer.create({ text: footer }),
          nativeFlowMessage: proto.Message.InteractiveMessage.NativeFlowMessage.create({ buttons: [button], messageParamsJson: '' }),
        }),
      },
    },
  }, { quoted, userJid: client.user.id });
  const additionalNodes = [{
    tag: 'biz',
    attrs: {},
    content: [{
      tag: 'interactive',
      attrs: { type: 'native_flow', v: '1' },
      content: [{ tag: 'native_flow', attrs: { v: '9', name: 'mixed' } }],
    }],
  }];
  await client.relayMessage(chat, message.message, { messageId: message.key.id, additionalNodes });
}

module.exports = [
  
  {
    command: ['menu'],
    aliases: ['help'],
    description: 'Show the command list',
    category: 'menu',
    handler: async (client, m, { botname, from, getGreeting, getCurrentTimeInNairobi, menutype, mp3d, prefix, pushname, dreadedspeed }) => {
      const type = String(menutype || 'TEXT').toUpperCase();
      const chat = m.chat || from;
      let mode = 'public';
      try {
        mode = String((await getSettings()).mode || 'public');
      } catch (error) {
        console.error('[menu] could not read the mode:', error.message);
      }
      const { menu } = buildMenu({
        botname,
        greeting: `${toBold('Hey there')}, ${getGreeting()}`,
        pushname,
        prefix,
        mode,
        time: getCurrentTimeInNairobi(),
        speed: latencyOf(m, dreadedspeed),
      });

      const footer = `Made On Earth By Humans`;
      const sendText = () => client.sendMessage(chat, { text: menu }, { quoted: m });

      try {
        if (typeof mp3d === 'function') await mp3d();
      } catch (error) {
        console.error('[menu] could not send the menu song:', error.message);
      }

      const videoPath = ['./media/menu.mp4', './menu.mp4'].find((file) => fs.existsSync(file));
      let media = null;
      if (type === 'VIDEO' && videoPath) media = { video: fs.readFileSync(videoPath), gifPlayback: true };
      else if (type === 'IMAGE') media = { image: { url: 'https://u.pone.rs/cuaydlcx.jpg' } };

      const isGroup = String(chat).endsWith('@g.us');
      const dmButton = String(process.env.DM_BUTTON || 'on').toLowerCase() !== 'off';

      try {
        if (isGroup || dmButton) {
          await sendMenuWithButton(client, chat, m, { body: menu, footer, media });
        } else {
          const link = `\n\n🔗 ${REPO_BUTTON}: ${REPO_URL}`;
          let content = { text: menu + link };
          if (media && media.video) content = { video: media.video, gifPlayback: true, caption: menu + link };
          else if (media && media.image) content = { image: media.image, caption: menu + link };
          await client.sendMessage(chat, content, { quoted: m });
        }
      } catch (error) {
        console.error('[menu] menu send failed:', error.message || error);
        try {
          await sendText();
        } catch (fallbackError) {
          console.error('[menu] send failed:', fallbackError.message);
        }
      }
    },
  },
];
