'use strict';

const http = require('http');
const https = require('https');
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT) || 3000;
const STORE_PATH = path.join(__dirname, 'updates.json');
const MAX_UPDATES = 200;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const SUMMARY_MS = 60_000;
const ALLOWED_ORIGINS = new Set([
  'http://127.0.0.1:5173',
  'http://localhost:5173',
]);

function readBotToken() {
  let env;
  try {
    env = fs.readFileSync(path.join(__dirname, '.env'), 'utf8');
  } catch {
    console.error('Cannot read .env; set TELEGRAM_BOT_TOKEN in that file.');
    process.exit(1);
  }

  for (const line of env.split(/\r?\n/)) {
    const separator = line.indexOf('=');
    if (separator < 0 || line.slice(0, separator).trim() !== 'TELEGRAM_BOT_TOKEN') continue;
    const token = line.slice(separator + 1).trim();
    if (/^[A-Za-z0-9_:-]+$/.test(token)) return token;
    break;
  }

  console.error('TELEGRAM_BOT_TOKEN is missing, empty, or invalid in .env.');
  process.exit(1);
}

const botToken = readBotToken();

function telegramGet(endpoint) {
  return new Promise((resolve, reject) => {
    let deadline;
    // Never propagate raw network errors or Telegram response bodies into logs.
    function fail(message) {
      clearTimeout(deadline);
      reject(new Error(message));
    }

    try {
      const request = https.get({
        hostname: 'api.telegram.org',
        path: `/bot${botToken}/${endpoint}`,
      }, (response) => {
        response.on('error', () => fail('Telegram response interrupted'));
        if (response.statusCode !== 200) {
          fail(`HTTP ${response.statusCode}`);
          response.resume();
          return;
        }

        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => { body += chunk; });
        response.on('end', () => {
          let payload;
          try {
            payload = JSON.parse(body);
          } catch {
            fail('Invalid Telegram JSON');
            return;
          }

          if (payload?.ok !== true) {
            fail('Telegram rejected the request');
            return;
          }

          clearTimeout(deadline);
          resolve(payload.result);
        });
      });

      request.on('error', () => fail('Telegram request failed'));
      deadline = setTimeout(() => {
        fail('Telegram request timed out');
        request.destroy();
      }, 5000);
    } catch {
      fail('Telegram request failed');
    }
  });
}

async function checkBot() {
  try {
    const bot = await telegramGet('getMe');
    if (!Number.isSafeInteger(bot?.id)
        || typeof bot.username !== 'string'
        || !/^[A-Za-z0-9_]+$/.test(bot.username)) {
      throw new Error('Invalid bot identity');
    }
    console.log(`Bot OK id=${bot.id} username=${bot.username}`);
  } catch (error) {
    console.log(`getMe failed: ${error.message}`);
  }
}

function loadStore() {
  try {
    const updates = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
    if (!Array.isArray(updates) || updates.some((update) =>
      !Number.isSafeInteger(update?.update_id)
      || typeof update.receivedAt !== 'string'
      || !Number.isFinite(Date.parse(update.receivedAt)))) {
      throw new Error('Invalid store');
    }
    return updates;
  } catch {
    console.warn('Warning: updates.json is missing or unreadable; starting with an empty store.');
    return [];
  }
}

let store = loadStore();
// Keep seen IDs for the life of the process, even after their rows age out.
const seenIds = new Set(store.map((update) => update.update_id));

function pruneStore() {
  const cutoff = Date.now() - MAX_AGE_MS;
  store = store.filter((update) => {
    const date = update.message?.date;
    const time = Number.isFinite(date) ? date * 1000 : Date.parse(update.receivedAt);
    return time >= cutoff;
  });

  if (store.length > MAX_UPDATES) {
    store.sort((a, b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt));
    store.splice(0, store.length - MAX_UPDATES);
  }
}

function persistStore() {
  const tmp = `${STORE_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store), { mode: 0o600 });
  fs.renameSync(tmp, STORE_PATH);
}

pruneStore();

// --- Hermes-store feed reader (Worker D, 21 Nov 2026) ---
// Direction (a) from HERMES-FEED-DESIGN.md: the backend tails Hermes' own
// SQLite store read-only over SSH (snapshot-copy pattern). ZERO Telegram API
// calls from this reader — the old shadow getUpdates poller stays DISABLED
// (DISABLE_POLLER=1) because ANY getUpdates call collides with Hermes'
// long-poll and parks its Telegram adapter (incident 21 Nov ~01:57 WIB).
// NEVER log full message text: logs carry row ids + char counts only.
// EVEN_FEED_SOURCE_DB / EVEN_FEED_SOURCE_WAL override the snapshot source
// (test only — point them at a scratch copy, never at the live store).
const FEED_POLL_MS = 5_000;
const FEED_BACKFILL = 5; // first run only: last N rows as catch-up
const FEED_MAX_ROWS = 200; // per poll
const FEED_SSH_TIMEOUT_MS = 10_000;
const FEED_CURSOR_PATH = path.join(__dirname, '.hermes-cursor.json');
const FEED_SEEN_MAX = 500; // platform_message_id dedupe window
const HERMES_UPDATE_BASE = 4_000_000_000; // synthetic update_id range for Hermes rows
const FEED_SOURCE_DB = process.env.EVEN_FEED_SOURCE_DB || '/root/.hermes/state.db';
const FEED_SOURCE_WAL = process.env.EVEN_FEED_SOURCE_WAL || '/root/.hermes/state.db-wal';

// Runs ON the sandbox against the snapshot copy (/tmp/even-feed.db).
// argv[1]: 'INIT' (first run: last FEED_BACKFILL rows) or a numeric cursor.
// Prints one JSON line: {max_id, session_id, rows:
// [id, tg_id, ts, content, display_kind, session_id, chat_id, display_name]}.
// Shipped base64 over the SSH command line so no shell quoting is involved.
// NOTE (deviation from HERMES-FEED-DESIGN §4.1, which says mode=ro): the
// COPY is opened read-write, not read-only. The copy is disposable and is
// re-copied every poll, so read-write is safe — and it lets SQLite rebuild
// a stale -shm / recover the WAL, which a read-only open cannot do. The
// LIVE store file is still never opened by this code at all.
const FEED_QUERY_PY = `
import sqlite3, json, sys
con = sqlite3.connect('/tmp/even-feed.db')
cur = con.cursor()
cur.execute('SELECT MAX(id) FROM messages')
max_id = cur.fetchone()[0] or 0
cur.execute("SELECT id FROM sessions WHERE source = 'telegram' ORDER BY started_at DESC LIMIT 1")
row = cur.fetchone()
current_session = row[0] if row else None
base = ('SELECT m.id, m.platform_message_id, m.timestamp, m.content, '
  'm.display_kind, s.id, s.chat_id, s.display_name FROM messages m '
  'JOIN sessions s ON s.id = m.session_id WHERE m.role = \\'user\\' '
  'AND m.session_id = (SELECT id FROM sessions WHERE source = '
  '\\'telegram\\' ORDER BY started_at DESC LIMIT 1) '
  'AND m.active = 1 AND m.compacted = 0 ')
arg = sys.argv[1]
if arg == 'INIT':
    cur.execute(base + 'ORDER BY m.id DESC LIMIT 5')
    rows = cur.fetchall()
    rows.reverse()
else:
    cur.execute(base + 'AND m.id > ? ORDER BY m.id ASC LIMIT 200', (int(arg),))
    rows = cur.fetchall()
print(json.dumps({'max_id': max_id, 'session_id': current_session, 'rows': rows}))
`;
const FEED_QUERY_B64 = Buffer.from(FEED_QUERY_PY, 'utf8').toString('base64');

function loadFeedCursor() {
  try {
    const cursor = JSON.parse(fs.readFileSync(FEED_CURSOR_PATH, 'utf8'));
    if (Number.isSafeInteger(cursor?.last_id)
        && typeof cursor.session_id === 'string') return cursor;
  } catch { /* first run — no cursor yet */ }
  return null;
}

let hermesCursor = loadFeedCursor();
// Rebuild the Telegram-id dedupe set from already-stored Hermes rows.
const seenTgIds = new Set(store
  .filter((update) => update.source === 'hermes')
  .map((update) => update.message?.message_id)
  .filter(Number.isSafeInteger));

function saveFeedCursor() {
  if (!hermesCursor) return;
  const tmp = `${FEED_CURSOR_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(hermesCursor), { mode: 0o600 });
  fs.renameSync(tmp, FEED_CURSOR_PATH);
}

const stats = {
  polls: 0,
  received: 0,
  added: 0,
  dupes: 0,
  errors: 0,
  lastPollAt: null,
  lastError: null,
  feedPolls: 0,
  feedAdded: 0,
  feedDupes: 0,
  feedErrors: 0,
  feedLastAt: null,
  feedLastError: null,
};

let polling = false;
let shuttingDown = false;
let lastPollErrorLog = -Infinity;

function recordPollError(message) {
  stats.errors++;
  stats.lastError = message;
  const now = process.uptime() * 1000;
  if (now - lastPollErrorLog >= SUMMARY_MS) {
    lastPollErrorLog = now;
    console.log(`Poll failed: ${message}`);
  }
}

async function poll() {
  if (polling || shuttingDown) return;
  polling = true;
  stats.polls++;
  stats.lastPollAt = new Date().toISOString();

  let added = 0;
  let failure = null;
  try {
    // No offset: this shadow poller must not acknowledge the other poller's updates.
    const updates = await telegramGet('getUpdates?timeout=0');
    if (shuttingDown) return;
    if (!Array.isArray(updates) ||
        updates.some((update) => !Number.isSafeInteger(update?.update_id))) {
      throw new Error('Invalid Telegram update batch');
    }

    const receivedAt = new Date().toISOString();
    stats.received += updates.length;
    for (const update of updates) {
      if (seenIds.has(update.update_id)) {
        stats.dupes++;
        continue;
      }

      seenIds.add(update.update_id);
      update.receivedAt = receivedAt;
      store.push(update);
      added++;
    }
    stats.added += added;
  } catch (error) {
    failure = error.message;
  } finally {
    polling = false;
  }

  if (shuttingDown) return;
  const beforePrune = store.length;
  pruneStore();
  if (added > 0 || store.length !== beforePrune) {
    try {
      persistStore();
    } catch {
      const message = 'Could not persist updates.json';
      failure = failure ? `${failure}; ${message}` : message;
    }
  }
  if (failure) recordPollError(failure);
}

function feedRemoteCommand(cursorArg) {
  // Snapshot the live DB (+WAL if present) to /tmp, then run the read-only
  // query against the COPY. The live file is never opened, never written.
  // Drop any stale -shm first: a torn copy can leave a wal-index that does
  // not match the fresh image, and a read-only open cannot rebuild it
  // (observed 21 Nov: 8 consecutive "malformed" polls in the live test).
  return `rm -f /tmp/even-feed.db-shm; cp ${FEED_SOURCE_DB} /tmp/even-feed.db && { cp ${FEED_SOURCE_WAL} /tmp/even-feed.db-wal 2>/dev/null || true; } && echo ${FEED_QUERY_B64} | base64 -d | python3 - ${cursorArg}`;
}

function fetchHermesRows(cursorArg) {
  return new Promise((resolve, reject) => {
    execFile('ssh', [
      '-i', '/home/hatch/.ssh/id_ed25519',
      '-p', '25230',
      '-o', 'UserKnownHostsFile=/home/hatch/.ssh/known_hosts',
      '-o', 'ControlMaster=auto',
      '-o', 'ControlPath=/home/hatch/.ssh/cm-%r@%h-%p',
      '-o', 'ControlPersist=60',
      '-o', 'ConnectTimeout=10',
      '-o', 'BatchMode=yes',
      'root@sg-sgp04.altare.global',
      feedRemoteCommand(cursorArg),
    ], { timeout: FEED_SSH_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      if (error) return reject(new Error(`SSH feed failed (${error.code || error.message})`));
      let payload;
      try {
        payload = JSON.parse(stdout);
      } catch {
        return reject(new Error('Invalid feed JSON'));
      }
      if (!Number.isSafeInteger(payload?.max_id) || !Array.isArray(payload?.rows)) {
        return reject(new Error('Invalid feed payload'));
      }
      resolve(payload);
    });
  });
}

function hermesRowToUpdate(row) {
  const [id, tgId, ts, content, displayKind, , chatIdStr, displayName] = row;
  const chatId = Number(chatIdStr);
  // The store holds the owner's 1:1 DM with Wowo only — sender is always the
  // owner ("You"); empty content or a non-NULL display_kind means media
  // (unverified shape) → placeholder, never a crash.
  const hasText = typeof content === 'string' && content.length > 0 && !displayKind;
  return {
    update_id: HERMES_UPDATE_BASE + id,
    source: 'hermes',
    message: {
      message_id: Number(tgId) || id,
      chat: { id: chatId, title: displayName || 'Wowo', type: 'private' },
      from: { id: chatId, first_name: 'You' },
      date: Math.floor(ts),
      text: hasText ? content : '[message]',
    },
    receivedAt: new Date(ts * 1000).toISOString(),
  };
}

let feedPolling = false;
let feedTimer;
let lastFeedErrorLog = -Infinity;

function recordFeedError(message) {
  stats.feedErrors++;
  stats.feedLastError = message;
  const now = process.uptime() * 1000;
  if (now - lastFeedErrorLog >= SUMMARY_MS) {
    lastFeedErrorLog = now;
    console.log(`Feed failed: ${message}`);
  }
}

async function pollHermes() {
  if (feedPolling || shuttingDown) return;
  feedPolling = true;
  stats.feedPolls++;
  stats.feedLastAt = new Date().toISOString();

  let added = 0;
  let failure = null;
  try {
    const firstRun = hermesCursor === null;
    const payload = await fetchHermesRows(firstRun ? 'INIT' : String(hermesCursor.last_id));

    // Re-baseline (design §4.1): DB replaced/reset (ids went backwards) or a
    // new Telegram session appeared — adopt the new head, never re-deliver
    // the whole history.
    if (!firstRun && (payload.max_id < hermesCursor.last_id
        || (payload.session_id && payload.session_id !== hermesCursor.session_id))) {
      hermesCursor = {
        last_id: payload.max_id,
        session_id: payload.session_id || hermesCursor.session_id,
        updated_at: new Date().toISOString(),
      };
      saveFeedCursor();
      console.log(`Feed re-baselined: cursor=${payload.max_id}`);
    } else {
      const receivedAt = new Date().toISOString();
      for (const row of payload.rows) {
        if (!Array.isArray(row) || row.length !== 8
            || !Number.isSafeInteger(row[0]) || !Number.isFinite(row[2])) {
          failure = 'Invalid feed row';
          continue;
        }
        const tgId = row[1];
        if (seenTgIds.has(tgId)) {
          stats.feedDupes++;
          continue;
        }
        const update = hermesRowToUpdate(row);
        if (!Number.isSafeInteger(update.message.chat.id)) {
          failure = 'Invalid feed row';
          continue;
        }
        seenIds.add(update.update_id);
        seenTgIds.add(tgId);
        if (seenTgIds.size > FEED_SEEN_MAX) {
          seenTgIds.delete(seenTgIds.values().next().value);
        }
        update.receivedAt = receivedAt;
        store.push(update);
        added++;
        hermesCursor = {
          last_id: row[0],
          session_id: row[5],
          last_platform_message_id: tgId,
          updated_at: receivedAt,
        };
      }
      stats.feedAdded += added;
      if (added > 0) saveFeedCursor();
      if (firstRun && added > 0) {
        console.log(`Feed catch-up: ${added} recent rows (cursor=${hermesCursor.last_id})`);
      }
    }
  } catch (error) {
    failure = error.message;
  } finally {
    feedPolling = false;
  }

  if (shuttingDown) return;
  const beforePrune = store.length;
  pruneStore();
  if (added > 0 || store.length !== beforePrune) {
    try {
      persistStore();
    } catch {
      const message = 'Could not persist updates.json';
      failure = failure ? `${failure}; ${message}` : message;
    }
  }
  if (failure) recordFeedError(failure);
}

function summary() {
  return `polls=${stats.polls} added=${stats.added} dupes=${stats.dupes} errors=${stats.errors} stored=${store.length} feedPolls=${stats.feedPolls} feedAdded=${stats.feedAdded} feedErrors=${stats.feedErrors} feedCursor=${hermesCursor?.last_id ?? '-'}`;
}

function displayName(from) {
  if (from?.first_name) {
    return from.last_name ? `${from.first_name} ${from.last_name}` : from.first_name;
  }
  return from?.username ? `@${from.username}` : 'bot';
}

function snippetFor(message) {
  let text;
  if (typeof message.text === 'string') text = message.text;
  else if (typeof message.caption === 'string') text = message.caption;
  else if (message.photo) text = '[photo]';
  else if (message.voice) text = `[voice 0:${String(message.voice.duration).padStart(2, '0')}]`;
  else if (message.video) text = '[video]';
  else if (message.sticker) text = '[sticker]';
  else if (message.document) text = '[document]';
  else text = '[message]';

  return text.length > 40 ? `${text.slice(0, 40)}...` : text;
}

function newestFirst(a, b) {
  return b.ts - a.ts || b.receivedAtMs - a.receivedAtMs;
}

function digest() {
  const byChat = new Map();
  let total = 0;

  for (const update of store) {
    const message = update.message;
    const chatId = message?.chat?.id;
    if (!Number.isSafeInteger(chatId)) continue;

    total++;
    const current = byChat.get(chatId);
    const receivedAtMs = Date.parse(update.receivedAt);
    const ts = Number.isFinite(message.date) ? message.date : Math.floor(receivedAtMs / 1000);
    const entry = { chatId, message, ts, receivedAtMs, count: (current?.count ?? 0) + 1 };

    if (!current || newestFirst(entry, current) < 0) byChat.set(chatId, entry);
    else current.count++;
  }

  const chats = [...byChat.values()].sort(newestFirst).slice(0, 3).map((entry) => {
    const { chatId, message, count, ts } = entry;
    const sender = displayName(message.from);
    return {
      chatId,
      title: message.chat.title ?? sender,
      sender,
      snippet: snippetFor(message),
      text: typeof message.text === 'string' ? message.text.slice(0, 500) : snippetFor(message),
      count,
      ts,
    };
  });

  return { chats, total, updatedAt: new Date().toISOString() };
}

function sendJson(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
}

// --- Phase 2 write path (27 Nov 2026, per PHASE2-SPEC.md) ---
const DM_CHAT_ID = 1109370892;
const DRAFT_TEMPLATES = ['OK', 'On my way', 'Thanks!'];
const DRAFT_DAILY_CAP = 100;
const GEMINI_HELPER = process.env.GEMINI_HELPER
  || '/home/hatch/workspace/custom-connectors/custom.gemini/bin/gemini_chat.py';
let draftDay = '';
let draftCount = 0;

function telegramPost(endpoint, body) {
  return new Promise((resolve, reject) => {
    let deadline;
    function fail(message, extra) {
      clearTimeout(deadline);
      const error = new Error(message);
      if (extra) Object.assign(error, extra);
      reject(error);
    }
    try {
      const payload = JSON.stringify(body);
      const request = https.request({
        hostname: 'api.telegram.org',
        path: `/bot${botToken}/${endpoint}`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      }, (response) => {
        response.on('error', () => fail('Telegram response interrupted'));
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => { text += chunk; });
        response.on('end', () => {
          let parsed;
          try { parsed = JSON.parse(text); } catch { return fail('Invalid Telegram JSON'); }
          if (parsed?.ok !== true) {
            const retry = parsed?.parameters?.retry_after;
            return fail(response.statusCode === 429 ? 'throttled' : 'Telegram rejected the request',
              Number.isFinite(retry) ? { retry_after: retry } : undefined);
          }
          clearTimeout(deadline);
          resolve(parsed.result);
        });
      });
      request.on('error', () => fail('Telegram request failed'));
      deadline = setTimeout(() => { fail('Telegram request timed out'); request.destroy(); }, 5000);
      request.end(payload);
    } catch { fail('Telegram request failed'); }
  });
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024) { reject(new Error('body_too_large')); request.destroy(); return; }
      chunks.push(chunk);
    });
    request.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { reject(new Error('invalid_json')); }
    });
    request.on('error', () => reject(new Error('body_read_failed')));
  });
}

function draftContext() {
  const rows = store
    .filter((u) => u.message?.chat?.id === DM_CHAT_ID && typeof u.message.text === 'string')
    .sort((a, b) => (a.message.date || 0) - (b.message.date || 0))
    .slice(-5);
  return rows.map((u) => u.message.text);
}

function geminiDrafts(context) {
  return new Promise((resolve, reject) => {
    const prompt = [
      "You are the user's terse reply assistant. Write 3 reply options, each at most 140 characters, matching the user's language (Indonesian/English mix as in the conversation). No emoji. Plain text only, one option per line, no numbering, no quotes.",
      '',
      'Conversation (newest last):',
      ...context.map((t) => `Them: ${t}`),
    ].join('\n');
    const child = execFile('python3', [GEMINI_HELPER, '--model', 'gemini-3.5-flash-lite', '--stdin', '--max-tokens', '150'],
      { timeout: 10_000, maxBuffer: 256 * 1024 }, (error, stdout) => {
        if (error) return reject(new Error('gemini_failed'));
        const lines = String(stdout).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        if (!lines.length) return reject(new Error('gemini_empty'));
        resolve(lines.slice(0, 3).map((l) => l.slice(0, 140)));
      });
    child.stdin.end(prompt);
  });
}

async function handleDraft(request, response) {
  let body;
  try { body = await readJsonBody(request); }
  catch { return sendJson(response, 400, { ok: false, error: 'invalid_json' }); }
  if (body.chatId !== DM_CHAT_ID) return sendJson(response, 403, { ok: false, error: 'chat_not_served' });

  const today = new Date().toISOString().slice(0, 10);
  if (today !== draftDay) { draftDay = today; draftCount = 0; }
  const started = Date.now();
  let drafts = null;
  let source = 'template';
  if (draftCount < DRAFT_DAILY_CAP) {
    draftCount++;
    try {
      drafts = await geminiDrafts(draftContext());
      source = 'gemini';
    } catch { drafts = null; }
  }
  if (!drafts || !drafts.length) { drafts = [...DRAFT_TEMPLATES]; source = 'template'; }
  while (drafts.length < 3) drafts.push(DRAFT_TEMPLATES[drafts.length]);
  console.log(`Draft served source=${source} chars=${drafts.map((d) => d.length).join(',')}`);
  return sendJson(response, 200, { drafts, latencyMs: Date.now() - started, source });
}

async function handleSend(request, response) {
  let body;
  try { body = await readJsonBody(request); }
  catch { return sendJson(response, 400, { ok: false, error: 'invalid_json' }); }
  if (body.chatId !== DM_CHAT_ID) return sendJson(response, 403, { ok: false, error: 'chat_not_served' });
  if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 4096) {
    return sendJson(response, 400, { ok: false, error: 'invalid_text' });
  }
  try {
    const result = await telegramPost('sendMessage', { chat_id: DM_CHAT_ID, text: body.text });
    console.log(`Sent message_id=${result.message_id} chars=${body.text.length}`);
    return sendJson(response, 200, { ok: true, message_id: result.message_id });
  } catch (error) {
    if (error.message === 'throttled') {
      return sendJson(response, 429, { ok: false, error: 'throttled', retry_after: error.retry_after ?? null });
    }
    return sendJson(response, 502, { ok: false, error: 'send_failed' });
  }
}

const server = http.createServer((request, response) => {
  const origin = request.headers.origin;
  if (ALLOWED_ORIGINS.has(origin)) {
    response.setHeader('Access-Control-Allow-Origin', origin);
    response.setHeader('Vary', 'Origin');
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }

  if (request.method === 'OPTIONS') {
    response.writeHead(204);
    response.end();
    return;
  }

  const pathname = request.url.split('?', 1)[0];
  if (request.method === 'GET') {
    if (pathname === '/health') return sendJson(response, 200, { ok: true });
    if (pathname === '/digest') return sendJson(response, 200, digest());
    if (pathname === '/stats') {
      return sendJson(response, 200, {
        polls: stats.polls,
        received: stats.received,
        added: stats.added,
        dupes: stats.dupes,
        errors: stats.errors,
        stored: store.length,
        lastPollAt: stats.lastPollAt,
        lastError: stats.lastError,
        feedPolls: stats.feedPolls,
        feedAdded: stats.feedAdded,
        feedDupes: stats.feedDupes,
        feedErrors: stats.feedErrors,
        feedLastAt: stats.feedLastAt,
        feedLastError: stats.feedLastError,
        feedCursor: hermesCursor?.last_id ?? null,
        feedSession: hermesCursor?.session_id ?? null,
        uptimeSec: Math.floor(process.uptime()),
      });
    }
  }

  if (request.method === 'POST' && pathname === '/draft') return void handleDraft(request, response);
  if (request.method === 'POST' && pathname === '/send') return void handleSend(request, response);
  if (request.method === 'POST' && pathname === '/transcribe') {
    return sendJson(response, 501, {
      error: 'not_implemented',
      message: 'voice lands Day 4',
    });
  }

  sendJson(response, 404, { error: 'not_found' });
});

let pollTimer;
let summaryTimer;

// DISABLE_POLLER=1 (21 Nov 2026): the 1s shadow poll collided with Hermes'
// long-poll — Telegram terminates the waiting getUpdates with 409, and
// Hermes escalated to a fatal parked Telegram adapter after 5 conflicts.
// With the poller disabled the server serves /digest from the stored
// updates only and makes NO getUpdates calls at all.
const POLL_ENABLED = process.env.DISABLE_POLLER !== '1';

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(pollTimer);
  clearInterval(feedTimer);
  clearInterval(summaryTimer);
  server.close();

  try {
    pruneStore();
    persistStore();
    saveFeedCursor();
  } catch {
    console.warn('Warning: could not persist updates.json on shutdown.');
  }

  process.stdout.write('Shutting down\n', () => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.on('error', () => {
  console.error(`Could not listen on http://${HOST}:${PORT}.`);
  process.exitCode = 1;
});

server.listen(PORT, HOST, () => {
  console.log(`Backend listening on http://${HOST}:${PORT}`);
  if (!POLL_ENABLED) console.log('Poller DISABLED (DISABLE_POLLER=1) — serving stored updates only, no getUpdates calls.');
  void checkBot();

  if (POLL_ENABLED) pollTimer = setInterval(poll, 1000);
  // Hermes-store feed reader: 5 s snapshot-poll over SSH, zero Telegram calls.
  void pollHermes();
  feedTimer = setInterval(pollHermes, FEED_POLL_MS);
  let lastSummary = summary();
  summaryTimer = setInterval(() => {
    const line = summary();
    if (line !== lastSummary) {
      console.log(line);
      lastSummary = line;
    }
  }, SUMMARY_MS);
});
