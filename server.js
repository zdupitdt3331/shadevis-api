'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
// Render Secret Files: /etc/secrets/<name> may contain KEY=VALUE lines.
try {
  const secretsDir = '/etc/secrets';
  if (fs.existsSync(secretsDir)) {
    for (const name of fs.readdirSync(secretsDir)) {
      try {
        const text = fs.readFileSync(path.join(secretsDir, name), 'utf8');
        for (const raw of text.split(/\r?\n/)) {
          const line = raw.trim();
          const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
          if (match && !process.env[match[1]]) process.env[match[1]] = match[2];
        }
      } catch { /* ignore */ }
    }
  }
} catch { /* ignore */ }

const store = require('./store');
const tgShopBot = require('./tg-shop-bot');

const PORT = Number(process.env.PORT || 8090);
const SITE_DIR = process.env.SITE_DIR
  || (fs.existsSync(path.join(__dirname, '..', 'site')) ? path.join(__dirname, '..', 'site') : path.join(__dirname, 'site'));
const DATA_DIR = path.join(__dirname, 'data');
// ---------- обновления лаунчера + Telegram ----------
const UPDATE_FILE = path.join(DATA_DIR, 'update.json');
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const ADMIN_CHAT = process.env.TELEGRAM_ADMIN_ID || '';

const MOD_FILE = path.join(DATA_DIR, 'mod.json');
const MOD_JAR = path.join(DATA_DIR, 'shadevisuals.jar');

function readMod() {
  try {
    const raw = JSON.parse(fs.readFileSync(MOD_FILE, 'utf8'));
    return { version: String(raw.version || ''), url: String(raw.url || '') };
  } catch {
    return { version: '', url: '' };
  }
}

function writeMod(version, url) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(MOD_FILE, JSON.stringify({ version, url }, null, 2));
}

async function readLauncherRelease() {
  try {
    if (store.getState) {
      const raw = await store.getState('launcher_release');
      if (raw) {
        const data = JSON.parse(raw);
        if (data && data.version) return data;
      }
    }
  } catch { /* fallback to file */ }
  return readUpdate();
}

function readUpdate() {
  try {
    const raw = JSON.parse(fs.readFileSync(UPDATE_FILE, 'utf8'));
    return {
      version: String(raw.version || ''),
      url: String(raw.url || ''),
      releasedAt: Number(raw.releasedAt || 0),
      delays: raw.delays && typeof raw.delays === 'object' ? raw.delays : {},
    };
  } catch {
    return { version: '', url: '', releasedAt: 0, delays: {} };
  }
}

function writeUpdate(version, url) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(UPDATE_FILE, JSON.stringify({
    version,
    url,
    releasedAt: Date.now(),
    delays: { beta: 0, pro: 24, default: 72 },
  }, null, 2));
}

async function telegramSend(chatId, text) {
  if (!BOT_TOKEN) return;
  try {
    await fetch('https://api.telegram.org/bot' + BOT_TOKEN + '/sendMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML' }),
    });
  } catch {
    // ignore
  }
}

let telegramOffset = 0;
let telegramLastError = "";
let telegramHandled = 0;

async function telegramPoll() {
  if (!BOT_TOKEN) return;
  try {
    const response = await fetch(
      'https://api.telegram.org/bot' + BOT_TOKEN + '/getUpdates?timeout=0&offset=' + (telegramOffset + 1),
    );
    const data = await response.json();
    if (!data.ok || !Array.isArray(data.result)) return;
    for (const update of data.result) {
      telegramOffset = Math.max(telegramOffset, update.update_id);
      const message = update.message;
      if (!message) continue;
      const chatId = String(message.chat.id);

      // админ прислал jar мода — публикуем новую версию
      if (message.document && /.jar$/i.test(message.document.file_name || '')) {
        if (ADMIN_CHAT && chatId !== String(ADMIN_CHAT)) continue;
        try {
          const info = await fetch('https://api.telegram.org/bot' + BOT_TOKEN + '/getFile?file_id=' + message.document.file_id).then((r) => r.json());
          const filePath = info?.result?.file_path;
          if (!filePath) {
            const sizeMb = Math.round((message.document.file_size || 0) / 1048576);
            await telegramSend(chatId,
              '⚠️ Файл ' + sizeMb + ' МБ — Telegram не даёт ботам скачивать файлы больше 20 МБ.\n' +
              'Залей jar по ссылке (например в репозиторий shadevis-api: site/update/shadevisuals.jar) и отправь:\n' +
              '/modadd <версия> <ссылка>');
            continue;
          }
          const fileResponse = await fetch('https://api.telegram.org/file/bot' + BOT_TOKEN + '/' + filePath);
          const buffer = Buffer.from(await fileResponse.arrayBuffer());
          fs.mkdirSync(DATA_DIR, { recursive: true });
          fs.writeFileSync(MOD_JAR, buffer);

          const caption = String(message.caption || '').trim();
          const detected = (caption.match(/\d+\.\d+\.\d+/) || [])[0];
          const version = detected || new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '.');
          const host = process.env.PUBLIC_HOST || 'shadevis-api.onrender.com';
          await persistMod(version, 'https://' + host + '/v1/mod/download');
          telegramHandled += 1;
          console.log('[telegram] mod ' + version + ' (' + buffer.length + ' bytes)');
          await telegramSend(chatId, '✅ Обновление загружено: мод ' + version + ' (' + Math.round(buffer.length / 1048576) + ' МБ). Лаунчеры покажут окно ОБНОВЛЕНИЕ.');
        } catch (error) {
          console.log('[telegram] mod upload failed: ' + error.message);
          await telegramSend(chatId, '❌ Не удалось принять jar: ' + error.message);
        }
        continue;
      }

      if (!message.text) continue;
      if (ADMIN_CHAT && chatId !== String(ADMIN_CHAT)) {
        // подсказываем настоящий chat id, чтобы его можно было вписать в TELEGRAM_ADMIN_ID
        await telegramSend(chatId, 'Ваш chat id: ' + chatId + '\nВпишите его в TELEGRAM_ADMIN_ID на Render.');
        continue;
      }
      const text = message.text.trim();
      if (text.startsWith('/release')) {
        const [, version, url] = text.split(/\s+/);
        if (!version || !url) {
          await telegramSend(chatId, 'Формат: /release 1.0.2 https://.../ShadeVisualsLoader.zip');
          continue;
        }
        writeUpdate(version, url);
        telegramHandled += 1;
        console.log('[telegram] release ' + version + ' -> ' + url);
        await telegramSend(chatId, '✅ Версия ' + version + ' опубликована. Лаунчеры увидят обновление.');
      } else if (text.startsWith('/modversion')) {
        const [, version, url] = text.split(/\s+/);
        if (!version || !url) {
          await telegramSend(chatId, 'Формат: /modversion 0.0.52 https://.../shadevisuals.jar');
          continue;
        }
        await persistMod(version, url);
        await telegramSend(chatId, '✅ Мод ' + version + ' опубликован. Лаунчеры покажут окно ОБНОВЛЕНИЕ.');
      } else if (text.startsWith('/modadd')) {
        const [, version, url] = text.split(/\s+/);
        if (!version || !url) {
          await telegramSend(chatId, 'Формат: /modadd 0.0.52 https://.../shadevisuals-0.0.52-release.jar');
          continue;
        }
        try {
          await telegramSend(chatId, '⏳ Скачиваю мод ' + version + '…');
          const response = await fetch(url);
          if (!response.ok) throw new Error('HTTP ' + response.status);
          const buffer = Buffer.from(await response.arrayBuffer());
          if (buffer.length < 1024 || buffer.slice(0, 2).toString() !== 'PK') throw new Error('это не jar/zip');
          fs.mkdirSync(DATA_DIR, { recursive: true });
          fs.writeFileSync(MOD_JAR, buffer);
          const host = process.env.PUBLIC_HOST || 'shadevis-api.onrender.com';
          await persistMod(version, 'https://' + host + '/v1/mod/download');
          console.log('[telegram] modadd ' + version + ' (' + buffer.length + ' bytes)');
          await telegramSend(chatId, '✅ Обновление загружено: мод ' + version + ' (' + Math.round(buffer.length / 1048576) + ' МБ). Лаунчеры покажут окно ОБНОВЛЕНИЕ.');
        } catch (error) {
          await telegramSend(chatId, '❌ Не удалось скачать: ' + error.message);
        }
      } else if (text.startsWith('/status')) {
        const current = readUpdate();
        await telegramSend(chatId,
          'Версия: <b>' + (current.version || 'не задана') + '</b>\n' + (current.url || ''));
      } else if (text.startsWith('/start')) {
        writeUpdate(readUpdate().version, readUpdate().url);
        await telegramSend(chatId, 'Команды:\n/release <версия> <ссылка на zip>\n/status');
      }
    }
  } catch (error) {
    telegramLastError = String(error && error.message ? error.message : error);
  }
}

if (BOT_TOKEN) {
  console.log('[telegram] polling started, admin=' + (ADMIN_CHAT || 'any'));
  setInterval(telegramPoll, 5000);
} else {
  console.log('[telegram] TELEGRAM_BOT_TOKEN is not set');
}

// ---------- удалённые аккаунты (переживают рестарт процесса) ----------
const DELETED_FILE = path.join(DATA_DIR, 'deleted.json');
let deletedAccounts = new Set();
try {
  const raw = JSON.parse(fs.readFileSync(DELETED_FILE, 'utf8'));
  if (Array.isArray(raw)) deletedAccounts = new Set(raw.map((n) => String(n).toLowerCase()));
} catch {
  deletedAccounts = new Set();
}

function saveDeleted() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(DELETED_FILE, JSON.stringify([...deletedAccounts], null, 2));
  } catch {
    // ignore
  }
}
const DB_FILE = path.join(DATA_DIR, 'accounts.json');
const presence = new Map(); // name -> lastSeenMs
const cosmetics = new Map(); // name -> { cape, wings, bodywear, pet }
const parties = new Map();   // leader -> { members:Set, invites:Map(to -> from), markers:Map(nick -> marker) }
const chatMessages = [];     // in-memory лента чата лоадера
const chatLastBy = new Map(); // nickname -> last send ms
const chatTyping = new Map(); // nickname|ts -> last typing ms
const playerStats = new Map(); // nick -> { total, servers: { name: seconds } }
let chatCursor = 0;
// ---------- chat storage (Postgres, файл-фолбэк) ----------
const CHAT_MAX = 2000;         // сколько последних сообщений держим в файле
const CHAT_KEEP = 2000;        // сколько последних сообщений держим в БД (история для всех)
let lastChatTrimAt = 0;
const CHAT_FILE = path.join(DATA_DIR, 'chat.json');
let chatPool = null;
if (process.env.DATABASE_URL) {
  try {
    const { Pool } = require('pg');
    chatPool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false },
      max: 3,
    });
    chatPool.query(
      'CREATE TABLE IF NOT EXISTS chat_messages (' +
      'id BIGSERIAL PRIMARY KEY, name VARCHAR(32) NOT NULL, ' +
      'text VARCHAR(200) NOT NULL, created_at BIGINT NOT NULL)'
    ).catch(() => {});
  } catch (error) {
    console.warn('[chat] pg недоступен, работаю на файле:', error.message);
    chatPool = null;
  }
}

function chatLoadFile() {
  try {
    const data = JSON.parse(fs.readFileSync(CHAT_FILE, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function chatSaveFile(list) {
  try {
    fs.writeFileSync(CHAT_FILE, JSON.stringify(list.slice(-CHAT_MAX)));
  } catch {
    // ignore
  }
}

let chatMemory = chatLoadFile();
let chatSeq = chatMemory.reduce((max, item) => Math.max(max, Number(item.id) || 0), 0);

async function roleOf(name) {
  try {
    const account = await store.findAccount(String(name || '').toLowerCase());
    if (account && account.role) return account.role;
  } catch { }
  try {
    const list = await store.listAccounts();
    const found = (list || []).find((item) => String(item.nick || '').toLowerCase() === String(name || '').toLowerCase());
    if (found && found.role) return found.role;
  } catch { }
  return 'User';
}

const avatarCache = new Map();

let persistenceReady = false;

async function ensurePersistence() {
  if (!chatPool || persistenceReady) return;
  try {
    await chatPool.query(
      'CREATE TABLE IF NOT EXISTS kv (key text PRIMARY KEY, value text NOT NULL)'
    );
    await chatPool.query(
      'CREATE TABLE IF NOT EXISTS cosmetics_store (' +
      'nick text PRIMARY KEY, cape text, wings text, bodywear text, pet text, hat text)'
    );
    await chatPool.query(
      'CREATE TABLE IF NOT EXISTS party_state (id int PRIMARY KEY DEFAULT 1, payload jsonb NOT NULL)'
    );
    const cosmeticsRows = await chatPool.query('SELECT * FROM cosmetics_store');
    for (const row of cosmeticsRows.rows) {
      cosmetics.set(row.nick, {
        cape: row.cape || '', wings: row.wings || '',
        bodywear: row.bodywear || '', pet: row.pet || '', hat: row.hat || '',
      });
    }
    const kvMod = await chatPool.query("SELECT value FROM kv WHERE key = 'mod'");
    if (kvMod.rows[0] && kvMod.rows[0].value) {
      try {
        const parsed = JSON.parse(kvMod.rows[0].value);
        if (parsed.version) writeMod(String(parsed.version), String(parsed.url || ''));
      } catch { /* ignore */ }
    }
    const partyRow = await chatPool.query('SELECT payload FROM party_state WHERE id = 1');
    if (partyRow.rows[0] && partyRow.rows[0].payload) {
      const payload = partyRow.rows[0].payload;
      parties.clear();
      for (const [leader, data] of Object.entries(payload)) {
        parties.set(leader, {
          members: new Set(data.members || []),
          invites: new Map(Object.entries(data.invites || {})),
          markers: new Map(Object.entries(data.markers || {})),
        });
      }
    }
    persistenceReady = true;
  } catch (error) {
    console.log('[persist] init:', error.message);
  }
}

async function persistMod(version, url) {
  writeMod(version, url);
  if (!chatPool) return;
  try {
    await ensurePersistence();
    await chatPool.query(
      "INSERT INTO kv(key, value) VALUES('mod', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
      [JSON.stringify({ version, url })]
    );
  } catch { /* ignore */ }
}

async function persistCosmetics() {
  if (!chatPool) return;
  try {
    await ensurePersistence();
    for (const [nick, look] of cosmetics) {
      await chatPool.query(
        'INSERT INTO cosmetics_store(nick, cape, wings, bodywear, pet, hat) VALUES($1,$2,$3,$4,$5,$6) ' +
        'ON CONFLICT (nick) DO UPDATE SET cape = EXCLUDED.cape, wings = EXCLUDED.wings, ' +
        'bodywear = EXCLUDED.bodywear, pet = EXCLUDED.pet, hat = EXCLUDED.hat',
        [nick, look.cape || '', look.wings || '', look.bodywear || '', look.pet || '', look.hat || '']
      );
    }
  } catch { /* ignore */ }
}

async function persistParty() {
  if (!chatPool) return;
  try {
    await ensurePersistence();
    const payload = {};
    for (const [leader, party] of parties) {
      payload[leader] = {
        members: [...party.members],
        invites: Object.fromEntries(party.invites),
        markers: Object.fromEntries(party.markers),
      };
    }
    await chatPool.query(
      'INSERT INTO party_state(id, payload) VALUES(1, $1) ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload',
      [JSON.stringify(payload)]
    );
  } catch { /* ignore */ }
}

async function ensureAvatarTable() {
  if (!chatPool) return;
  try {
    await chatPool.query('CREATE TABLE IF NOT EXISTS player_avatars (nick text PRIMARY KEY, avatar text NOT NULL)');
  } catch (error) {
    console.log('[avatar] table:', error.message);
  }
}

async function avatarGet(nick) {
  const key = String(nick || '').toLowerCase();
  if (!key) return '';
  if (avatarCache.has(key)) return avatarCache.get(key);
  if (!chatPool) return '';
  try {
    const result = await chatPool.query('SELECT avatar FROM player_avatars WHERE nick = $1', [key]);
    const value = result.rows[0] ? result.rows[0].avatar : '';
    avatarCache.set(key, value);
    return value;
  } catch {
    return '';
  }
}

async function avatarSet(nick, avatar) {
  const key = String(nick || '').toLowerCase();
  if (!key || !avatar) return false;
  avatarCache.set(key, avatar);
  if (!chatPool) return true;
  await chatPool.query(
    'INSERT INTO player_avatars(nick, avatar) VALUES($1, $2) ON CONFLICT (nick) DO UPDATE SET avatar = EXCLUDED.avatar',
    [key, avatar]
  );
  return true;
}

async function ensureStatsTable() {
  if (!chatPool) return;
  try {
    await chatPool.query(
      'CREATE TABLE IF NOT EXISTS player_stats (' +
      'nick text NOT NULL, server text NOT NULL, seconds bigint NOT NULL DEFAULT 0, ' +
      'PRIMARY KEY (nick, server))'
    );
  } catch (error) {
    console.log('[stats] table:', error.message);
  }
}

async function statsAdd(nick, server, seconds) {
  const key = String(nick || '').toLowerCase();
  if (!key || !seconds) return;
  if (chatPool) {
    await chatPool.query(
      'INSERT INTO player_stats(nick, server, seconds) VALUES($1, $2, $3) ' +
      'ON CONFLICT (nick, server) DO UPDATE SET seconds = player_stats.seconds + EXCLUDED.seconds',
      [key, server, seconds]
    );
    return;
  }
  const stats = playerStats.get(key) || { total: 0, servers: {} };
  stats.total += seconds;
  stats.servers[server] = (stats.servers[server] || 0) + seconds;
  playerStats.set(key, stats);
}

async function statsGet(nick) {
  const key = String(nick || '').toLowerCase();
  if (chatPool) {
    const result = await chatPool.query(
      'SELECT server, seconds FROM player_stats WHERE nick = $1 ORDER BY seconds DESC LIMIT 10',
      [key]
    );
    const servers = result.rows.map((row) => ({ name: row.server, seconds: Number(row.seconds) }));
    const total = servers.reduce((acc, item) => acc + item.seconds, 0);
    return { total, servers };
  }
  return playerStats.get(key) || { total: 0, servers: {} };
}

async function chatAdd(name, text) {
  const now = Date.now();
  if (chatPool) {
    const result = await chatPool.query(
      'INSERT INTO chat_messages(name, text, created_at) VALUES($1, $2, $3) RETURNING id',
      [name, text, now]
    );
    return Number(result.rows[0].id);
  }
  chatSeq += 1;
  chatMemory.push({ id: chatSeq, name, text, ts: now });
  if (chatMemory.length > CHAT_MAX) chatMemory = chatMemory.slice(-CHAT_MAX);
  chatSaveFile(chatMemory);
  return chatSeq;
}

async function chatClear() {
  if (chatPool) {
    await chatPool.query('DELETE FROM chat_messages');
    return;
  }
  chatMemory = [];
  chatSeq = 0;
  chatSaveFile(chatMemory);
}

async function chatTrim() {
  if (chatPool) {
    await chatPool.query(
      'DELETE FROM chat_messages WHERE id NOT IN (' +
      'SELECT id FROM chat_messages ORDER BY id DESC LIMIT $1)',
      [CHAT_KEEP]
    );
    return;
  }
  if (chatMemory.length > CHAT_MAX) {
    chatMemory = chatMemory.slice(-CHAT_MAX);
    chatSaveFile(chatMemory);
  }
}

async function chatSince(since) {
  if (chatPool) {
    const result = await chatPool.query(
      'SELECT id, name, text, created_at FROM chat_messages WHERE id > $1 ORDER BY id ASC LIMIT 500',
      [since]
    );
    return result.rows.map((row) => ({
      id: Number(row.id),
      name: row.name,
      text: row.text,
      ts: Number(row.created_at),
    }));
  }
  return chatMemory.filter((item) => item.id > since).slice(-500);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

fs.mkdirSync(DATA_DIR, { recursive: true });



function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  cors(res);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('invalid json'));
      }
    });
    req.on('error', reject);
  });
}


// ---------- rate limiting (in-memory) ----------
const rateBuckets = new Map();
function rateLimited(req, scope, limit, windowMs) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = forwarded || String((req.socket && req.socket.remoteAddress) || 'unknown');
  const key = scope + '|' + ip;
  const max = limit || 20;
  const ttl = windowMs || 10 * 60 * 1000;
  const now = Date.now();
  const entry = rateBuckets.get(key) || { count: 0, reset: now + ttl };
  if (now > entry.reset) {
    entry.count = 0;
    entry.reset = now + ttl;
  }
  entry.count += 1;
  rateBuckets.set(key, entry);
  return entry.count > max;
}

function hashPassword(password, salt) {
  const useSalt = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(password, useSalt, 120000, 32, 'sha256').toString('hex');
  return { salt: useSalt, hash };
}




function normalizeHwid(value) {
  const clean = String(value || '').replace(/[^0-9a-fA-F]/g, '').toLowerCase();
  return clean.length === 64 ? clean : null;
}

function formatHwid(hwid) {
  return hwid.toUpperCase().replace(/(.{4})(?!$)/g, '$1-');
}


// ---------- support chat ----------
const SUPPORT_FILE = path.join(DATA_DIR, 'support.json');
const SUPPORT_TOKEN = process.env.SUPPORT_BOT_TOKEN || '';
const TG = 'https://api.telegram.org/bot' + SUPPORT_TOKEN;

function loadSupport() {
  try {
    return JSON.parse(fs.readFileSync(SUPPORT_FILE, 'utf8'));
  } catch {
    return { ownerChatId: null, lastUpdateId: 0, threads: {}, inbox: {} };
  }
}

function saveSupport(state) {
  fs.writeFileSync(SUPPORT_FILE, JSON.stringify(state, null, 2));
}

let supportState = loadSupport();

async function tg(method, payload) {
  const response = await fetch(TG + '/' + method, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload || {}),
  });
  return response.json().catch(() => ({ ok: false }));
}

function supportThread(nick) {
  const key = String(nick || '').toLowerCase();
  if (!supportState.threads[key]) supportState.threads[key] = { messages: [], cursor: 0 };
  return supportState.threads[key];
}

function pushSupportMessage(nick, from, text) {
  const thread = supportThread(nick);
  thread.cursor += 1;
  thread.messages.push({ id: thread.cursor, from, text, at: Date.now() });
  if (thread.messages.length > 200) thread.messages.splice(0, thread.messages.length - 200);
  saveSupport(supportState);
  return thread.cursor;
}

async function pollSupport() {
  try {
    const params = supportState.lastUpdateId ? '?offset=' + (supportState.lastUpdateId + 1) + '&timeout=0' : '?timeout=0';
    const response = await fetch(TG + '/getUpdates' + params);
    const data = await response.json();
    if (!data.ok || !Array.isArray(data.result)) return;
    for (const update of data.result) {
      supportState.lastUpdateId = Math.max(supportState.lastUpdateId, update.update_id);
      const message = update.message;
      if (!message || !message.text) continue;
      const chatId = message.chat && message.chat.id;
      if (supportState.ownerChatId && Number(chatId) !== Number(supportState.ownerChatId)) continue;
      if (!supportState.ownerChatId) {
        supportState.ownerChatId = chatId;
      }
      const replyTo = message.reply_to_message && message.reply_to_message.message_id;
      let nick = null;
      if (replyTo && supportState.inbox[String(replyTo)]) nick = supportState.inbox[String(replyTo)];
      if (!nick && message.text.startsWith('#')) nick = message.text.split(' ')[0].slice(1);
      if (!nick) {
        await tg('sendMessage', { chat_id: chatId, text: 'Ответь реплаем на сообщение пользователя или начни текст с #ника.', reply_to_message_id: message.message_id });
        continue;
      }
      const clean = message.text.replace(/^#[^\s]+\s*/, '');
      pushSupportMessage(nick, 'support', clean);
    }
    saveSupport(supportState);
  } catch {
    // network hiccup, next tick
  }
}

setInterval(pollSupport, 4000);

// ---------- launcher integration ----------
const LAUNCHER_DIR = path.join(process.env.APPDATA || '', 'ShadeVis');

function launcherHwid() {
  try {
    const raw = fs.readFileSync(path.join(LAUNCHER_DIR, 'hwid.txt'), 'utf8').trim();
    return normalizeHwid(raw);
  } catch {
    return null;
  }
}

function launcherAccounts() {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(LAUNCHER_DIR, 'accounts.json'), 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function launcherAccount(nick) {
  const key = String(nick || '').toLowerCase();
  return launcherAccounts().find((item) => String(item.Nick || '').toLowerCase() === key) || null;
}

function launcherPasswordOk(record, password) {
  try {
    const salt = Buffer.from(String(record.Salt || ''), 'base64');
    const expected = Buffer.from(String(record.Hash || ''), 'base64');
    if (!salt.length || !expected.length) return false;
    const actual = crypto.pbkdf2Sync(String(password || ''), salt, 120000, expected.length, 'sha256');
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function adoptLauncherAccount(record) {
  const hwid = launcherHwid();
  const account = {
    nick: record.Nick,
    salt: '',
    hash: '',
    launcher: true,
    role: record.Role || 'User',
    plan: 'Classic',
    hwid,
    confirmedAt: hwid ? Date.now() : null,
    createdAt: Date.now(),
  };
  return account;
}

function sitePasswordOk(account, password) {
  if (account.launcher) return false;
  const { hash } = hashPassword(String(password || ''), account.salt);
  return hash === account.hash;
}


function publicProfile(account) {
  return {
    nick: account.nick,
    role: account.role || 'User',
    plan: account.plan || 'Classic',
    hwid: account.hwid || null,
    confirmed: Boolean(account.confirmedAt),
    confirmedAt: account.confirmedAt || null,
    createdAt: account.createdAt || null,
    admin: isAdminAccount(account),
  };
}

async function issueToken(nick) {
  const token = crypto.randomBytes(32).toString('hex');
  await store.createSession(token, nick, Date.now() + 30 * 24 * 3600 * 1000);
  return token;
}

function isAdminAccount(account) {
  if (!account) return false;
  if (String(account.role || '').toLowerCase() === 'admin') return true;
  const owner = (process.env.ADMIN_NICK || 'art1x').toLowerCase();
  return String(account.nick || '').toLowerCase() === owner;
}

async function requireAdmin(req) {
  const account = await authAccount(req);
  if (!account || !isAdminAccount(account)) return null;
  return account;
}

async function authAccount(req) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  const session = await store.findSession(token);
  if (!session || session.expiresAt < Date.now()) return null;
  return store.findAccount(session.nick);
}

const social = require('./social')({authAccount, readBody, json});
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const route = url.pathname;

  if (route === '/tg/webhook' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const result = await tgShopBot.handleUpdate(req, body, { store, DATA_DIR });
      return json(res, result.status || 200, result.payload || { ok: true });
    } catch (error) {
      console.error('[tg-shop] webhook failed', error && error.message);
      return json(res, 200, { ok: true });
    }
  }

  if (route === '/v1/setup/secrets' && req.method === 'POST') {
    try {
      const ownerKey = process.env.OWNER_KEY || '';
      const provided = String(req.headers['x-owner-key'] || '');
      let authorized = Boolean(ownerKey) && provided === ownerKey;
      if (!authorized) {
        const adminAccount = await authAccount(req);
        authorized = Boolean(adminAccount && isAdminAccount(adminAccount));
      }
      if (!authorized) return json(res, 403, { error: 'forbidden' });
      if (rateLimited(req, 'setup', 20)) return json(res, 429, { error: 'too many attempts' });
      if (!store.getState || !store.setState) return json(res, 503, { error: 'db required' });
      const body = await readBody(req);
      const allowed = ['TG_SHOP_SECRET', 'TG_WEBHOOK_SECRET', 'CHAT_ADMIN_KEY', 'TG_SHOP_BOT_TOKEN', 'TG_SHOP_ADMIN_ID'];
      let current = {};
      try { current = JSON.parse((await store.getState('app_secrets')) || '{}'); } catch { current = {}; }
      for (const key of allowed) {
        if (body[key] != null && String(body[key]).length > 0) {
          current[key] = String(body[key]);
          process.env[key] = String(body[key]);
        }
      }
      await store.setState('app_secrets', JSON.stringify(current));
      return json(res, 200, { ok: true, present: Object.keys(current) });
    } catch (error) {
      console.error('[setup] secrets failed', error && error.message);
      return json(res, 500, { error: 'setup failed' });
    }
  }

  if (route === '/api/loader/upload' && req.method === 'POST') {
    const key = String(req.headers['x-chat-key'] || '');
    const expected = process.env.CHAT_ADMIN_KEY || '';
    if (!expected || key !== expected) return json(res, 403, { error: 'forbidden' });
    const file = path.join(DATA_DIR, 'loader-setup.exe');
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const output = fs.createWriteStream(file);
      req.pipe(output);
      output.on('finish', () => {
        try {
          const size = fs.statSync(file).size;
          console.log('[loader] uploaded', size);
          json(res, 200, { ok: true, size });
        } catch (error) {
          json(res, 500, { error: String(error.message || error) });
        }
      });
      output.on('error', (error) => {
        try { json(res, 500, { error: String(error.message || error) }); } catch { /* ignore */ }
      });
    } catch (error) {
      return json(res, 500, { error: String(error.message || error) });
    }
    return;
  }

  if (route === '/v1/loader/download' && req.method === 'GET') {
    const file = path.join(DATA_DIR, 'loader-setup.exe');
    if (!fs.existsSync(file)) return json(res, 404, { error: 'loader not uploaded yet' });
    const stat = fs.statSync(file);
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': stat.size,
      'Content-Disposition': 'attachment; filename=\"ShadeVisuals-Setup.exe\"',
    });
    fs.createReadStream(file).pipe(res);
    return;
  }

  if (route === '/v1/loader/info' && req.method === 'GET') {
    const file = path.join(DATA_DIR, 'loader-setup.exe');
    if (!fs.existsSync(file)) return json(res, 200, { uploaded: false });
    const stat = fs.statSync(file);
    return json(res, 200, { uploaded: true, size: stat.size, mtime: stat.mtimeMs });
  }

  if (route === '/tg/health' && req.method === 'GET') {
    return json(res, 200, { ok: true, shop: true, price: tgShopBot.PRICE });
  }


  if (req.method === 'OPTIONS') {
    cors(res);
    res.writeHead(204);
    res.end();
    return;
  }

  try {
    if (route.startsWith('/v1/social/')) return await social(req, res, route);
    if (route === '/api/register' && req.method === 'POST') {
      if (rateLimited(req, 'register', 10)) return json(res, 429, { error: 'Слишком много попыток. Попробуй позже.' });
      const body = await readBody(req);
      const nick = String(body.nick || '').trim();
      const password = String(body.password || '');
      if (!/^[A-Za-z0-9_]{3,16}$/.test(nick)) return json(res, 400, { error: 'Ник: 3-16 символов, латиница, цифры и _' });
      if (password.length < 6) return json(res, 400, { error: 'Пароль минимум 6 символов' });
      const guardOwnerNick = (process.env.ADMIN_NICK || 'art1x').toLowerCase();
      if (nick.toLowerCase() === guardOwnerNick) {
        const ownerKey = process.env.OWNER_KEY || '';
        if (!ownerKey || String(body.ownerKey || '') !== ownerKey) {
          return json(res, 403, { error: 'Ник владельца защищён ключом OWNER_KEY' });
        }
      }

      const existing = await store.findAccount(nick);
      if (existing) {
        const tombstoned = deletedAccounts.has(String(existing.nick).toLowerCase());
        const locked = tombstoned || existing.deleted || (existing.salt === 'reset' && existing.hash === 'reset');
        if (!locked) return json(res, 409, { error: 'Этот ник уже занят — войди в аккаунт' });
        // повторная регистрация после сброса HWID: новый пароль + привязка к этому ПК
        const { salt, hash } = hashPassword(password);
        let revived = await store.setPassword(existing.nick, salt, hash);
        revived = await store.updateAccount(existing.nick, { deleted: false, role: 'User', plan: 'Classic' }) || revived;
        if (tombstoned) {
          deletedAccounts.delete(String(existing.nick).toLowerCase());
          saveDeleted();
        }
        const newHwid = normalizeHwid(body.hwid);
        if (newHwid) revived = await store.setHwid(existing.nick, newHwid);
        const token = await issueToken(revived.nick);
        return json(res, 201, { token, profile: publicProfile(revived), reenrolled: true });
      }

      const launcher = launcherAccount(nick);
      if (launcher) {
        if (!launcherPasswordOk(launcher, password)) {
          return json(res, 409, { error: 'Ник занят аккаунтом лаунчера — входи с его паролем' });
        }
        const adopted = await store.createAccount(adoptLauncherAccount(launcher));
        const token = await issueToken(adopted.nick);
        return json(res, 201, { token, profile: publicProfile(adopted), launcher: true });
      }

      const { salt, hash } = hashPassword(password);
      const providedHwid = normalizeHwid(body.hwid) || launcherHwid();
      if (providedHwid) {
        const owner = await store.hwidOwner(providedHwid);
        if (owner && owner.toLowerCase() !== nick.toLowerCase()) {
          return json(res, 409, {
            error: 'Этот ПК уже привязан к аккаунту «' + owner + '» — войди в него или сбрось HWID в админке',
          });
        }
      }
      const ownerNick = (process.env.ADMIN_NICK || 'art1x').toLowerCase();
      const account = await store.createAccount({
        nick,
        salt,
        hash,
        role: nick.toLowerCase() === ownerNick ? 'Admin' : 'User',
        plan: 'Classic',
        hwid: providedHwid,
        confirmedAt: providedHwid ? Date.now() : null,
        createdAt: Date.now(),
      });
      const token = await issueToken(account.nick);
      return json(res, 201, { token, profile: publicProfile(account) });
    }

    if (route === '/api/login' && req.method === 'POST') {
      if (rateLimited(req, 'login', 20)) return json(res, 429, { error: 'Слишком много попыток. Попробуй позже.' });
      const body = await readBody(req);
      let account = await store.findAccount(body.nick);
      if (account) {
        if (deletedAccounts.has(String(account.nick).toLowerCase()) || account.deleted) {
          return json(res, 403, {
            error: 'Аккаунт удалён администратором — зарегистрируйся заново',
            code: 'REENROLL',
          });
        }
        if (account.salt === 'reset' && account.hash === 'reset') {
          return json(res, 403, {
            error: 'Доступ сброшен администратором — зарегистрируйся заново с тем же ником',
            code: 'REENROLL',
          });
        }
        if (!sitePasswordOk(account, body.password)) return json(res, 401, { error: 'Неверный пароль' });
      } else {
        const launcher = launcherAccount(body.nick);
        if (!launcher) return json(res, 401, { error: 'Аккаунт не найден — зарегистрируйся' });
        if (!launcherPasswordOk(launcher, body.password)) return json(res, 401, { error: 'Неверный пароль' });
        account = await store.createAccount(adoptLauncherAccount(launcher));
      }
      const ownerNick = (process.env.ADMIN_NICK || 'art1x').toLowerCase();
      if (String(account.nick || '').toLowerCase() === ownerNick
          && String(account.role || '').toLowerCase() !== 'admin') {
        account = (await store.updateAccount(account.nick, { role: 'Admin' })) || account;
      }
      const loginHwid = normalizeHwid(body.hwid);
      const boundHwid = normalizeHwid(account.hwid || '');
      if (boundHwid) {
        // жёсткая привязка: вход только с того ПК, к которому привязан аккаунт
        if (!loginHwid) {
          return json(res, 403, {
            error: 'Вход только с привязанного ПК — HWID не передан',
            code: 'HWID_MISMATCH',
          });
        }
        if (loginHwid !== boundHwid) {
          return json(res, 403, {
            error: 'Аккаунт привязан к другому ПК. Смена ПК — через сброс HWID у администратора.',
            code: 'HWID_MISMATCH',
          });
        }
      } else if (loginHwid) {
        // HWID не привязан (новый аккаунт или сброс в админке) — привязываем этот ПК
        const owner = await store.hwidOwner(loginHwid);
        if (owner && owner.toLowerCase() !== account.nick.toLowerCase()) {
          return json(res, 403, {
            error: 'Этот ПК уже привязан к аккаунту «' + owner + '» — войди в него или сбрось HWID в админке',
            code: 'HWID_TAKEN',
          });
        }
        account = await store.setHwid(account.nick, loginHwid);
      }
      const token = await issueToken(account.nick);
      return json(res, 200, { token, profile: publicProfile(account) });
    }

    if (route === '/api/account/reenroll' && req.method === 'POST') {
      const body = await readBody(req);
      const nick = String(body.nick || '').trim();
      const password = String(body.password || '');
      if (!nick || password.length < 6) return json(res, 400, { error: 'Нужны ник и пароль (6+)' });
      const guardOwnerNick = (process.env.ADMIN_NICK || 'art1x').toLowerCase();
      if (nick.toLowerCase() === guardOwnerNick) {
        const ownerKey = process.env.OWNER_KEY || '';
        if (!ownerKey || String(body.ownerKey || '') !== ownerKey) {
          return json(res, 403, { error: 'Ник владельца защищён ключом OWNER_KEY' });
        }
      }
      let account = await store.findAccount(nick);
      if (!account) return json(res, 404, { error: 'Аккаунт не найден' });
      const locked = account.salt === 'reset' && account.hash === 'reset';
      if (!locked && account.hwid) {
        return json(res, 409, { error: 'Аккаунт не сброшен — просто войди с паролем' });
      }
      const { salt, hash } = hashPassword(password);
      account = await store.setPassword(account.nick, salt, hash);
      const newHwid = normalizeHwid(body.hwid);
      if (newHwid) {
        const owner = await store.hwidOwner(newHwid);
        if (owner && owner.toLowerCase() !== account.nick.toLowerCase()) {
          return json(res, 409, { error: 'Этот ПК уже привязан к другому аккаунту' });
        }
        account = await store.setHwid(account.nick, newHwid);
      }
      const token = await issueToken(account.nick);
      return json(res, 200, { token, profile: publicProfile(account), reenrolled: true });
    }

    if (route === '/api/account/recover' && req.method === 'POST') {
      const body = await readBody(req);
      const nick = String(body.nick || '').trim();
      const password = String(body.password || '');
      const hwid = normalizeHwid(body.hwid);
      if (!nick || password.length < 6 || !hwid) {
        return json(res, 400, { error: 'Нужны ник, новый пароль (6+) и HWID' });
      }
      const account = await store.findAccount(nick);
      if (!account) return json(res, 404, { error: 'Аккаунт не найден' });
      const guardOwnerNick = (process.env.ADMIN_NICK || 'art1x').toLowerCase();
      if (String(account.nick || '').toLowerCase() === guardOwnerNick) {
        const ownerKey = process.env.OWNER_KEY || '';
        if (!ownerKey || String(body.ownerKey || '') !== ownerKey) {
          return json(res, 403, { error: 'Для восстановления владельца нужен OWNER_KEY' });
        }
      }
      if (!account.hwid || account.hwid.toLowerCase() !== hwid) {
        return json(res, 403, { error: 'Восстановление доступно только с привязанного ПК' });
      }
      const { salt, hash } = hashPassword(password);
      const updated = await store.setPassword(nick, salt, hash);
      const token = await issueToken(updated.nick);
      return json(res, 200, { token, profile: publicProfile(updated), recovered: true });
    }

    if (route === '/api/account/owner-reset' && req.method === 'POST') {
      if (rateLimited(req, 'owner-reset', 5, 60 * 60 * 1000)) return json(res, 429, { error: 'Слишком много попыток. Попробуй позже.' });
      const body = await readBody(req);
      const key = String(body.key || '');
      const expected = process.env.OWNER_KEY || '';
      if (!expected || key !== expected) {
        return json(res, 403, { error: 'Неверный ключ владельца' });
      }
      const nick = String(body.nick || '').trim();
      const password = String(body.password || '');
      const ownerNick = (process.env.ADMIN_NICK || 'art1x').toLowerCase();
      if (nick.toLowerCase() !== ownerNick) {
        return json(res, 403, { error: 'Ключ подходит только для ника владельца' });
      }
      if (password.length < 6) {
        return json(res, 400, { error: 'Пароль минимум 6 символов' });
      }
      const account = await store.findAccount(nick);
      if (!account) return json(res, 404, { error: 'Аккаунт не найден' });
      const { salt, hash } = hashPassword(password);
      const updated = await store.setPassword(account.nick, salt, hash);
      return json(res, 200, { nick: updated.nick, role: updated.role, plan: updated.plan, reset: true });
    }

    if (route === '/api/launcher' && req.method === 'GET') {
      const remote = String(req.socket && req.socket.remoteAddress || '');
      const localRequest = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
      if (!localRequest) return json(res, 403, { error: 'forbidden' });
      const hwid = launcherHwid();
      const accounts = launcherAccounts().map((item) => ({ nick: item.Nick, role: item.Role || 'User' }));
      return json(res, 200, {
        available: fs.existsSync(LAUNCHER_DIR),
        hwid,
        hwidDisplay: hwid ? formatHwid(hwid) : null,
        accounts,
        backend: store.backend(),
      });
    }

    if (route === '/api/profile' && req.method === 'GET') {
      const account = await authAccount(req);
      if (!account) return json(res, 401, { error: 'Нужен вход' });
      return json(res, 200, { profile: publicProfile(account) });
    }

    if (route === '/api/profile/hwid' && req.method === 'POST') {
      const account = await authAccount(req);
      if (!account) return json(res, 401, { error: 'Нужен вход' });
      const body = await readBody(req);
      const hwid = normalizeHwid(body.hwid);
      if (!hwid) return json(res, 400, { error: 'HWID должен содержать 64 hex-символа' });
      const owner = await store.hwidOwner(hwid);
      if (owner && owner.toLowerCase() !== account.nick.toLowerCase()) {
        return json(res, 409, { error: 'Этот HWID уже привязан к другому аккаунту' });
      }
      const updated = await store.setHwid(account.nick, hwid);
      return json(res, 200, { profile: publicProfile(updated), display: formatHwid(hwid) });
    }

    if (route === '/api/logout' && req.method === 'POST') {
      const header = req.headers.authorization || '';
      const token = header.startsWith('Bearer ') ? header.slice(7) : '';
      await store.deleteSession(token);
      return json(res, 200, { ok: true });
    }

    if (route === '/api/admin/accounts' && req.method === 'GET') {
      const admin = await requireAdmin(req);
      if (!admin) return json(res, 403, { error: 'Нужна роль Admin' });
      const nowMs = Date.now();
      const isOnline = (nick) => {
        const seen = presence.get(String(nick || '').toLowerCase());
        return Boolean(seen) && nowMs - seen <= 30000;
      };
      const accounts = (await store.listAccounts())
        .filter((item) => !deletedAccounts.has(String(item.nick || '').toLowerCase()))
        .filter((item) => !item.deleted && !(item.salt === 'reset' && item.hash === 'reset' && !item.hwid))
        .map((item) => ({
        nick: item.nick,
        role: item.role,
        plan: item.plan,
        hwid: item.hwid,
        confirmedAt: item.confirmedAt,
        createdAt: item.createdAt,
        launcher: item.launcher,
        online: isOnline(item.nick),
      }));
      return json(res, 200, { accounts, admin: admin.nick, backend: store.backend() });
    }

    if (route === '/api/admin/update' && req.method === 'POST') {
      const admin = await requireAdmin(req);
      if (!admin) return json(res, 403, { error: 'Нужна роль Admin' });
      const body = await readBody(req);
      const nick = String(body.nick || '').trim();
      if (!nick) return json(res, 400, { error: 'Укажи ник' });
      const role = body.role ? String(body.role) : null;
      const plan = body.plan ? String(body.plan) : null;
      if (role && !['Admin', 'Tester', 'Beta', 'Media', 'User'].includes(role)) return json(res, 400, { error: 'Неизвестная роль' });
      if (plan && !['Classic', 'Classic+Plus', 'None'].includes(plan)) return json(res, 400, { error: 'Неизвестный план' });
      const updated = await store.updateAccount(nick, { role, plan });
      if (!updated) return json(res, 404, { error: 'Аккаунт не найден' });
      return json(res, 200, { profile: publicProfile(updated) });
    }

    if (route === '/api/admin/reset-hwid' && req.method === 'POST') {
      const admin = await requireAdmin(req);
      if (!admin) return json(res, 403, { error: 'Нужна роль Admin' });
      const body = await readBody(req);
      const nick = String(body.nick || '').trim();
      const cleared = await store.clearHwid(nick);
      if (!cleared) return json(res, 404, { error: 'Аккаунт не найден' });
      // пароль не трогаем: игрок просто войдёт с нового ПК, HWID привяжется заново
      return json(res, 200, { profile: publicProfile(cleared), reenroll: false, hwidReset: true });
    }

    if (route === '/api/admin/reset-password' && req.method === 'POST') {
      const admin = await requireAdmin(req);
      if (!admin) return json(res, 403, { error: 'Нужна роль Admin' });
      const body = await readBody(req);
      const nick = String(body.nick || '').trim();
      const password = String(body.password || '');
      if (password.length < 6) return json(res, 400, { error: 'Пароль минимум 6 символов' });
      const account = await store.findAccount(nick);
      if (!account) return json(res, 404, { error: 'Аккаунт не найден' });
      const { salt, hash } = hashPassword(password);
      const updated = await store.setPassword(account.nick, salt, hash);
      return json(res, 200, { ok: true, profile: publicProfile(updated || account) });
    }

    if (route === '/api/admin/delete' && req.method === 'POST') {
      const admin = await requireAdmin(req);
      if (!admin) return json(res, 403, { error: 'Нужна роль Admin' });
      const body = await readBody(req);
      const nick = String(body.nick || '').trim();
      if (!nick) return json(res, 400, { error: 'Укажи ник' });
      const account = await store.findAccount(nick);
      if (!account) return json(res, 404, { error: 'Аккаунт не найден' });
      if ((account.role || '').toLowerCase() === 'admin') {
        return json(res, 403, { error: 'Нельзя удалить администратора' });
      }
      // помечаем удалённым, чистим HWID и пароль
      await store.clearHwid(account.nick);
      await store.setPassword(account.nick, 'reset', 'reset');
      deletedAccounts.add(String(account.nick).toLowerCase());
      saveDeleted();
      const updated = await store.updateAccount(account.nick, { deleted: true, role: 'User', plan: 'None' });
      return json(res, 200, { ok: true, profile: publicProfile(updated || account) });
    }

    if (route === '/api/admin/me' && req.method === 'GET') {
      const account = await authAccount(req);
      if (!account) return json(res, 401, { error: 'Нужен вход' });
      return json(res, 200, { admin: isAdminAccount(account), nick: account.nick, role: account.role });
    }

    if (route === '/api/support/send' && req.method === 'POST') {
      const body = await readBody(req);
      const nick = String(body.nick || '').trim();
      const text = String(body.text || '').trim().slice(0, 2000);
      if (nick.length < 3) return json(res, 400, { error: 'Укажи ник' });
      if (!text) return json(res, 400, { error: 'Пустое сообщение' });
      const hwid = normalizeHwid(body.hwid);
      pushSupportMessage(nick, 'user', text);
      if (supportState.ownerChatId) {
        const header = '🎫 ' + nick + (hwid ? ' · ' + formatHwid(hwid) : '') + '\n\n' + text;
        const sent = await tg('sendMessage', { chat_id: supportState.ownerChatId, text: header });
        if (sent.ok && sent.result) {
          supportState.inbox[String(sent.result.message_id)] = nick;
          saveSupport(supportState);
        }
      }
      return json(res, 200, { ok: true, delivered: Boolean(supportState.ownerChatId) });
    }

    if (route === '/api/support/messages' && req.method === 'GET') {
      const nick = String(url.searchParams.get('nick') || '').trim();
      const after = Number(url.searchParams.get('after') || 0);
      if (nick.length < 3) return json(res, 400, { error: 'Укажи ник' });
      const thread = supportThread(nick);
      const messages = thread.messages.filter((item) => item.id > after);
      return json(res, 200, { messages, cursor: thread.cursor, online: Boolean(supportState.ownerChatId) });
    }

    // ---------- presence ----------
    if ((route === '/v1/presence' || route === '/api/presence') && req.method === 'POST') {
      const body = await readBody(req);
      const name = String(body.name || '').trim().toLowerCase();
      if (!name || name.length > 32) return json(res, 400, { error: 'bad name' });
      const minecraft = String(body.minecraft || '').trim().toLowerCase();
      if (body.hidden) {
        presence.delete(name);
        if (minecraft) presence.delete(minecraft);
      } else {
        const nowSeen = Date.now();
        presence.set(name, nowSeen);
        if (minecraft && minecraft.length <= 32) presence.set(minecraft, nowSeen);
      }
      return json(res, 200, { ok: true, ttl: 90 });
    }

    if ((route === '/v1/presence' || route === '/api/presence') && req.method === 'GET') {
      const now = Date.now();
      const out = {};
      for (const [name, seen] of presence) {
        if (now - seen <= 45000) out[name] = '';
        else presence.delete(name);
      }
      return json(res, 200, out);
    }

    if (route === '/v1/telegram') {
      return json(res, 200, {
        configured: Boolean(BOT_TOKEN),
        admin: ADMIN_CHAT || 'any',
        handled: telegramHandled,
        lastError: telegramLastError,
        update: readUpdate(),
      });
    }

    if (route === '/v1/ping') return json(res, 200, { ok: true, ts: Date.now() });
    // ---------- /presence ----------

    // ---------- chat ----------
    if (route === '/v1/chat' && req.method === 'POST') {
      const body = await readBody(req);
      const name = String(body.name || body.nickname || body.nick || '').trim().slice(0, 32);
      const text = String(body.text || body.message || '').trim().slice(0, 300);
      if (!name || !text) return json(res, 400, { error: 'bad message' });
      const id = await chatAdd(name, text);
      if (Date.now() - lastChatTrimAt > 60000) {
        lastChatTrimAt = Date.now();
        chatTrim().catch(() => {});
      }
      return json(res, 200, { ok: true, id });
    }

    if (route === '/v1/avatar' && req.method === 'GET') {
      const nick = String(url.searchParams.get('nick') || '').trim();
      if (!nick) return json(res, 400, { error: 'nick required' });
      return json(res, 200, { nick, avatar: await avatarGet(nick) });
    }

    if (route === '/v1/avatar' && req.method === 'POST') {
      const body = await readBody(req);
      const nick = String(body.nick || body.nickname || '').trim();
      const avatar = String(body.avatar || '');
      if (!nick) return json(res, 400, { error: 'nick required' });
      if (!avatar.startsWith('data:image/') || avatar.length > 400000) {
        return json(res, 400, { error: 'bad avatar' });
      }
      try {
        await avatarSet(nick, avatar);
      } catch (error) {
        return json(res, 500, { error: 'store failed' });
      }
      return json(res, 200, { ok: true });
    }

    if (route.startsWith('/v1/profile') && req.method === 'GET') {
      const nick = String(url.searchParams.get('nick') || route.split('/')[3] || '').trim();
      if (!nick) return json(res, 400, { error: 'nick required' });
      let role = 'User';
      try {
        const account = await store.findAccount(nick.toLowerCase());
        if (account && account.role) role = account.role;
      } catch { }
      const stats = await statsGet(nick);
      return json(res, 200, { nick, role, total: stats.total || 0, servers: stats.servers || [] });
    }

    if (route === '/v1/session' && req.method === 'POST') {
      const body = await readBody(req);
      const nick = String(body.nick || body.name || '').trim().toLowerCase();
      const server = String(body.server || 'Неизвестно').trim().slice(0, 64);
      const seconds = Math.max(0, Math.min(86400, Number(body.seconds || 0)));
      if (!nick || !seconds) return json(res, 400, { error: 'bad session' });
      try {
        await statsAdd(nick, server, seconds);
      } catch (error) {
        return json(res, 500, { error: 'stats failed' });
      }
      return json(res, 200, { ok: true });
    }

    if (route === '/v1/players' && req.method === 'GET') {
      try {
        const list = await store.listAccounts();
        const players = (list || []).map((item) => ({ nick: item.nick, role: item.role || 'User' }));
        return json(res, 200, { players });
      } catch (error) {
        return json(res, 200, { players: [] });
      }
    }

    if (route === '/v1/chat' && req.method === 'GET') {
      const since = Number(url.searchParams.get('since') || 0);
      const messages = await chatSince(since);
      const roles = new Map();
      for (const message of messages) {
        if (!roles.has(message.name)) roles.set(message.name, await roleOf(message.name));
      }
      const now3 = Date.now();
      const typing = [];
      for (const [key, seen] of chatTyping) {
        if (now3 - seen <= 4000) typing.push(key);
        else chatTyping.delete(key);
      }
      const avatarMap = new Map();
      for (const message of messages) {
        if (!avatarMap.has(message.name)) avatarMap.set(message.name, await avatarGet(message.name));
      }
      const withRoles = messages.map((message) => ({
        ...message,
        role: roles.get(message.name) || 'User',
        avatar: avatarMap.get(message.name) || '',
      }));
      return json(res, 200, { messages: withRoles, typing });
    }

    if (route === '/v1/chat/clear' && req.method === 'POST') {
      const key = String(req.headers['x-chat-key'] || '');
      const expected = process.env.CHAT_ADMIN_KEY || '';
      if (!expected || key !== expected) return json(res, 403, { error: 'forbidden' });
      await chatClear();
      return json(res, 200, { ok: true });
    }

    if (route === '/v1/chat/typing' && req.method === 'POST') {
      const body = await readBody(req);
      const name = String(body.name || body.nickname || body.nick || '').trim().slice(0, 32);
      if (name) chatTyping.set(name, Date.now());
      return json(res, 200, { ok: true });
    }
    // ---------- /chat ----------

    // ---------- cosmetics ----------
    if (route === '/v1/cosmetics' && req.method === 'POST') {
      const body = await readBody(req);
      const name = String(body.name || '').trim().toLowerCase().slice(0, 32);
      if (!name) return json(res, 400, { error: 'bad cosmetic' });
      const clean = (value) => (value ? String(value).trim().slice(0, 32) : '');
      const look = {
        cape: clean(body.cape),
        wings: clean(body.wings),
        bodywear: clean(body.bodywear),
        pet: clean(body.pet),
        hat: clean(body.hat),
      };
      cosmetics.set(name, look);
      void persistCosmetics();
      return json(res, 200, { ok: true });
    }

    if (route === '/v1/cosmetics' && req.method === 'GET') {
      const out = {};
      for (const [name, look] of cosmetics) out[name] = look;
      return json(res, 200, out);
    }
    // ---------- /cosmetics ----------

    // ---------- telegram shop (Stars) ----------
    if (route === '/v1/entitlement' && req.method === 'GET') {
      const shopSecret = process.env.TG_SHOP_SECRET || '';
      if (!shopSecret) return json(res, 503, { error: 'shop disabled' });
      const nick = String(url.searchParams.get('name') || '').trim().toLowerCase();
      if (!nick) return json(res, 400, { error: 'bad name' });
      const expected = crypto.createHmac('sha256', shopSecret).update('entitlement|' + nick).digest('hex');
      const provided = String(req.headers['x-shop-signature'] || '').trim().toLowerCase();
      if (!provided || provided.length !== expected.length
          || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(provided))) {
        return json(res, 403, { error: 'bad signature' });
      }
      const account = await store.findAccount(nick);
      if (!account) return json(res, 200, { exists: false, plus: false });
      const plan = String(account.plan || 'Classic');
      return json(res, 200, { exists: true, plan, plus: plan.toLowerCase().includes('plus') });
    }

    if (route === '/v1/tg/purchase' && req.method === 'POST') {
      const shopSecret = process.env.TG_SHOP_SECRET || '';
      if (!shopSecret) return json(res, 503, { error: 'shop disabled' });
      const body = await readBody(req);
      const nick = String(body.nick || '').trim().toLowerCase();
      const chargeId = String(body.chargeId || '').trim();
      const stars = Number(body.stars || 0);
      const telegramId = String(body.telegramId || '');
      const username = String(body.username || '');
      if (!nick || !chargeId || !Number.isFinite(stars) || stars !== 200) {
        return json(res, 400, { error: 'bad purchase' });
      }
      const expected = crypto.createHmac('sha256', shopSecret)
        .update(nick + '|' + chargeId + '|' + stars + '|' + telegramId)
        .digest('hex');
      const provided = String(req.headers['x-shop-signature'] || '').trim().toLowerCase();
      if (!provided || provided.length !== expected.length
          || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(provided))) {
        return json(res, 403, { error: 'bad signature' });
      }
      const purchasesFile = path.join(DATA_DIR, 'tg-purchases.json');
      let purchases = [];
      try { purchases = JSON.parse(fs.readFileSync(purchasesFile, 'utf8')) || []; } catch { purchases = []; }
      if (!Array.isArray(purchases)) purchases = [];
      const existingPurchase = purchases.find((item) => item && item.chargeId === chargeId);
      const account = await store.findAccount(nick);
      if (!account) return json(res, 404, { error: 'account not found' });
      if (existingPurchase) {
        return json(res, 200, { ok: true, already: true, nick: account.nick, plan: account.plan || 'Classic+Plus' });
      }
      const updated = await store.updateAccount(account.nick, { plan: 'Classic+Plus' }) || account;
      purchases.push({ nick: account.nick, chargeId, stars, telegramId, username, at: Date.now() });
      try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.writeFileSync(purchasesFile, JSON.stringify(purchases, null, 2));
      } catch { }
      console.log('[shop] granted visuals to', account.nick, 'charge', chargeId);
      return json(res, 200, { ok: true, nick: account.nick, plan: updated.plan || 'Classic+Plus' });
    }

    if (route === '/v1/keys/health' && req.method === 'GET') {
      return json(res, 200, { ok: true });
    }

    // ---------- license keys (online shop) ----------
    if (route === '/v1/keys/issue' && req.method === 'POST') {
      try {
        const shopSecret = process.env.TG_SHOP_SECRET || '';
        if (!shopSecret) return json(res, 503, { error: 'shop disabled' });
        const body = await readBody(req);
        const tier = String(body.tier || 'basic').toLowerCase();
        const telegramId = String(body.telegramId || '');
        if (!telegramId) return json(res, 400, { error: 'bad telegram id' });
        const expected = crypto.createHmac('sha256', shopSecret)
          .update(tier + '|' + telegramId).digest('hex');
        const provided = String(req.headers['x-shop-signature'] || '').trim().toLowerCase();
        if (!provided || provided.length !== expected.length
            || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(provided))) {
          return json(res, 403, { error: 'bad signature' });
        }
        const role = tier === 'beta' ? 'Beta' : null;
        let key = '';
        for (let attempt = 0; attempt < 5 && !key; attempt += 1) {
          const raw = crypto.randomBytes(12);
          const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
          let bodyKey = '';
          for (let i = 0; i < 12; i += 1) bodyKey += alphabet[raw[i] % alphabet.length];
          const candidate = 'SHADE-' + bodyKey.slice(0, 4) + '-' + bodyKey.slice(4, 8) + '-' + bodyKey.slice(8, 12);
          if (!(await store.findKey(candidate))) key = candidate;
        }
        if (!key) return json(res, 500, { error: 'key generation failed' });
        await store.createKey({ key, tier, role, telegramId });
        return json(res, 200, { ok: true, key, tier, role });
      } catch (error) {
        if (String(error && error.message) === 'keys_require_database') {
          return json(res, 503, { error: 'Ключи доступны только в онлайн-режиме: на сервере нет базы данных.' });
        }
        console.error('[keys] issue failed', error && error.message);
        return json(res, 500, { error: 'Не удалось выдать ключ. Напиши в поддержку.' });
      }
    }

    if (route === '/v1/keys/redeem' && req.method === 'POST') {
      if (rateLimited(req, 'keys-redeem', 30)) return json(res, 429, { error: 'Слишком много попыток. Попробуй позже.' });
      try {
        const account = await authAccount(req);
        if (!account) return json(res, 401, { error: 'Войди в лаунчер, чтобы активировать ключ' });
        const body = await readBody(req);
        const key = String(body.key || '').trim().toUpperCase();
        if (!key) return json(res, 400, { error: 'Введи ключ' });
        const found = await store.findKey(key);
        if (!found) return json(res, 404, { error: 'Ключ не найден' });
        if (found.usedBy) return json(res, 409, { error: 'Ключ уже активирован' });
        const consumed = await store.consumeKey(key, account.nick);
        if (!consumed) return json(res, 409, { error: 'Ключ уже активирован' });
        const ROLE_RANK = { user: 0, media: 1, beta: 1, tester: 2, admin: 3, owner: 4 };
        const currentRank = ROLE_RANK[String(account.role || 'User').toLowerCase()] || 0;
        const grantRank = consumed.role ? (ROLE_RANK[String(consumed.role).toLowerCase()] || 0) : -1;
        const nextRole = grantRank > currentRank ? consumed.role : account.role;
        const updated = await store.updateAccount(account.nick, { plan: 'Classic+Plus', role: nextRole }) || account;
        return json(res, 200, { ok: true, key: consumed.key, tier: consumed.tier, plan: updated.plan, role: updated.role });
      } catch (error) {
        if (String(error && error.message) === 'keys_require_database') {
          return json(res, 503, { error: 'Ключи доступны только в онлайн-режиме: на сервере нет базы данных.' });
        }
        console.error('[keys] redeem failed', error && error.message);
        return json(res, 500, { error: 'Не удалось активировать ключ.' });
      }
    }

    // ---------- party ----------
    // приглашать и принимать пати могут только игроки с ShadeVisuals (presence, TTL 30с)
    const modUserFresh = (name) => {
      const seen = presence.get(String(name || '').toLowerCase());
      return Boolean(seen) && Date.now() - seen <= 45000;
    };

    function partyOf(nick) {
      const key = String(nick || '').toLowerCase();
      for (const [leader, party] of parties) {
        if (leader === key || party.members.has(key)) return { leader, party };
      }
      return null;
    }

    if (route === '/api/party/invite' && req.method === 'POST') {
      const body = await readBody(req);
      const from = String(body.from || '').toLowerCase().slice(0, 24);
      const to = String(body.to || '').toLowerCase().slice(0, 24);
      if (!from || !to || from === to) return json(res, 400, { error: 'bad invite' });
      if (!modUserFresh(to)) return json(res, 403, { error: 'target_no_mod' });
      const existing = partyOf(from);
      const leader = existing ? existing.leader : from;
      const party = existing ? existing.party : { members: new Set(), invites: new Map(), markers: new Map() };
      if (!existing) {
        party.members.add(from);
        parties.set(leader, party);
      }
      if (party.members.has(to)) return json(res, 400, { error: 'already in party' });
      party.invites.set(to, from);
      void persistParty();
      return json(res, 200, { ok: true, leader, members: [...party.members] });
    }

    if (route === '/v1/party' && req.method === 'GET') {
      const nick = String(url.searchParams.get('nick') || '').toLowerCase().slice(0, 24);
      if (!nick) return json(res, 400, { error: 'nick required' });
      const existing = partyOf(nick);
      const pending = [];
      for (const [leader, party] of parties) {
        for (const [to, from] of party.invites) {
          if (to === nick) pending.push({ from, leader });
        }
      }
      if (!existing) return json(res, 200, { party: null, pending });
      const markers = {};
      for (const [member, marker] of existing.party.markers) markers[member] = marker;
      return json(res, 200, {
        party: { leader: existing.leader, members: [...existing.party.members] },
        pending,
        markers,
      });
    }

    if (route === '/api/party/answer' && req.method === 'POST') {
      const body = await readBody(req);
      const nick = String(body.nick || '').toLowerCase().slice(0, 24);
      const from = String(body.from || '').toLowerCase().slice(0, 24);
      const accept = Boolean(body.accept);
      if (!modUserFresh(from)) return json(res, 403, { error: 'inviter_no_mod' });
      if (!modUserFresh(to)) return json(res, 403, { error: 'target_no_mod' });
      if (!nick || !from) return json(res, 400, { error: 'bad answer' });
      const existing = partyOf(from);
      if (!existing || !existing.party.invites.has(nick)) return json(res, 404, { error: 'invite not found' });
      existing.party.invites.delete(nick);
      if (accept) {
        existing.party.members.add(nick);
        return json(res, 200, { ok: true, party: { leader: existing.leader, members: [...existing.party.members] } });
      }
      return json(res, 200, { ok: true, declined: true });
    }

    if (route === '/api/party/marker' && req.method === 'POST') {
      const body = await readBody(req);
      const nick = String(body.nick || '').toLowerCase().slice(0, 24);
      if (!nick) return json(res, 400, { error: 'nick required' });
      const existing = partyOf(nick);
      if (!existing) return json(res, 404, { error: 'no party' });
      if (body.clear) existing.party.markers.delete(nick);
      else existing.party.markers.set(nick, { x: Number(body.x) || 0, y: Number(body.y) || 0, z: Number(body.z) || 0, dim: String(body.dim || '') });
      return json(res, 200, { ok: true });
    }

    if (route === '/api/party/leave' && req.method === 'POST') {
      const body = await readBody(req);
      const nick = String(body.nick || '').toLowerCase().slice(0, 24);
      const existing = partyOf(nick);
      if (!existing) return json(res, 200, { ok: true });
      existing.party.members.delete(nick);
      existing.party.markers.delete(nick);
      if (existing.leader === nick || existing.party.members.size === 0) parties.delete(existing.leader);
      return json(res, 200, { ok: true });
    }

    // ---------- updater ----------
    if (route === '/api/mod/upload' && req.method === 'POST') {
      const key = String(req.headers['x-chat-key'] || '');
      const expected = process.env.CHAT_ADMIN_KEY || '';
      if (!expected || key !== expected) return json(res, 403, { error: 'forbidden' });
      const version = String(url.searchParams.get('version') || '').trim().slice(0, 32);
      if (!version) return json(res, 400, { error: 'version required' });
      try {
        const chunks = [];
        let size = 0;
        const done = new Promise((resolve, reject) => {
          req.on('data', (chunk) => {
            size += chunk.length;
            if (size > 200 * 1024 * 1024) { reject(new Error('too large')); req.destroy(); return; }
            chunks.push(chunk);
          });
          req.on('end', () => resolve(true));
          req.on('error', reject);
        });
        await done;
        if (size < 1024) return json(res, 400, { error: 'empty body' });
        const modBuffer = Buffer.concat(chunks);
        fs.writeFileSync(MOD_JAR, modBuffer);
        try {
          if (store.saveModFile) await store.saveModFile(version, modBuffer);
        } catch (error) {
          console.warn('[mod] db save failed:', error && error.message);
        }
        const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost';
        await persistMod(version, 'https://' + host + '/v1/mod/download');
        return json(res, 200, { ok: true, version, size });
      } catch (error) {
        return json(res, 500, { error: String(error.message || error) });
      }
    }

    if (route === '/api/admin/release' && req.method === 'POST') {
      const admin = await requireAdmin(req);
      if (!admin) return json(res, 403, { error: 'Нужна роль Admin' });
      try {
        const body = await readBody(req);
        const version = String(body.version || '').trim().slice(0, 32);
        const url = String(body.url || '').trim().slice(0, 500);
        if (!version || !url) return json(res, 400, { error: 'version и url обязательны' });
        const delays = body.delays && typeof body.delays === 'object' ? body.delays : {};
        const record = {
          version,
          url,
          releasedAt: Number(body.releasedAt || 0) || Date.now(),
          delays: {
            beta: Number(delays.beta != null ? delays.beta : 0),
            pro: Number(delays.pro != null ? delays.pro : 24),
            default: Number(delays.default != null ? delays.default : 72),
          },
        };
        await store.setState('launcher_release', JSON.stringify(record));
        return json(res, 200, { ok: true, release: record });
      } catch (error) {
        console.error('[release] failed', error && error.message);
        return json(res, 500, { error: 'release failed' });
      }
    }

    if (route === '/api/mod/publish' && req.method === 'POST') {
      const key = String(req.headers['x-chat-key'] || '');
      const expected = process.env.CHAT_ADMIN_KEY || '';
      if (!expected || key !== expected) return json(res, 403, { error: 'forbidden' });
      const body = await readBody(req);
      const version = String(body.version || '').trim().slice(0, 32);
      const url = String(body.url || '').trim().slice(0, 500);
      if (!version || !url) return json(res, 400, { error: 'version и url обязательны' });
      await persistMod(version, url);
      return json(res, 200, { ok: true, version, url });
    }

    if (route === '/v1/mod') {
      const stored = readMod();
      const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost';
      const fallbackUrl = 'https://' + host + '/v1/mod/download';
      return json(res, 200, {
        version: stored.version || '0.0.51',
        url: stored.url || fallbackUrl,
      });
    }

    if (route === '/v1/mod/download') {
      let data = null;
      try {
        data = fs.readFileSync(MOD_JAR);
      } catch {
        data = null;
      }
      if (!data) {
        try {
          const stored = readMod();
          data = await store.getModFile(stored.version || '');
        } catch (error) {
          console.warn('[mod] db read failed:', error && error.message);
        }
      }
      if (!data) {
        json(res, 404, { error: 'mod not uploaded yet' });
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/java-archive',
        'Content-Length': data.length,
      });
      res.end(data);
      return;
    }

    if (route === '/v1/update') {
      const stored = await readLauncherRelease();
      const version = stored.version || process.env.LAUNCHER_VERSION || '1.0.0';
      const url = stored.url || process.env.LAUNCHER_URL
        || ('http://' + (req.headers.host || 'localhost') + '/update/ShadeVisualsLoader.zip');
      const account = await authAccount(req).catch(() => null);
      const role = String((account && account.role) || url.searchParams.get('role') || 'User').toLowerCase();
      const plan = String((account && account.plan) || url.searchParams.get('plan') || 'Classic').toLowerCase();
      let channel = 'default';
      if (['beta', 'tester', 'admin', 'owner', 'media'].includes(role)) channel = 'beta';
      else if (plan.includes('plus')) channel = 'pro';
      const delays = stored.delays || {};
      const delayHours = Number(delays[channel] != null ? delays[channel] : (channel === 'beta' ? 0 : channel === 'pro' ? 24 : 72));
      const releasedAt = Number(stored.releasedAt || 0) || (fs.existsSync(UPDATE_FILE) ? fs.statSync(UPDATE_FILE).mtimeMs : 0);
      const availableAt = releasedAt + (Number.isFinite(delayHours) ? delayHours : 0) * 3600 * 1000;
      if (releasedAt && Date.now() < availableAt) {
        return json(res, 200, { version: null, url: null, available: false, channel, availableAt });
      }
      return json(res, 200, { version, url, available: true, channel });
    }
    // ---------- /updater ----------

    // ---------- party ----------
    if (route === '/v1/party/invite' && req.method === 'POST') {
      const body = await readBody(req);
      const from = String(body.from || '').trim().toLowerCase().slice(0, 32);
      const to = String(body.to || '').trim().toLowerCase().slice(0, 32);
      if (!from || !to || from === to) return json(res, 400, { error: 'bad invite' });
      partyInvites.set(to, { from, at: Date.now() });
      return json(res, 200, { ok: true });
    }

    if (route === '/v1/party/invites' && req.method === 'GET') {
      const name = String(url.searchParams.get('name') || '').trim().toLowerCase();
      const out = [];
      for (const [to, invite] of partyInvites) {
        if (Date.now() - invite.at > 120000) { partyInvites.delete(to); continue; }
        if (!modUserFresh(invite.from)) { partyInvites.delete(to); continue; }
        if (to === name) out.push(invite.from);
      }
      return json(res, 200, { invites: out });
    }

    if (route === '/v1/party/reply' && req.method === 'POST') {
      const body = await readBody(req);
      const from = String(body.from || '').trim().toLowerCase().slice(0, 32);
      const to = String(body.to || '').trim().toLowerCase().slice(0, 32);
      const accept = Boolean(body.accept);
      partyInvites.delete(to);
      if (!accept) return json(res, 200, { ok: true, joined: false });
      let id = partyMembers.get(from);
      if (!id) { id = 'p' + (++partySeq); partyMembers.set(from, id); }
      partyMembers.set(to, id);
      if (!partyMarkers.has(id)) partyMarkers.set(id, []);
      return json(res, 200, { ok: true, joined: true, party: id });
    }

    if (route === '/v1/party/leave' && req.method === 'POST') {
      const body = await readBody(req);
      const name = String(body.name || '').trim().toLowerCase();
      partyMembers.delete(name);
      return json(res, 200, { ok: true });
    }

    if (route === '/v1/party' && req.method === 'GET') {
      const name = String(url.searchParams.get('name') || '').trim().toLowerCase();
      const id = partyMembers.get(name) || null;
      const members = [];
      if (id) for (const [member, party] of partyMembers) if (party === id) members.push(member);
      return json(res, 200, { party: id, members });
    }

    if (route === '/v1/party/marker' && req.method === 'POST') {
      const body = await readBody(req);
      const name = String(body.name || '').trim().toLowerCase();
      const id = partyMembers.get(name);
      if (!id) return json(res, 403, { error: 'not in party' });
      const list = partyMarkers.get(id) || [];
      list.push({ name, x: Number(body.x || 0), y: Number(body.y || 0), z: Number(body.z || 0), at: Date.now() });
      while (list.length > 50) list.shift();
      partyMarkers.set(id, list);
      return json(res, 200, { ok: true });
    }

    if (route === '/v1/party/markers' && req.method === 'GET') {
      const name = String(url.searchParams.get('name') || '').trim().toLowerCase();
      const id = partyMembers.get(name);
      if (!id) return json(res, 200, { markers: [] });
      const list = (partyMarkers.get(id) || []).filter((m) => Date.now() - m.at < 300000);
      return json(res, 200, { markers: list });
    }
    // ---------- /party ----------

    if (route.startsWith('/api/')) {
      return json(res, 404, { error: 'Неизвестный метод API' });
    }

    const relative = route === '/' ? 'index.html' : decodeURIComponent(route.replace(/^\//, ''));
    const filePath = path.join(SITE_DIR, relative);
    if (!filePath.startsWith(SITE_DIR)) {
      res.writeHead(403);
      return res.end('forbidden');
    }
    fs.readFile(filePath, (error, data) => {
      if (error) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
      });
      res.end(data);
    });
  } catch (error) {
    const message = String(error && error.message ? error.message : '');
    if (message.includes('accounts_hwid_key')) {
      return json(res, 409, { error: 'Этот ПК уже привязан к другому аккаунту — войди в него или сбрось HWID в админке' });
    }
    if (message.includes('accounts_pkey') || message.includes('accounts_nick')) {
      return json(res, 409, { error: 'Этот ник уже занят — войди в аккаунт' });
    }
    json(res, 500, { error: message || 'internal error' });
  }
});

ensureAvatarTable().catch(() => {});
ensurePersistence().catch(() => {});
ensureStatsTable().catch(() => {});
console.log('[shop] env present:', ['OWNER_KEY', 'TG_SHOP_SECRET', 'TG_WEBHOOK_SECRET', 'CHAT_ADMIN_KEY', 'TG_SHOP_ADMIN_ID', 'TG_SHOP_BOT_TOKEN'].filter((name) => Boolean(process.env[name])).join(', ') || 'none');
async function loadAppSecrets() {
  try {
    if (!store.getState) return;
    const raw = await store.getState('app_secrets');
    if (!raw) return;
    const data = JSON.parse(raw);
    for (const key of Object.keys(data)) {
      if (data[key] && !process.env[key]) process.env[key] = String(data[key]);
    }
    console.log('[setup] secrets loaded from db');
  } catch (error) {
    console.warn('[setup] secrets load failed:', error && error.message);
  }
}

loadAppSecrets().finally(() => {
server.listen(PORT, process.env.HOST || '0.0.0.0', () => {
  console.log('ShadeVisuals site + API: http://127.0.0.1:' + PORT);
  console.log('profile: http://127.0.0.1:' + PORT + '/profile.html');
});
});
