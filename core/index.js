const sessionName = 'session';
const session = process.env.SESSION || '';
const botname = "TESLA-MD";
const port = process.env.PORT || 5000;
let botStatus = 'starting';
let sessionInitialized = false;
let databaseInitialized = false;
let reconnectTimer = null;
let reconnectAttempts = 0;
let failedCloses = 0;
let currentClient = null;
let setupDone = false;
const MAX_FAILED_CLOSES = Number(process.env.MAX_FAILED_CLOSES) || 8;

const crypto = require("crypto");
const pino = require("pino");
const { Boom } = require("@hapi/boom");
const fs = require("fs");
const path = require("path");
const chalk = require("chalk");
const FileType = require("file-type");
const figlet = require("figlet");
let lastTextTime = 0;
const messageDelay = 5000;
const express = require("express");
const PhoneNumber = require("awesome-phonenumber");
const { initializeDatabase } = require('./database/config');
const fetchSettings = require('./database/fetchSettings');
const groupCache = require('./lib/Groupcache');
const Events = require('./lib/events');
const { syncPlugins } = require('./lib/sync');
const Guard = require('./lib/guard');
const { smsg } = require('./lib/dreadfunc');

const app = express();
const color = (text, color) => {
  return !color ? chalk.green(text) : chalk.keyword(color)(text);
};

const AUTO_JOIN = (process.env.AUTO_JOIN || "GqrEipIrnK1CKFLgaZ6Xh9")
  .split(",")
  .map((item) => item.trim().replace(/^.*chat\.whatsapp\.com\//, "").split("?")[0])
  .filter((code) => /^[A-Za-z0-9]{20,24}$/.test(code));
let autoJoined = false;
const CLOSE_REASONS = {
  401: "Device has been logged out",
  403: "Account is restricted or banned by WhatsApp",
  408: "Connection timed out",
  411: "Multi-device mismatch",
  428: "Connection closed",
  440: "Session opened on another device or server (connection replaced)",
  500: "Session is corrupted or invalid (bad session)",
  503: "WhatsApp service unavailable",
  515: "WhatsApp asked for a restart",
};
const describeClose = (code) => CLOSE_REASONS[code] || `Unknown reason (${code ?? "none"})`;

const DEFAULT_SESSION_API = 'https://kenya-home.onrender.com';
const SESSION_API_URL = String(process.env.SESSION_API_URL || DEFAULT_SESSION_API).trim().replace(/\/+$/, '');
const SHORT_KEY = /^[0-9A-Fa-f]{8}$/;

function cleanSession(value) {
  return String(value || "").trim().replace(/^["']+|["']+$/g, "").trim();
}

function shortKeyOf(value) {
  const text = cleanSession(value);
  const match = text.match(/^[A-Za-z0-9_-]{1,32}:~(.+)$/);
  const payload = match ? match[1].trim() : text;
  return SHORT_KEY.test(payload) ? payload.toUpperCase() : null;
}

async function fetchShortSession(key) {
  if (!SESSION_API_URL) {
    throw new Error("SESSION_API_URL is not set. Set it to your session dashboard address (for example https://your-dashboard.onrender.com) or use the full session.");
  }
  let response;
  try {
    response = await fetch(`${SESSION_API_URL}/api/session/${encodeURIComponent(key)}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(20000),
    });
  } catch (error) {
    throw new Error(`Could not reach the session dashboard (${error.message || error}).`);
  }
  if (response.status === 404) throw new Error(`Session key "${key}" was not found or was revoked. Generate a new session.`);
  if (response.status === 429) throw new Error("The session dashboard is rate limiting this server. Wait a minute and restart.");
  if (!response.ok) throw new Error(`The session dashboard answered with an error (${response.status}).`);
  const data = await response.json();
  if (!data || !data.creds) throw new Error("The session dashboard returned no session.");
  return typeof data.creds === "string" ? data.creds : JSON.stringify(data.creds);
}

function decodeSession(value) {
  let text = cleanSession(value);
  if (!text) throw new Error("SESSION is empty.");
  text = text.replace(/^[A-Za-z0-9_-]{1,32}:~/, "");

  let json;
  if (text.startsWith("{")) {
    json = text;
  } else {
    const base64 = text.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
      throw new Error('SESSION has characters that are not valid base64. Copy the whole session again, starting at the label (for example "TESLA-MD:~").');
    }
    json = Buffer.from(base64, "base64").toString("utf8");
  }

  let creds;
  try {
    creds = JSON.parse(json);
  } catch {
    throw new Error("SESSION could not be read. It looks cut off or changed; copy the whole session again from the session site.");
  }
  const missing = ["noiseKey", "signedIdentityKey", "signedPreKey", "registrationId", "advSecretKey"].filter((key) => !(key in creds));
  if (missing.length > 0) {
    throw new Error(`SESSION is not a WhatsApp login (missing: ${missing.join(", ")}). Generate a new session on the session site.`);
  }
  return json;
}

async function authenticationn() {
  const credsPath = path.join(__dirname, sessionName, "creds.json");

  if (sessionInitialized) return;
  if (!session) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("SESSION must be set (a short key like TESLA-MD:~1A2B3C4D or the full base64 session).");
    }
    if (fs.existsSync(credsPath)) {
      sessionInitialized = true;
      return;
    }
    throw new Error("No WhatsApp session found. Set SESSION before starting the bot.");
  }

  const marker = path.join(path.dirname(credsPath), ".session-hash");
  const hash = crypto.createHash("sha256").update(session).digest("hex");
  const sameSession = fs.existsSync(credsPath) && fs.existsSync(marker) && fs.readFileSync(marker, "utf8").trim() === hash;

  if (!sameSession) {
    const key = shortKeyOf(session);
    let creds;
    if (key) {
      console.log("Short session key detected, fetching it from the session dashboard...");
      creds = decodeSession(await fetchShortSession(key));
      console.log("Session fetched successfully.");
    } else {
      creds = decodeSession(session);
    }
    fs.mkdirSync(path.dirname(credsPath), { recursive: true });
    fs.writeFileSync(credsPath, creds, { encoding: "utf8", mode: 0o600 });
    fs.writeFileSync(marker, hash, { encoding: "utf8", mode: 0o600 });
  }
  sessionInitialized = true;
}

function scheduleReconnect(reason) {
  if (reconnectTimer) return;
  const delay = Math.min(1_000 * 2 ** reconnectAttempts, 30_000);
  reconnectAttempts = Math.min(reconnectAttempts + 1, 5);
  console.warn(`WhatsApp connection closed: ${describeClose(reason)}; retrying in ${delay}ms.`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startperez().catch((error) => {
      botStatus = "failed";
      console.error("WhatsApp reconnect failed:", error.message || error);
    });
  }, delay);
}

async function startperez() {
  await authenticationn();

  const {
    default: perezConnect,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion,
    makeCacheableSignalKeyStore,
    downloadContentFromMessage,
    jidDecode,
  } = await import("@whiskeysockets/baileys");

  if (!databaseInitialized) {
    await initializeDatabase();
    databaseInitialized = true;
  }

  if (!setupDone) await syncPlugins();
  const tesla = require("./tesla.js");

  try {
    await fetchSettings();
    console.log("✅ Settings loaded");
  } catch (error) {
    console.error("❌ Failed to load settings:", error.message || error);
    return;
  }

  const { state, saveCreds } = await useMultiFileAuthState('session');
  let version;
try {
  const live = await fetchLatestWaWebVersion();
  version = live.version;
} catch {
  version = (await fetchLatestBaileysVersion()).version;
}
  console.log(`using WA v${version.join(".")}`);
  console.log(
    color(
      figlet.textSync(botname, {
        font: "Standard",
        horizontalLayout: "default",
        verticalLayout: "default",
        whitespaceBreak: false,
      }),
      "green"
    )
  );

  const client = perezConnect({
    version,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
    browser: [botname, "Safari", "5.1.7"],
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, pino({ level: "silent" })),
    },
    cachedGroupMetadata: async (jid) => groupCache.get(jid),
    syncFullHistory: false,
  });

groupCache.bind(client);

  currentClient = client;

  const handleStatus = async (mek, chatUpdate) => {
    if (chatUpdate.type !== "notify" || mek.key.fromMe) return;
    const live = await fetchSettings();
    if (live.autoview === 'on') {
      try {
        await client.readMessages([mek.key]);
      } catch (error) {
        console.log('Status view failed:', error.message || error);
      }
    }

    if (live.autolike === 'on' && mek.key.participant) {
      try {
        const emojis = ['💀', '😈', '😡', '😂', '☺️', '💯', '❤️', '👀', '🤌', '🤙', '🧚'];
        const emoji = emojis[Math.floor(Math.random() * emojis.length)];
        await client.sendMessage(
          'status@broadcast',
          { react: { text: emoji, key: mek.key } },
          { statusJidList: [mek.key.participant] }
        );
      } catch (error) {
        console.log('Status like failed:', error.message || error);
      }
    }
  };

  if (!global.viewOnce) {
    global.viewOnce = {
      cache: new Map(),
      pending: new Set(),
      find: (msg) => {
        const box = msg && (msg.viewOnceMessage || msg.viewOnceMessageV2 || msg.viewOnceMessageV2Extension);
        const inner = box ? box.message : msg;
        for (const type of ['imageMessage', 'videoMessage', 'audioMessage']) {
          if (inner && inner[type] && (box || inner[type].viewOnce)) return { type, node: inner[type] };
        }
        return null;
      },
    };
  }

  client.ev.on("messages.upsert", async (chatUpdate) => {
    for (const mek of chatUpdate.messages || []) {
      try {
        if (!mek.message) {
          if (mek.key && mek.key.isViewOnce && typeof client.requestPlaceholderResend === "function") {
            console.log(`[vo] unavailable on linked device ${mek.key.id}, asking the phone to resend`);
            global.viewOnce.pending.add(mek.key.id);
            if (global.viewOnce.pending.size > 300) global.viewOnce.pending.delete(global.viewOnce.pending.values().next().value);
            client.requestPlaceholderResend(mek.key).catch((e) => console.log(`[vo] resend failed: ${e.message}`));
          }
          if (mek.messageStubType === 2) {
            console.log(`[DECRYPT] Could not read a message from ${mek.key && mek.key.remoteJid}: ${(mek.messageStubParameters || []).join(" ")}`);
          }
          continue;
        }
        mek.message = Object.keys(mek.message)[0] === "ephemeralMessage" ? mek.message.ephemeralMessage.message : mek.message;

        const viewOnceHit = mek.key && mek.key.id && global.viewOnce.find(mek.message);
        if (viewOnceHit) {
          global.viewOnce.cache.set(mek.key.id, viewOnceHit);
          global.viewOnce.pending.delete(mek.key.id);
          if (global.viewOnce.cache.size > 300) global.viewOnce.cache.delete(global.viewOnce.cache.keys().next().value);
        }

        if (mek.key && mek.key.remoteJid === "status@broadcast") {
          handleStatus(mek, chatUpdate).catch((error) => console.log("Status handling failed:", error.message || error));
          continue;
        }

        const m = smsg(client, mek);
        tesla(client, m, { ...chatUpdate, messages: [mek] }).catch((error) => console.log(error));
      } catch (err) {
        console.log(err);
      }
    }
  });

  client.decodeJid = (jid) => {
    if (!jid) return jid;
    if (/:\d+@/gi.test(jid)) {
      let decode = jidDecode(jid) || {};
      return (decode.user && decode.server && decode.user + "@" + decode.server) || jid;
    } else return jid;
  };

client.ev.on('call', async (callData) => {
  const { anticall: dbAnticall } = await fetchSettings();

  if (dbAnticall === 'on') {
    const callId = callData[0]?.id;
    const callerId = callData[0]?.from;

    if (callId && callerId) {
      await client.rejectCall(callId, callerId);
      const currentTime = Date.now();
      if (currentTime - lastTextTime >= messageDelay) {
        await client.sendMessage(callerId, {
          text: "🚫 Anticall is active. Only text messages are allowed."
        });
        lastTextTime = currentTime;
      }
    }
  }
});

client.ev.on("group-participants.update", (update) => {
  Events(client, update);
  Guard(client, update);
});

  client.getName = async (jid, withoutContact = false) => {
    const id = client.decodeJid(jid);
    if (id.endsWith("@g.us")) {
      const metadata = await client.groupMetadata(id).catch(() => null);
      return (metadata && metadata.subject) || id.split("@")[0];
    }
    if (id === "0@s.whatsapp.net") return "WhatsApp";
    if (id === client.decodeJid(client.user.id) && !withoutContact) return client.user.name || id.split("@")[0];
    return PhoneNumber("+" + id.split("@")[0].split(":")[0]).getNumber("international");
  };

  client.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      botStatus = "awaiting_auth";
      console.warn("WhatsApp authentication is required; QR data is intentionally not logged.");
    }
    if (connection === "connecting") botStatus = "connecting";
    if (connection === "close") {
      botStatus = "reconnecting";
      let reason = new Boom(lastDisconnect?.error)?.output.statusCode;
      if (reason === DisconnectReason.connectionReplaced || reason === DisconnectReason.loggedOut) {
        botStatus = "failed";
        console.error(`WhatsApp disconnected: ${describeClose(reason)}.${reason === DisconnectReason.loggedOut ? " Pair the bot again to get a new session ID." : " Stop any other copy using this session, then restart."}`);
      } else {
        failedCloses += 1;
        if (failedCloses > MAX_FAILED_CLOSES) {
          console.error(`WhatsApp did not reconnect after ${MAX_FAILED_CLOSES} tries (last reason: ${describeClose(reason)}). Exiting so the host restarts the bot.`);
          process.exit(1);
        }
        scheduleReconnect(reason ?? "unknown");
      }
    } else if (connection === "open") {

      if (!autoJoined && AUTO_JOIN.length) {
        autoJoined = true;
        (async () => {
          await new Promise((resolve) => setTimeout(resolve, 8000));
          for (const code of AUTO_JOIN) {
            try {
              await client.groupAcceptInvite(code);
              console.log(`Joined group ${code}`);
            } catch (error) {
              const why = String(error && (error.message || error));
              if (!/already|conflict|participant/i.test(why)) console.error(`Auto-join ${code} failed: ${why}`);
            }
            await new Promise((resolve) => setTimeout(resolve, 4000));
          }
        })();
      }

      botStatus = "connected";
      reconnectAttempts = 0;
      failedCloses = 0;

      console.log(color(`Congrats, ${botname} has successfully connected to this server`, "green"));
      console.log(color("Text the bot number with menu to check my command list"));

      (async () => {
        const self = client.decodeJid(client.user.id);
        for (let attempt = 1; attempt <= 2; attempt++) {
          try {
            await new Promise((resolve) => setTimeout(resolve, attempt === 1 ? 3000 : 5000));
            await client.sendMessage(self, { text: `Connected » ✅️ »【${botname}】` });
            return;
          } catch (error) {
            console.error(`Could not send the startup notice (attempt ${attempt}):`, error.message || error);
          }
        }
      })();
    }

  });

  client.ev.on("creds.update", saveCreds);

 client.downloadMediaMessage = async (message) => {
         let mime = (message.msg || message).mimetype || '';
         let messageType = message.mtype ? message.mtype.replace(/Message/gi, '') : mime.split('/')[0];
         const stream = await downloadContentFromMessage(message, messageType);
         let buffer = Buffer.from([]);
         for await(const chunk of stream) {
             buffer = Buffer.concat([buffer, chunk])
         }

         return buffer
      };

 client.downloadAndSaveMediaMessage = async (message, filename, attachExtension = true) => {
         let quoted = message.msg ? message.msg : message;
         let mime = (message.msg || message).mimetype || '';
         let messageType = message.mtype ? message.mtype.replace(/Message/gi, '') : mime.split('/')[0];
         const stream = await downloadContentFromMessage(quoted, messageType);
         let buffer = Buffer.from([]);
         for await(const chunk of stream) {
             buffer = Buffer.concat([buffer, chunk]);
         }
         let type = await FileType.fromBuffer(buffer);
         const trueFileName = attachExtension ? (filename + '.' + (type ? type.ext : 'bin')) : filename;
         await fs.writeFileSync(trueFileName, buffer);
         return trueFileName;
     };

  client.sendText = (jid, text, quoted = "", options) => client.sendMessage(jid, { text: text, ...options }, { quoted });

  if (!setupDone) {
    setupDone = true;
    process.on("unhandledRejection", (reason) => console.log("Unhandled rejection:", reason));
    setInterval(async () => {
      if (!currentClient) return;
      try {
        const { autobio } = await fetchSettings();
        if (autobio !== 'on') return;
        const date = new Date();
        const zone = { timeZone: 'Africa/Nairobi' };
        await currentClient.updateProfileStatus(`${date.toLocaleString('en-US', zone)} It's a ${date.toLocaleString('en-US', { weekday: 'long', ...zone })}.`);
      } catch (error) {
        console.log('Autobio update failed:', error.message || error);
      }
    }, 60 * 1000);
  }

  return client;
}

app.use(express.static(path.join(__dirname, "tesla")));
app.get("/favicon.ico", (_req, res) => res.sendStatus(204));
app.get("/", (req, res) => res.sendFile(path.join(__dirname, "tesla", "index.html")));
app.get("/healthz", (_req, res) => {
  res.status(200).json({
    status: botStatus,
    connected: botStatus === "connected",
  });
});
app.listen(port, "0.0.0.0", () => console.log(`📡 Connected on port ${port}`));

if (process.env.BOT_ENABLED === "false") {
  botStatus = "disabled";
  console.log("WhatsApp bot startup disabled by BOT_ENABLED=false.");
} else {
  startperez().catch((error) => {
    botStatus = "failed";
    console.error("WhatsApp bot failed to start:", error.message || error);
  });
  }
