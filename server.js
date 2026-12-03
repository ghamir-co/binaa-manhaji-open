// Binaa Manhaji LMS — tiny static + sync server. No dependencies (Node 18+).
//   node server.js            -> http://localhost:3000
// Env:
//   PORT       port to listen on (default 3000)
//   PASSCODE   if set, the whole site (content + progress) requires this passcode
//   DATA_DIR   where progress is stored when not on Replit (default ./.data)
//   SHARE_BUILD=1  hide owner-only things (review page, the group export's files)
//   LINKS=1    one private link per person instead of one shared progress: no accounts, no names, no passwords.
//              The link (…/#k=<key>) is the key; only its SHA-256 is stored. MAX_LINKS caps how many
//              (default 2000 on disk, 100 on Replit's key-value store: 50 MiB / 5,000 keys).
//              TRUST_PROXY=1 when behind a reverse proxy (per-client rate limits then use x-forwarded-for).
//              `node server.js new-link [state.json]` creates one from the command line (e.g. to move .data/state.json).
// On Replit, progress is stored in Replit's key-value store automatically (REPLIT_DB_URL, or /tmp/replitdb in a
// deployment), with daily backups kept in the same store (14 days on disk, 7 on Replit).
// Owner review of group enrichment: http://localhost:3000/review (loopback only; writes tools/enrich/overrides.json).
//   ADMIN_KEY  enables the developer inbox for students' feedback (GET /api/feedback with header x-admin-key, or
//              `node server.js feedback` in a shell). Unset = feedback is still collected, but only readable from a shell.
// Calendar: /cal/<token>.ics (token shown in the app's settings; works without the passcode cookie, so calendars can fetch it).

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { promisify } = require('util');
const gzip = promisify(zlib.gzip), gunzip = promisify(zlib.gunzip);

const ROOT = __dirname;
const PORT = Number(process.env.PORT) || 3000;
const PASSCODE = process.env.PASSCODE || '';
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, '.data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
// Replit key-value store: deployments get its URL in /tmp/replitdb (refreshed by Replit), the workspace in REPLIT_DB_URL
let dbUrlCache = { v: '', t: 0 };
function dbUrl() {
  const now = Date.now();
  if (now - dbUrlCache.t > 60e3) {
    let v = ''; try { v = fs.readFileSync('/tmp/replitdb', 'utf8').trim(); } catch {}
    dbUrlCache = { v: v || process.env.REPLIT_DB_URL || '', t: now };
  }
  return dbUrlCache.v;
}
// PostgreSQL (DATABASE_URL, e.g. Replit's database) when set: no 1,000-link ceiling. It holds the same keys and values
// as the key-value store (table binaa_kv), so everything below works unchanged; the first start copies the
// Replit key-value store into it (storageInit). pglite.js = a tiny dependency-free client.
const PG_URL = process.env.DATABASE_URL || '';
const pg = PG_URL ? require('./pglite.js')(PG_URL) : null;
const pgReady = pg ? pg.query('create table if not exists binaa_kv (k text primary key, v text not null, u timestamptz not null default now())') : null;
const DB_URL = PG_URL ? 'postgres' : dbUrl();  // truthy = use a key-value store (Postgres or Replit's)
const DB_KEY = 'binaa-lms-state';
const COOKIE = 'bm_auth';
const SHARE_BUILD = process.env.SHARE_BUILD === '1';
const REVIEW_DATA = path.join(ROOT, 'work', 'review_data.json');
const OVERRIDES = path.join(ROOT, 'tools', 'enrich', 'overrides.json');
const LINKS = process.env.LINKS === '1';
// the site's own address (e.g. manhaj.akhi.men): canonical URLs for search engines, and where the app moves visitors
// from other addresses (lms.js moveHost). REDIRECT_HOSTS (comma-separated) get a plain 301 to it (pages only).
const CANONICAL_HOST = (process.env.CANONICAL_HOST || '').trim().toLowerCase();
const REDIRECT_HOSTS = new Set((process.env.REDIRECT_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean));
const SHARE_BUILD_NO_PUSH = process.env.NO_PUSH === '1';  // turn the daily notifications sender off
const MAX_LINKS = Number(process.env.MAX_LINKS) || (pg ? 100000 : DB_URL ? 1000 : 5000);  // Replit store: 5,000 keys = links + 3 days of backups + feedback
const isLoopback = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) && !req.headers['x-forwarded-for'];
async function readOverrides() {
  try { const o = JSON.parse(await fs.promises.readFile(OVERRIDES, 'utf8')); o.items ||= {}; return o; } catch { return { version: 1, items: {} }; }
}
const TOKEN = PASSCODE ? crypto.createHash('sha256').update('bm:' + PASSCODE).digest('hex') : '';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon', '.pdf': 'application/pdf',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.wav': 'audio/wav',
  '.mp4': 'video/mp4', '.mov': 'video/mp4', '.webm': 'video/webm', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
};

// ---------- storage ----------
// key-value store calls; every failure throws, so a lost write surfaces as a 500 instead of silently dropping progress
async function replitRaw(k) {
  const r = await fetch(`${dbUrl()}/${encodeURIComponent(k)}`);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error('db get ' + r.status);
  return (await r.text()) || null;
}
async function replitList(prefix) {
  const r = await fetch(`${dbUrl()}?encode=true&prefix=${encodeURIComponent(prefix)}`);
  if (!r.ok) throw new Error('db list ' + r.status);
  return (await r.text()).split('\n').filter(Boolean).map((k) => decodeURIComponent(k));
}
async function dbGet(k) {
  let t;
  if (pg) { await pgReady; const rows = await pg.query('select v from binaa_kv where k = $1', [k]); t = rows.length ? rows[0].v : null; }
  else t = await replitRaw(k);
  if (!t) return null;
  return JSON.parse(t.startsWith('z1:') ? (await gunzip(Buffer.from(t.slice(3), 'base64'))).toString('utf8') : t);
}
async function dbSet(k, v) {
  let t = typeof v === 'string' ? v : JSON.stringify(v);
  if (pg) { await pgReady; await pg.query('insert into binaa_kv (k, v) values ($1, $2) on conflict (k) do update set v = excluded.v, u = now()', [k, t]); return; }
  if (t.length > 1024) t = 'z1:' + (await gzip(t)).toString('base64');  // ~5-10x smaller: more people fit in the store's 50 MiB
  const r = await fetch(dbUrl(), { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: `${encodeURIComponent(k)}=${encodeURIComponent(t)}` });
  if (!r.ok) throw new Error('db set ' + r.status);
}
async function dbDel(k) {
  if (pg) { await pgReady; await pg.query('delete from binaa_kv where k = $1', [k]); return; }
  const r = await fetch(`${dbUrl()}/${encodeURIComponent(k)}`, { method: 'DELETE' });
  if (!r.ok && r.status !== 404) throw new Error('db delete ' + r.status);
}
async function dbList(prefix) {
  if (pg) { await pgReady; return (await pg.query('select k from binaa_kv where starts_with(k, $1) order by k', [prefix])).map((r) => r.k); }
  return replitList(prefix);
}
// first start on Postgres: copy everything from Replit's key-value store (values as stored, gzip included), once.
// Any failure stops the server (better than serving empty progress); the copy is idempotent, so a restart retries.
async function storageInit() {
  if (!pg) return '';
  await pgReady;
  // one copy per environment: the workspace and the published site have different key-value stores but may share the
  // database; the published site's copy overwrites anything the workspace copied first (it is the real data)
  const env = process.env.REPLIT_DEPLOYMENT || fs.existsSync('/tmp/replitdb') ? 'deploy' : 'dev';
  const marker = 'binaa-meta-migrated-' + env;
  if (await dbGet(marker)) return 'postgres';
  let n = 0;
  if (dbUrl()) {
    const keys = await replitList('');
    for (let i = 0; i < keys.length; i += 20) {
      await Promise.all(keys.slice(i, i + 20).map(async (k) => { const t = await replitRaw(k); if (t != null) { await pg.query('insert into binaa_kv (k, v) values ($1, $2) on conflict (k) do update set v = excluded.v', [k, t]); n++; } }));
    }
  }
  await dbSet(marker, { at: new Date().toISOString(), copied: n });
  return `postgres (copied ${n} keys from Replit's key-value store, ${env})`;
}
const today = () => new Date().toISOString().slice(0, 10);
const DB_BAK = 'binaa-bak-';  // binaa-bak-<YYYY-MM-DD>-<id | state>: one snapshot per person per day

async function readState() {
  if (DB_URL) return dbGet(DB_KEY);
  try { return JSON.parse(await fs.promises.readFile(STATE_FILE, 'utf8')); } catch { return null; }
}
async function writeState(state) {
  const body = JSON.stringify(state);
  if (DB_URL) {
    await dbSet(DB_KEY, body);
    dbSet(`${DB_BAK}${today()}-state`, body).catch(() => {});
    return;
  }
  await fs.promises.mkdir(DATA_DIR, { recursive: true });
  const tmp = STATE_FILE + '.tmp';
  await fs.promises.writeFile(tmp, body);
  await fs.promises.rename(tmp, STATE_FILE);
  // keep a daily backup
  const bak = path.join(DATA_DIR, `backup-${new Date().toISOString().slice(0, 10)}.json`);
  fs.promises.writeFile(bak, body).catch(() => {});
}

// Per-entry last-write-wins merge. Mirrors mergeState() in app.js.
function mergeState(a, b) {
  a = a || { items: {}, settings: {} }; b = b || { items: {}, settings: {} };
  const items = { ...(a.items || {}) };
  for (const [id, it] of Object.entries(b.items || {})) {
    if (!items[id] || (it.u || 0) >= (items[id].u || 0)) items[id] = it;
  }
  const sa = a.settings || {}, sb = b.settings || {};
  const settings = { ...sa, ...((sb.u || 0) > (sa.u || 0) ? sb : {}) };
  return { v: 1, items, settings, u: Math.max(a.u || 0, b.u || 0) };
}

let queue = Promise.resolve();
const serial = (fn) => (queue = queue.then(fn, fn));
// one queue per record: writes for the same person stay ordered, different people no longer wait for each other
const queues = new Map();
function serialFor(k, fn) {
  const next = (queues.get(k) || Promise.resolve()).then(fn, fn);
  queues.set(k, next);
  next.catch(() => {}).finally(() => { if (queues.get(k) === next) queues.delete(k); });
  return next;
}

// ---------- private links (LINKS=1): one progress per link, no accounts ----------
// The key is 32 random bytes (base64url, 43 chars) that lives only in the person's link and browser. The server keeps
// sha256(key) as the record id, so a leaked data folder or log does not reveal anyone's link.
const KEY_RE = /^[A-Za-z0-9_-]{43}$/;
const LINK_DIR = path.join(DATA_DIR, 'links');
const LINK_BAK = path.join(DATA_DIR, 'links-backup');
const BACKUP_DAYS = pg ? 7 : DB_URL ? 3 : 14;
const backedUp = new Set();  // `${day}:${id}`: one backup write per person per day (not one per sync)
const newKey = () => crypto.randomBytes(32).toString('base64url');
const linkId = (key) => crypto.createHash('sha256').update('binaa-link:' + key).digest('hex');
const emptyServerState = () => ({ v: 1, items: {}, settings: {}, u: 0 });
const dbKey = (id) => 'binaa-link-' + id;
async function readLink(id) {
  if (DB_URL) return dbGet(dbKey(id));
  try { return JSON.parse(await fs.promises.readFile(path.join(LINK_DIR, id + '.json'), 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
async function writeLink(id, state) {
  const body = JSON.stringify(state);
  if (DB_URL) {
    await dbSet(dbKey(id), body);
    const b = `${today()}:${id}`;
    if (!backedUp.has(b)) { backedUp.add(b); dbSet(`${DB_BAK}${today()}-${id}`, body).catch(() => backedUp.delete(b)); }
    return;
  }
  await fs.promises.mkdir(LINK_DIR, { recursive: true });
  const f = path.join(LINK_DIR, id + '.json');
  await fs.promises.writeFile(f + '.tmp', body);
  await fs.promises.rename(f + '.tmp', f);
  const day = path.join(LINK_BAK, new Date().toISOString().slice(0, 10));  // one snapshot per person per day
  fs.promises.mkdir(day, { recursive: true }).then(() => fs.promises.writeFile(path.join(day, id + '.json'), body)).catch(() => {});
}
async function backupDays() { try { return (await fs.promises.readdir(LINK_BAK)).filter((d) => /^\d{4}-\d\d-\d\d$/.test(d)); } catch { return []; } }
async function deleteLink(id) {  // the record and all its backups
  if (DB_URL) {
    await dbDel(dbKey(id));
    for (const k of await dbList(DB_BAK)) if (k.endsWith('-' + id)) await dbDel(k);
    return;
  }
  await fs.promises.rm(path.join(LINK_DIR, id + '.json'), { force: true });
  for (const d of await backupDays()) await fs.promises.rm(path.join(LINK_BAK, d, id + '.json'), { force: true });
}
async function moveBackups(from, to) {
  if (DB_URL) {
    for (const k of await dbList(DB_BAK)) {
      if (!k.endsWith('-' + from)) continue;
      const v = await dbGet(k);
      if (v) await dbSet(k.slice(0, -from.length) + to, v);
      await dbDel(k);
    }
    return;
  }
  for (const d of await backupDays()) await fs.promises.rename(path.join(LINK_BAK, d, from + '.json'), path.join(LINK_BAK, d, to + '.json')).catch(() => {});
}
let linkCount = { n: 0, t: 0 };
async function countLinks(fresh = false) {  // listing every key is slow with many people: cached for a minute
  if (!fresh && Date.now() - linkCount.t < 60e3) return linkCount.n;
  let n;
  if (DB_URL) n = (await dbList('binaa-link-')).length;
  else { try { n = (await fs.promises.readdir(LINK_DIR)).filter((x) => x.endsWith('.json')).length; } catch { n = 0; } }
  linkCount = { n, t: Date.now() };
  return n;
}
// who is studying now: hashed link ids seen in the last minutes, in memory only (never stored, never sent anywhere)
const seen = new Map(); let seenDay = { day: '', ids: new Set() };
function touch(id) {
  const now = Date.now(); seen.set(id, now);
  const d = today(); if (seenDay.day !== d) seenDay = { day: d, ids: new Set() };
  seenDay.ids.add(id);
}
function activeNow(win = 5 * 60e3) {
  const now = Date.now(); let n = 0;
  for (const [id, t] of seen) { if (now - t < win) n++; else if (now - t > 3600e3) seen.delete(id); }
  return n;
}
const knownIds = new Set();  // ids already checked against the store (presence pings don't hit the store each time)
async function pruneBackups() {
  const cut = new Date(Date.now() - BACKUP_DAYS * 864e5).toISOString().slice(0, 10);
  if (DB_URL) {
    for (const k of await dbList(DB_BAK)) if (k.slice(DB_BAK.length, DB_BAK.length + 10) < cut) await dbDel(k);
    return;
  }
  for (const d of await backupDays()) if (d < cut) await fs.promises.rm(path.join(LINK_BAK, d), { recursive: true, force: true });
}
// sliding-window rate limits, in memory (per client IP and one global bucket)
const buckets = new Map();
function overLimit(name, max, windowMs, record = true) {
  const now = Date.now(); const a = (buckets.get(name) || []).filter((t) => now - t < windowMs);
  const over = a.length >= max;
  if (record && !over) a.push(now);
  buckets.set(name, a);
  return over;
}
function noteFailure(name, windowMs) { const now = Date.now(); buckets.set(name, [...(buckets.get(name) || []).filter((t) => now - t < windowMs), now]); }
setInterval(() => { const now = Date.now(); for (const [k, a] of buckets) if (!a.some((t) => now - t < 3600e3)) buckets.delete(k); }, 600e3).unref();
// x-forwarded-for is only trusted behind a proxy (Replit, or TRUST_PROXY=1); otherwise anyone could forge it
const TRUST_PROXY = process.env.TRUST_PROXY === '1' || !!process.env.REPL_ID || !!DB_URL;
const clientIp = (req) => (TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '?';
function validState(s) {
  return s && typeof s === 'object' && !Array.isArray(s) && (s.items === undefined || (typeof s.items === 'object' && !Array.isArray(s.items)))
    && Object.keys(s.items || {}).length <= 5000;
}

async function handleLinks(req, res, p) {
  const ip = clientIp(req);
  if (p === '/api/link' && req.method === 'POST') {
    // a whole class may join from one school/mosque network at once: generous per network, capped overall
    if (overLimit('create:' + ip, 30, 3600e3) || overLimit('create:*', 1500, 3600e3)) return json(res, 429, { error: 'rate' });
    if ((await countLinks()) >= MAX_LINKS) return json(res, 503, { error: 'full' });
    const key = newKey(), nid = linkId(key);
    await serialFor(nid, () => writeLink(nid, emptyServerState()));
    linkCount.n++; knownIds.add(nid); touch(nid);
    return json(res, 201, { key });
  }
  // everything else is done with a link
  const key = String(req.headers['x-binaa-key'] || '');
  if (!KEY_RE.test(key)) return json(res, 403, { error: 'no-link' });
  if (overLimit('miss:' + ip, 20, 600e3, false)) return json(res, 429, { error: 'rate' });
  const id = linkId(key);
  if (p === '/api/presence') {  // "I'm studying": counts toward the live number only
    if (!knownIds.has(id)) { if (!(await readLink(id))) { noteFailure('miss:' + ip, 600e3); return json(res, 403, { error: 'unknown-link' }); } knownIds.add(id); }
    touch(id); return json(res, 200, { ok: true });
  }
  if (!(await readLink(id))) { knownIds.delete(id); noteFailure('miss:' + ip, 600e3); return json(res, 403, { error: 'unknown-link' }); }
  knownIds.add(id); touch(id);
  const gone = () => json(res, 403, { error: 'unknown-link' });

  if (p === '/api/state') {
    if (req.method === 'GET') return json(res, 200, (await readLink(id)) || emptyServerState());
    if (req.method === 'PUT' || req.method === 'POST') {
      let incoming;
      try { incoming = JSON.parse(await readBody(req, 2 * 1024 * 1024)); } catch { return json(res, 400, { error: 'bad body' }); }
      if (!validState(incoming)) return json(res, 400, { error: 'bad state' });
      if (overLimit('put:' + id, 120, 600e3)) return json(res, 429, { error: 'rate' });  // normal use: a few per minute
      const merged = await serialFor(id, async () => {
        const cur = await readLink(id);
        if (!cur) return null;  // deleted or replaced meanwhile: never recreate it
        const m = mergeState(cur, incoming);
        await writeLink(id, m);
        return m;
      });
      return merged ? json(res, 200, merged) : gone();
    }
    return json(res, 405, { error: 'method not allowed' });
  }
  if (p === '/api/reminders' || p === '/api/reminders/test') return handleReminders(req, res, p, id);
  if (p === '/api/link/rotate' && req.method === 'POST') {  // new link, same progress; the old link stops working
    if (overLimit('rotate:' + ip, 10, 3600e3)) return json(res, 429, { error: 'rate' });
    const nk = newKey(), nid = linkId(nk);
    const ok = await serialFor(id, async () => {
      const cur = await readLink(id); if (!cur) return false;
      await writeLink(nid, cur); await moveBackups(id, nid); await deleteLink(id);
      const rem = await readRem(id).catch(() => null); if (rem) { rem.n = crypto.randomBytes(6).toString('hex'); await writeRem(nid, rem); await deleteRem(id); if (rem.on.push && rem.push.length) remIndex.set(nid, { tz: rem.tz, time: rem.time, sent: rem.sent }); }
      return true;
    });
    if (ok) { knownIds.delete(id); seen.delete(id); knownIds.add(nid); touch(nid); }
    return ok ? json(res, 200, { key: nk }) : gone();
  }
  if (p === '/api/link' && req.method === 'DELETE') {  // delete my data from the server (backups included)
    await serialFor(id, () => deleteLink(id)); await deleteRem(id).catch(() => {});
    knownIds.delete(id); seen.delete(id); seenDay.ids.delete(id); linkCount.n = Math.max(0, linkCount.n - 1);
    return json(res, 200, { ok: true });
  }
  return json(res, 405, { error: 'method not allowed' });
}

// ---------- helpers ----------
function send(res, code, body, headers = {}) {
  res.writeHead(code, { 'cache-control': 'no-store', ...headers });
  res.end(body);
}
function json(res, code, obj) { send(res, code, JSON.stringify(obj), { 'content-type': MIME['.json'] }); }
function readBody(req, limit = 20 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
function authed(req) {
  if (!PASSCODE) return true;
  const c = req.headers.cookie || '';
  return c.split(';').some((p) => p.trim() === `${COOKIE}=${TOKEN}`);
}
const LOGO_URI = (() => { try { return 'data:image/png;base64,' + fs.readFileSync(path.join(ROOT, 'logo.png')).toString('base64'); } catch { return ''; } })();  // the login page can't fetch files
const LOGIN_PAGE = (err) => `<!doctype html><html lang="ar" dir="rtl" data-theme="auto"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>البناء المنهجي</title><meta name="theme-color" content="#fffdf8">
<script>try{var t=(JSON.parse(localStorage.getItem('binaa-lms-ui'))||{}).theme;if(t)document.documentElement.dataset.theme=t}catch(e){}</script>
<style>
:root,[data-theme=paper]{--bg:#f6f3ec;--card:#fffdf8;--ink:#1f2a29;--line:#e2dccd;--teal:#2f7f7a;--on:#fff;--warn:#b3261e;color-scheme:light}
[data-theme=night]{--bg:#111615;--card:#182020;--ink:#e9e5dc;--line:#2d3734;--teal:#5fb3ac;--on:#0b1514;--warn:#f2867c;color-scheme:dark}
@media (prefers-color-scheme:dark){[data-theme=auto]{--bg:#111615;--card:#182020;--ink:#e9e5dc;--line:#2d3734;--teal:#5fb3ac;--on:#0b1514;--warn:#f2867c;color-scheme:dark}}
[data-theme=sepia]{--bg:#f1e7d0;--card:#f8f0dc;--ink:#3a2e20;--line:#dccdab;--teal:#2d6b66;--on:#fbf6ea;--warn:#9e2f1e}
[data-theme=amber]{--bg:#17120c;--card:#201911;--ink:#e9d8b8;--line:#3a2f20;--teal:#d39a4f;--on:#17120c;--warn:#ec8a68;color-scheme:dark}
[data-theme=contrast]{--bg:#fff;--card:#fff;--ink:#000;--line:#4d4d4d;--teal:#00504b;--on:#fff;--warn:#9a0000}
body{font-family:system-ui,"IBM Plex Sans Arabic",sans-serif;background:var(--bg);color:var(--ink);display:grid;place-items:center;min-height:100vh;margin:0;padding:16px;box-sizing:border-box}
form{background:var(--card);border:1px solid var(--line);padding:32px;border-radius:16px;box-shadow:0 4px 24px #0001;display:grid;gap:12px;width:min(340px,100%);box-sizing:border-box}
h1{margin:0;font-size:22px;color:var(--teal)}input,button{font:inherit;padding:10px 12px;border-radius:10px;border:1px solid var(--line);background:var(--bg);color:var(--ink);min-height:44px}
button{background:var(--teal);color:var(--on);border:0;cursor:pointer}.e{color:var(--warn);font-size:14px}
.logo{aspect-ratio:720/307;width:80%;margin:0 auto 4px;background:var(--teal);-webkit-mask:url(${LOGO_URI}) center/contain no-repeat;mask:url(${LOGO_URI}) center/contain no-repeat}
.note{font-size:12.5px;opacity:.75;line-height:1.7;margin:4px 0 0}</style>
<form method="post" action="/login">${LOGO_URI ? '<div class="logo" role="img" aria-label="برنامج البناء المنهجي"></div><h1 style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)">البناء المنهجي</h1>' : '<h1>البناء المنهجي</h1>'}<label for="pc">رمز الدخول</label>
<input id="pc" type="password" name="passcode" autofocus required>${err ? '<div class="e">رمز غير صحيح</div>' : ''}
<button>دخول</button><p class="note">منصة طلابية غير رسمية لمتابعة البرنامج، لا تتبع إدارته ولا فريقه الرسمي ولا الشيخ المشرف. المحتوى الرسمي يُعرض كما نُشر دون تعديل.</p></form></html>`;

// Telegram exports keep some file names in decomposed Unicode (NFD) while links use NFC: match either form.
const dirCache = new Map();  // dir -> {t, map: NFC name -> real name}
async function resolveUnicode(filePath) {
  const dir = path.dirname(filePath), want = path.basename(filePath).normalize('NFC');
  let c = dirCache.get(dir);
  if (!c || Date.now() - c.t > 300e3) {
    let names = []; try { names = await fs.promises.readdir(dir); } catch {}
    c = { t: Date.now(), map: new Map(names.map((n) => [n.normalize('NFC'), n])) };
    if (dirCache.size > 200) dirCache.clear();
    dirCache.set(dir, c);
  }
  const hit = c.map.get(want);
  return hit ? path.join(dir, hit) : null;
}
// small text files (app code, data, transcripts) are sent gzipped and revalidated with ETag (304 instead of the body)
const GZ_TYPES = /\.(html|js|css|json|svg|webmanifest|ics)$/;
const gzCache = new Map(), gzPending = new Map(); let gzBytes = 0;
async function gzipped(filePath, st) {
  const k = filePath, c = gzCache.get(k);
  if (c && c.m === st.mtimeMs && c.s === st.size) return c.b;
  const fk = `${k}|${st.mtimeMs}|${st.size}`;
  if (gzPending.has(fk)) return gzPending.get(fk);
  const job = (async () => (gzip(await fs.promises.readFile(filePath), { level: 6 })))();
  gzPending.set(fk, job);
  let b; try { b = await job; } finally { gzPending.delete(fk); }
  if (c) gzBytes -= c.b.length;
  if (gzBytes + b.length > 64 * 1024 * 1024) { gzCache.clear(); gzBytes = 0; }
  gzCache.set(k, { m: st.mtimeMs, s: st.size, b }); gzBytes += b.length;
  return b;
}
function serveFile(req, res, filePath, retried = false) {
  fs.stat(filePath, async (err, st) => {
    try {
    if ((err || !st.isFile()) && !retried) { const alt = await resolveUnicode(filePath); if (alt && alt !== filePath) return serveFile(req, res, alt, true); }
    if (err || !st.isFile()) return send(res, 404, 'Not found');
    const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    const isApp = /\.(html|js|css|webmanifest)$/.test(filePath) || path.basename(filePath) === 'sw.js'
      || /[\\/]media[\\/]books[\\/][^\\/]+[\\/]book\.json$/.test(filePath);  // book text changes with fixes and new pages: always revalidate (ETag)
    const etag = `W/"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
    const base = { 'content-type': type, 'accept-ranges': 'bytes', etag,
      'cache-control': isApp ? 'no-cache' : /\/transcripts\//.test(filePath) ? 'public, max-age=86400' : 'public, max-age=604800' };
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, base); return res.end(); }
    const range = req.headers.range;
    if (!range && GZ_TYPES.test(filePath) && st.size > 1024 && st.size < 8 * 1024 * 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
      const b = await gzipped(filePath, st);
      res.writeHead(200, { ...base, 'content-encoding': 'gzip', vary: 'accept-encoding', 'content-length': b.length });
      return res.end(req.method === 'HEAD' ? undefined : b);
    }
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      let start = m && m[1] ? parseInt(m[1], 10) : 0;
      let end = m && m[2] ? parseInt(m[2], 10) : st.size - 1;
      if (m && !m[1] && m[2]) { start = Math.max(0, st.size - parseInt(m[2], 10)); end = st.size - 1; }
      if (start >= st.size || end >= st.size || start > end) {
        res.writeHead(416, { 'content-range': `bytes */${st.size}` }); return res.end();
      }
      res.writeHead(206, { ...base, 'content-range': `bytes ${start}-${end}/${st.size}`, 'content-length': end - start + 1 });
      return fs.createReadStream(filePath, { start, end }).on('error', () => res.destroy()).pipe(res);
    }
    res.writeHead(200, { ...base, 'content-length': st.size });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(filePath).on('error', () => res.destroy()).pipe(res);
    } catch (e) { console.error(e); if (!res.headersSent) send(res, 500, 'Server error'); else res.destroy(); }
  });
}

// ---------- PDF text search ----------
// Same normalization as normAr() in lms.js / norm_ar() in tools/enrich/common.py, done per character so a hit in the
// normalized text maps back to the original text for the snippet.
const PDF_INDEX = path.join(ROOT, 'work', 'pdf_index.json');
const AR_DROP = /[ؐ-ًؚ-ٰٟۖ-ۭـ]/;
const AR_MAP = { 'أ': 'ا', 'إ': 'ا', 'آ': 'ا', 'ٱ': 'ا', 'ى': 'ي', 'ة': 'ه', 'ؤ': 'و', 'ئ': 'ي', '_': ' ', '-': ' ' };
function normMap(s, withIdx) {
  let out = ''; const idx = withIdx ? [] : null; let sp = true;
  for (let i = 0; i < s.length; i++) {
    let c = s[i];
    if (AR_DROP.test(c)) continue;
    c = AR_MAP[c] || c;
    if (c === ' ' || c === '\n' || c === '\t' || c === '\r' || c === '\f' || c === ' ') { if (sp) continue; c = ' '; sp = true; } else sp = false;
    out += c.toLowerCase(); if (idx) idx.push(i);
  }
  return withIdx ? [out, idx] : out;
}
let pdfIdx = null, pdfIdxMtime = 0, pdfIdxLoading = null;
async function loadPdfIndex() {
  let st; try { st = await fs.promises.stat(PDF_INDEX); } catch { return null; }
  if (pdfIdx && st.mtimeMs === pdfIdxMtime) return pdfIdx;
  pdfIdxLoading ||= (async () => {
    const raw = JSON.parse(await fs.promises.readFile(PDF_INDEX, 'utf8'));
    const norm = raw.text.map((pages) => pages.map((t) => normMap(t, false)));
    const names = raw.docs.map((d) => normMap(d.name, false));
    pdfIdx = { ...raw, norm, names }; pdfIdxMtime = st.mtimeMs; pdfIdxLoading = null;
    return pdfIdx;
  })();
  return pdfIdxLoading;
}
function snippet(text, terms, width = 110) {
  const [n, map] = normMap(text, true);
  let at = -1; for (const t of terms) { const k = n.indexOf(t); if (k >= 0 && (at < 0 || k < at)) at = k; }
  if (at < 0) return null;
  let a = Math.max(0, map[at] - width), b = Math.min(text.length, map[at] + width);
  while (a > 0 && !/\s/.test(text[a - 1])) a--;
  while (b < text.length && !/\s/.test(text[b])) b++;
  const win = text.slice(a, b);
  const [wn, wm] = normMap(win, true);
  const marks = [];
  for (const t of terms) for (let k = wn.indexOf(t); k >= 0; k = wn.indexOf(t, k + t.length)) marks.push([wm[k], wm[k + t.length - 1] + 1]);
  marks.sort((x, y) => x[0] - y[0]);
  const segs = []; let pos = 0;
  for (const [s, e] of marks) { if (s < pos) continue; if (s > pos) segs.push([win.slice(pos, s), 0]); segs.push([win.slice(s, e), 1]); pos = e; }
  if (pos < win.length) segs.push([win.slice(pos), 0]);
  return segs.map(([t, h]) => [t.replace(/[.·…_-]{4,}/g, ' … ').replace(/\s+/g, ' '), h]).filter(([t]) => t);
}
function pdfSearch(idx, q, kind, docId) {
  const nq = normMap(String(q).normalize('NFKC').slice(0, 120), false).trim();
  const terms = [...new Set(nq.split(' ').filter((t) => t.length >= 2))].slice(0, 8);
  if (!terms.length) return { ready: true, q: nq, total: 0, docs: [] };
  const out = [];
  idx.docs.forEach((d, i) => {
    if (docId && d.id !== docId) return;
    if (kind && d.kind !== kind) return;
    const pages = [];
    idx.norm[i].forEach((t, pg) => { if (terms.every((x) => t.includes(x))) pages.push([pg, t.includes(nq) ? 3 : 1]); });
    const inName = terms.every((x) => idx.names[i].includes(x));
    if (!pages.length && !inName) return;
    const score = pages.reduce((s, [, w]) => s + w, 0) + (inName ? 25 : 0) + (d.items.length ? 2 : 0);
    out.push({ i, d, pages, score });
  });
  out.sort((a, b) => b.score - a.score);
  const per = docId ? 60 : 3;
  const docs = out.slice(0, docId ? 1 : 30).map(({ i, d, pages }) => {
    const best = docId ? pages : [...pages].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    const snips = [];
    for (const [pg] of best) { if (snips.length >= per) break; const s = snippet(idx.text[i][pg], nq.length > 2 && idx.norm[i][pg].includes(nq) ? [nq] : terms); if (s) snips.push({ page: pg + 1, segs: s }); }
    return { id: d.id, name: d.name, kind: d.kind, pages: d.pages, ocr: d.ocr, url: '/' + d.path.split('/').map(encodeURIComponent).join('/'),
      items: d.items.slice(0, 5), courses: d.courses, hits: pages.length, snippets: snips };
  });
  const kinds = {}; out.forEach(({ d }) => { kinds[d.kind] = (kinds[d.kind] || 0) + 1; });
  return { ready: true, q: nq, total: out.length, kinds, docs };
}

const safeEq = (a, b) => { const x = crypto.createHash('sha256').update(String(a)).digest(), y = crypto.createHash('sha256').update(String(b)).digest(); return crypto.timingSafeEqual(x, y); };

// ---------- feedback to the developer ----------
// Stored: the message, its kind, the page it was sent from, an optional contact the person typed, and the date.
// Not stored: IP address, link, browser or anything else that identifies who sent it.
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const FB_FILE = path.join(DATA_DIR, 'feedback.jsonl');
const FB_MAX = 1000, FB_KINDS = ['suggestion', 'bug', 'question', 'thanks', 'other'];
const clip = (v, n) => String(v ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, n);
async function listFeedback() {
  if (DB_URL) {
    const keys = (await dbList('binaa-fb-')).sort().reverse();
    const out = []; for (const k of keys) { const v = await dbGet(k); if (v) out.push({ ...v, id: k.slice(9) }); }
    return out;
  }
  try { return (await fs.promises.readFile(FB_FILE, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l)).reverse(); } catch { return []; }
}
async function addFeedback(e) {
  if (DB_URL) {
    if ((await dbList('binaa-fb-')).length >= FB_MAX) return false;
    await dbSet('binaa-fb-' + e.id, e); return true;
  }
  await fs.promises.mkdir(DATA_DIR, { recursive: true });
  let n = 0; try { n = (await fs.promises.readFile(FB_FILE, 'utf8')).split('\n').filter(Boolean).length; } catch {}
  if (n >= FB_MAX) return false;
  await fs.promises.appendFile(FB_FILE, JSON.stringify(e) + '\n'); return true;
}
async function deleteFeedback(id) {
  if (DB_URL) return dbDel('binaa-fb-' + id);
  const keep = (await listFeedback()).filter((x) => x.id !== id).reverse();
  await fs.promises.writeFile(FB_FILE + '.tmp', keep.map((x) => JSON.stringify(x) + '\n').join(''));
  await fs.promises.rename(FB_FILE + '.tmp', FB_FILE);
}
function adminOk(req, ip) {
  if (!ADMIN_KEY || overLimit('admin-fail:' + ip, 10, 900e3, false)) return false;
  const ok = safeEq(req.headers['x-admin-key'] || '', ADMIN_KEY);
  if (!ok) noteFailure('admin-fail:' + ip, 900e3);
  return ok;
}

// ---------- search inside lecture transcripts (transcripts/<videoId>.json) ----------
let trIdx = null;
function loadTranscripts() {
  trIdx ||= (async () => {
    const dir = path.join(ROOT, 'transcripts'); let names = [];
    try { names = (await fs.promises.readdir(dir)).filter((n) => /^[\w-]{6,20}\.json$/.test(n)); } catch {}
    const vids = [];
    for (const n of names) {
      let lines; try { lines = JSON.parse(await fs.promises.readFile(path.join(dir, n), 'utf8')); } catch { continue; }
      if (!Array.isArray(lines) || !lines.length) continue;
      // compact: one normalized string + one original string per video, positions in typed arrays (~10x less memory)
      const at = new Int32Array(lines.length), start = new Float32Array(lines.length), rawAt = new Int32Array(lines.length + 1);
      const np = [], rp = []; let nl = 0, rl = 0;
      lines.forEach((x, i) => {
        const r = String(x.text || ''), t = normMap(r, false) + ' ';
        at[i] = nl; start[i] = x.start; rawAt[i] = rl; np.push(t); rp.push(r + ' '); nl += t.length; rl += r.length + 1;
      });
      rawAt[lines.length] = rl;
      vids.push({ v: n.slice(0, -5), norm: np.join(''), raw: rp.join(''), at, start, rawAt });
      await new Promise((r) => setImmediate(r));  // let requests through while the index builds
    }
    return vids;
  })();
  return trIdx;
}
const trCache = new Map();
async function transcriptSearch(q) {
  const nq = normMap(String(q).normalize('NFKC').slice(0, 120), false).trim();
  const terms = [...new Set(nq.split(' ').filter((t) => t.length >= 2))].slice(0, 6);
  if (!terms.length) return { q: nq, total: 0, videos: [] };
  if (trCache.has(nq)) return trCache.get(nq);
  const vids = await loadTranscripts(); const out = [];
  const lead = [...terms].sort((a, b) => b.length - a.length)[0];
  for (const V of vids) {
    const hits = []; let n = 0;
    for (let k = V.norm.indexOf(lead); k >= 0; k = V.norm.indexOf(lead, k + lead.length)) {
      const win = V.norm.slice(Math.max(0, k - 160), k + 160);
      if (!terms.every((t) => win.includes(t))) continue;
      n++;
      let lo = 0, hi = V.at.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (V.at[mid] <= k) lo = mid; else hi = mid - 1; }
      if (hits.length && lo - hits[hits.length - 1].i < 4) continue;
      if (hits.length < 4) {
        const txt = V.raw.slice(V.rawAt[Math.max(0, lo - 1)], V.rawAt[Math.min(V.at.length, lo + 3)]);
        hits.push({ i: lo, t: Math.floor(V.start[lo]), segs: snippet(txt, terms, 90) || [[txt.slice(0, 180), 0]] });
      }
    }
    if (n) out.push({ v: V.v, n, hits: hits.map(({ t, segs }) => ({ t, segs })) });
  }
  out.sort((a, b) => b.n - a.n);
  const r = { q: nq, total: out.length, videos: out.slice(0, 40) };
  if (trCache.size > 300) trCache.clear();
  trCache.set(nq, r);
  return r;
}

// ---------- calendar feed (.ics) of the cohort schedule ----------
const CAL_TOKEN = crypto.createHash('sha256').update('binaa-cal:' + (PASSCODE || 'open')).digest('hex').slice(0, 32);
let calCache = { m: 0, body: '' };
function icsText(s) { return String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n'); }
function icsFold(line) {  // RFC 5545: lines of at most 75 octets
  const out = []; let cur = '', bytes = 0;
  for (const ch of line) { const b = Buffer.byteLength(ch); if (bytes + b > 74) { out.push(cur); cur = ' ' + ch; bytes = 1 + b; } else { cur += ch; bytes += b; } }
  out.push(cur); return out.join('\r\n');
}
async function calendar() {
  const f = path.join(ROOT, 'curriculum.js'); const st = await fs.promises.stat(f);
  if (calCache.m === st.mtimeMs) return calCache.body;
  const src = await fs.promises.readFile(f, 'utf8');
  const C = JSON.parse(src.slice(src.indexOf('{'), src.lastIndexOf('}') + 1));
  const course = Object.fromEntries((C.courses || []).map((c) => [c.id, c.title]));
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
  const ymd = (d) => d.replace(/-/g, '');
  const next = (d) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); };
  const ev = [];
  const byDay = {};
  for (const l of Object.values(C.lessons || {})) (byDay[l.date] ||= []).push(l);
  for (const [d, ls] of Object.entries(byDay)) {
    const lines = ls.map((l) => `${course[l.course] || ''}: ${l.portion || ''}`);
    ev.push(['day-' + d, `DTSTART;VALUE=DATE:${ymd(d)}`, `DTEND;VALUE=DATE:${ymd(next(d))}`, 'مقرر اليوم — ' + [...new Set(ls.map((l) => course[l.course] || ''))].join('، '), lines.join('\n'), `#/lesson/${ls[0].id}`]);
  }
  for (const m of C.majalis || []) {
    const t = /(?:الساعة|تمام الساعة)\s*(\d{1,2})[:.](\d{2})\s*(مساء|م\b)?/.exec(m.desc || '');
    let h = t ? Number(t[1]) : null; if (h != null && t[3] && h < 12) h += 12;
    if (h != null && h < 24) {  // Mecca time = UTC+3
      const s = new Date(Date.UTC(...m.date.split('-').map((x, i) => Number(x) - (i === 1 ? 1 : 0)), h - 3, Number(t[2])));
      const e = new Date(s.getTime() + 90 * 60e3); const z = (x) => x.toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
      ev.push([m.id, `DTSTART:${z(s)}`, `DTEND:${z(e)}`, m.title || m.series, (m.desc || '').slice(0, 300), `#/majlis/${m.id}`]);
    } else ev.push([m.id, `DTSTART;VALUE=DATE:${ymd(m.date)}`, `DTEND;VALUE=DATE:${ymd(next(m.date))}`, m.title || m.series, (m.desc || '').slice(0, 300), `#/majlis/${m.id}`]);
  }
  for (const x of C.exams || []) if (x.date) ev.push(['exam-' + x.date + '-' + (x.title || '').length, `DTSTART;VALUE=DATE:${ymd(x.date)}`, `DTEND;VALUE=DATE:${ymd(next(x.date))}`, '📝 ' + (x.title || 'اختبار'), '', '#/']);
  const out = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//binaa-manhaji//ar', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'X-WR-CALNAME:' + icsText(C.program?.title || 'البناء المنهجي'), 'X-WR-TIMEZONE:Asia/Riyadh'];
  for (const [uid, a, b, title, desc] of ev) out.push('BEGIN:VEVENT', `UID:${uid}@binaa-manhaji`, `DTSTAMP:${stamp}`, a, b, 'SUMMARY:' + icsText(title), ...(desc ? ['DESCRIPTION:' + icsText(desc)] : []), 'TRANSP:TRANSPARENT', 'END:VEVENT');
  out.push('END:VCALENDAR');
  calCache = { m: st.mtimeMs, body: out.map(icsFold).join('\r\n') + '\r\n' };
  return calCache.body;
}

// ---------- reminders: a personal calendar feed and a daily notification, per private link ----------
// The browser computes the student's own study days (from «مساري», or the cohort's calendar) and sends them here with
// the time they chose; nothing else about them. One record per link, apart from the progress state:
//   binaa-rem-<linkId> (Replit DB) or <DATA_DIR>/reminders/<linkId>.json
//   { v:1, n:nonce, time:'HH:MM', tz:'Area/City', on:{cal,push}, days:[{d:'YYYY-MM-DD', t:title, b:body, u:'#/…'}],
//     push:[{endpoint, keys:{p256dh, auth}}], sent:'YYYY-MM-DD', u:ms }
// Calendar: /cal/u/<linkId>.<hmac>.ics (no passcode, like the cohort feed: the HMAC is the permission; «رابط جديد»
// changes n and so the URL). Web Push: VAPID + aes128gcm (RFC 8291/8292) on node:crypto, no dependencies.
const REM_DIR = path.join(DATA_DIR, 'reminders');
const remKey = (id) => 'binaa-rem-' + id;
async function readRem(id) {
  if (DB_URL) return dbGet(remKey(id));
  try { return JSON.parse(await fs.promises.readFile(path.join(REM_DIR, id + '.json'), 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
async function writeRem(id, rec) {
  if (DB_URL) return dbSet(remKey(id), rec);
  await fs.promises.mkdir(REM_DIR, { recursive: true });
  const f = path.join(REM_DIR, id + '.json'); await fs.promises.writeFile(f + '.tmp', JSON.stringify(rec)); await fs.promises.rename(f + '.tmp', f);
}
async function deleteRem(id) {
  remIndex.delete(id);
  if (DB_URL) return dbDel(remKey(id));
  await fs.promises.unlink(path.join(REM_DIR, id + '.json')).catch(() => {});
}
async function listRemIds() {
  if (DB_URL) return (await dbList('binaa-rem-')).map((k) => k.slice('binaa-rem-'.length));
  try { return (await fs.promises.readdir(REM_DIR)).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)); } catch { return []; }
}
// secrets that must survive restarts: the feed HMAC key and the VAPID key pair (env vars win)
let secretsP = null;
function secrets() {
  return (secretsP ||= (async () => {
    let s = null;
    if (DB_URL) s = await dbGet('binaa-secrets');
    else try { s = JSON.parse(await fs.promises.readFile(path.join(DATA_DIR, 'secrets.json'), 'utf8')); } catch {}
    if (!s || !s.hmac || !s.vapid) {
      const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      s = { hmac: crypto.randomBytes(32).toString('hex'), vapid: privateKey.export({ format: 'jwk' }), ...(s || {}) };
      if (DB_URL) await dbSet('binaa-secrets', s);
      else { await fs.promises.mkdir(DATA_DIR, { recursive: true }); await fs.promises.writeFile(path.join(DATA_DIR, 'secrets.json'), JSON.stringify(s), { mode: 0o600 }); }
    }
    const jwk = process.env.VAPID_PRIVATE_JWK ? JSON.parse(process.env.VAPID_PRIVATE_JWK) : s.vapid;
    const priv = crypto.createPrivateKey({ key: jwk, format: 'jwk' });
    const pubRaw = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
    return { hmac: s.hmac, priv, pub: pubRaw.toString('base64url') };
  })().catch((e) => { secretsP = null; throw e; }));
}
const feedSig = (hmacKey, id, n) => crypto.createHmac('sha256', hmacKey).update(`cal:${id}:${n}`).digest('hex').slice(0, 24);
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const ISO = /^\d{4}-\d\d-\d\d$/;
function cleanRem(inc, cur) {  // keep only known fields, bounded
  const r = { v: 1, n: (cur && cur.n) || crypto.randomBytes(6).toString('hex'), push: (cur && cur.push) || [], sent: (cur && cur.sent) || '', u: Date.now() };
  r.time = HHMM.test(inc.time) ? inc.time : '20:00';
  try { new Intl.DateTimeFormat('en', { timeZone: String(inc.tz) }); r.tz = String(inc.tz).slice(0, 64); } catch { r.tz = 'Asia/Riyadh'; }
  r.on = { cal: !!(inc.on && inc.on.cal), push: !!(inc.on && inc.on.push) };
  r.days = (Array.isArray(inc.days) ? inc.days : []).filter((d) => d && ISO.test(d.d)).slice(0, 200)
    .map((d) => ({ d: d.d, t: clip(d.t, 120), b: clip(d.b, 400), u: /^#\/[\w/-]{0,80}$/.test(d.u || '') ? d.u : '#/' }));
  return r;
}
function zonedNow(tz, at = new Date()) {  // {date:'YYYY-MM-DD', hm:'HH:MM'} in the student's time zone
  const f = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at).map((x) => [x.type, x.value]));
  return { date: `${f.year}-${f.month}-${f.day}`, hm: `${f.hour}:${f.minute}` };
}
function personalIcs(rec, origin) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
  const [h, m] = rec.time.split(':').map(Number); const endH = Math.min(23, h + 1), endM = h + 1 > 23 ? 59 : m;
  const p2 = (x) => String(x).padStart(2, '0');
  const out = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//binaa-manhaji//my-plan//ar', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'X-WR-CALNAME:' + icsText('خطتي — البناء المنهجي'), 'X-WR-TIMEZONE:' + rec.tz, 'REFRESH-INTERVAL;VALUE=DURATION:PT6H', 'X-PUBLISHED-TTL:PT6H'];
  for (const d of rec.days) {
    const ymd = d.d.replace(/-/g, '');
    out.push('BEGIN:VEVENT', `UID:plan-${d.d}@binaa-manhaji`, `DTSTAMP:${stamp}`,
      `DTSTART;TZID=${rec.tz}:${ymd}T${p2(h)}${p2(m)}00`, `DTEND;TZID=${rec.tz}:${ymd}T${p2(endH)}${p2(endM)}00`,
      'SUMMARY:' + icsText(d.t), 'DESCRIPTION:' + icsText(d.b + (origin ? '\n' + origin + '/' + d.u : '')), ...(origin ? ['URL:' + origin + '/' + d.u] : []),
      'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:' + icsText(d.t), 'TRIGGER:PT0M', 'END:VALARM', 'END:VEVENT');
  }
  out.push('END:VCALENDAR');
  return out.map(icsFold).join('\r\n') + '\r\n';
}
async function webPush(sub, payload, S, ttl = 6 * 3600) {
  const ua = Buffer.from(sub.keys.p256dh, 'base64url'), auth = Buffer.from(sub.keys.auth, 'base64url');
  if (ua.length !== 65 || auth.length < 16) throw Object.assign(new Error('bad keys'), { gone: true });
  const ecdh = crypto.createECDH('prime256v1'); const asPub = ecdh.generateKeys(); const shared = ecdh.computeSecret(ua);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, auth, Buffer.concat([Buffer.from('WebPush: info\0'), ua, asPub]), 32));
  const salt = crypto.randomBytes(16);
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([c.update(Buffer.concat([Buffer.from(JSON.stringify(payload)), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const head = Buffer.alloc(21); salt.copy(head); head.writeUInt32BE(4096, 16); head[20] = 65;
  const u = new URL(sub.endpoint);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = b64({ typ: 'JWT', alg: 'ES256' }) + '.' + b64({ aud: u.origin, exp: Math.floor(Date.now() / 1e3) + 12 * 3600, sub: process.env.VAPID_SUBJECT || 'mailto:admin@example.org' });
  const jwt = unsigned + '.' + crypto.sign('sha256', Buffer.from(unsigned), { key: S.priv, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  const r = await fetch(sub.endpoint, { method: 'POST', body: Buffer.concat([head, asPub, body]), signal: AbortSignal.timeout(15e3),
    headers: { authorization: `vapid t=${jwt}, k=${S.pub}`, 'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream', ttl: String(ttl), urgency: 'normal' } });
  if (r.status === 404 || r.status === 410) throw Object.assign(new Error('gone ' + r.status), { gone: true });
  if (!r.ok) throw new Error('push ' + r.status + ' ' + (await r.text().catch(() => '')).slice(0, 120));
}
// in memory: which links want a daily notification (loaded at start, kept current by /api/reminders)
const remIndex = new Map();  // id -> {tz, time, sent}
async function loadRemIndex() {
  for (const id of await listRemIds()) { const r = await readRem(id).catch(() => null); if (r && r.on && r.on.push && r.push && r.push.length) remIndex.set(id, { tz: r.tz, time: r.time, sent: r.sent }); }
  return remIndex.size;
}
let pushBusy = false;
async function pushTick(now = new Date()) {  // every minute: anyone whose chosen time has come today and not yet notified
  if (pushBusy || !remIndex.size) return; pushBusy = true;
  try {
    const S = await secrets();
    for (const [id, x] of remIndex) {
      const z = zonedNow(x.tz, now);
      if (x.sent === z.date || z.hm < x.time) continue;
      const [h, m] = x.time.split(':').map(Number); const [nh, nm] = z.hm.split(':').map(Number);
      if (nh * 60 + nm - (h * 60 + m) > 180) { x.sent = z.date; continue; }  // missed by > 3 h (server was down): skip, don't wake anyone late
      await serialFor('rem:' + id, async () => {
        const rec = await readRem(id); if (!rec || !rec.on.push || !rec.push.length) { remIndex.delete(id); return; }
        x.sent = rec.sent = z.date;
        const day = rec.days.find((d) => d.d === z.date);
        const last = rec.days.length ? rec.days[rec.days.length - 1].d : '';
        let msg;
        if (day) msg = { title: day.t, body: day.b, url: day.u, tag: 'binaa-day' };
        else if (last && last < z.date) msg = { title: 'البناء المنهجي', body: 'افتح الموقع ليُحدَّث تذكيرك بخطتك القادمة.', url: '#/', tag: 'binaa-day' };
        else msg = null;  // a rest day in the plan: no notification
        if (msg) {
          const keep = [];
          for (const sub of rec.push) { try { await webPush(sub, msg, S); keep.push(sub); } catch (e) { if (!e.gone) { keep.push(sub); console.error('push:', e.message); } } }
          rec.push = keep; if (!keep.length) { rec.on.push = false; remIndex.delete(id); }
        }
        await writeRem(id, rec);
      });
    }
  } catch (e) { console.error('push tick:', e.message); } finally { pushBusy = false; }
}
async function handleReminders(req, res, p, id) {
  if (p === '/api/reminders' && req.method === 'GET') {
    const rec = await readRem(id); const S = await secrets();
    return json(res, 200, { rec: rec ? { time: rec.time, tz: rec.tz, on: rec.on, push: rec.push.length, days: rec.days.length } : null,
      feed: rec && rec.on.cal ? `/cal/u/${id}.${feedSig(S.hmac, id, rec.n)}.ics` : null, vapid: S.pub });
  }
  if (p === '/api/reminders' && req.method === 'PUT') {
    if (overLimit('rem:' + id, 60, 3600e3)) return json(res, 429, { error: 'rate' });
    let inc; try { inc = JSON.parse(await readBody(req, 128 * 1024)); } catch { return json(res, 400, { error: 'bad body' }); }
    const S = await secrets();
    const rec = await serialFor('rem:' + id, async () => {
      const cur = await readRem(id); const r = cleanRem(inc || {}, cur);
      if (inc.newFeed) r.n = crypto.randomBytes(6).toString('hex');
      const sub = inc.subscription;
      if (sub && typeof sub.endpoint === 'string' && (/^https:\/\//.test(sub.endpoint) || (process.env.PUSH_TEST === '1' && /^http:\/\/127\.0\.0\.1:\d+\//.test(sub.endpoint))) && sub.keys && sub.keys.p256dh && sub.keys.auth)
        r.push = [...r.push.filter((x) => x.endpoint !== sub.endpoint), { endpoint: sub.endpoint.slice(0, 1000), keys: { p256dh: String(sub.keys.p256dh).slice(0, 200), auth: String(sub.keys.auth).slice(0, 100) } }].slice(-5);
      if (inc.unsubscribe) r.push = r.push.filter((x) => x.endpoint !== inc.unsubscribe);
      if (!r.push.length) r.on.push = false;
      // changing the time today must not re-send today's notification, nor lose it if the new time is still ahead
      if (cur && cur.time !== r.time && cur.sent === zonedNow(r.tz).date && zonedNow(r.tz).hm < r.time) r.sent = '';
      if (!r.on.cal && !r.on.push) { await deleteRem(id); return null; }
      await writeRem(id, r); return r;
    });
    if (rec && rec.on.push) remIndex.set(id, { tz: rec.tz, time: rec.time, sent: rec.sent }); else remIndex.delete(id);
    return json(res, 200, { ok: true, feed: rec && rec.on.cal ? `/cal/u/${id}.${feedSig(S.hmac, id, rec.n)}.ics` : null, push: rec ? rec.push.length : 0 });
  }
  if (p === '/api/reminders/test' && req.method === 'POST') {  // "send me one now"
    if (overLimit('remtest:' + id, 5, 3600e3)) return json(res, 429, { error: 'rate' });
    const rec = await readRem(id); if (!rec || !rec.push.length) return json(res, 409, { error: 'no-subscription' });
    const S = await secrets(); let ok = 0;
    for (const sub of rec.push) { try { await webPush(sub, { title: 'البناء المنهجي', body: 'هكذا سيصلك تذكير درسك كل يوم بإذن الله.', url: '#/', tag: 'binaa-test' }, S, 600); ok++; } catch (e) { console.error('push test:', e.message); } }
    return json(res, ok ? 200 : 502, { ok });
  }
  if (p === '/api/reminders' && req.method === 'DELETE') { await serialFor('rem:' + id, () => deleteRem(id)); return json(res, 200, { ok: true }); }
  return json(res, 405, { error: 'method not allowed' });
}

// ---------- pages for search engines and AI assistants (the app itself is one page with #/ routes) ----------
// Real URLs with the official curriculum as plain HTML (/about, /courses, /course/<id>), sitemap.xml, robots.txt,
// llms.txt + llms-full.txt (https://llmstxt.org), and a readable summary injected into the home page for visitors
// that don't run JavaScript. Built from curriculum.js + about.js only: no student data, nothing from the group.
let siteCache = { m: 0, v: null };
async function siteData() {
  const st = await Promise.all(['curriculum.js', 'about.js', 'index.html'].map((f) => fs.promises.stat(path.join(ROOT, f))));
  const m = st.reduce((a, x) => a + x.mtimeMs, 0); if (siteCache.m === m) return siteCache.v;
  const obj = async (f) => { const t = await fs.promises.readFile(path.join(ROOT, f), 'utf8'); return JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)); };
  const C = await obj('curriculum.js'), A = await obj('about.js'); const index = await fs.promises.readFile(path.join(ROOT, 'index.html'), 'utf8');
  const lastmod = new Date(Math.max(...st.map((x) => x.mtimeMs))).toISOString().slice(0, 10);
  siteCache = { m, v: { C, A, index, lastmod } }; return siteCache.v;
}
const siteOrigin = (req) => CANONICAL_HOST ? `https://${CANONICAL_HOST}` : `${TRUST_PROXY ? 'https' : 'http'}://${String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost').split(',')[0].trim().replace(/[^\w.:-]/g, '')}`;
const h = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const SITE_NAME = 'منصة متابعة البناء المنهجي';
function siteFacts(S) {
  const { C, A } = S; const P = C.program || {};
  const stages = C.stages.map((s) => ({ ...s, courses: C.courses.filter((c) => c.stage === s.n) }));
  return { P, A, stages, nLessons: Object.keys(C.lessons).length };
}
function faq(S) {
  const { P, A, stages } = siteFacts(S);
  return [
    ['ما برنامج البناء المنهجي؟', A.intro],
    ['ما أهداف برنامج البناء المنهجي؟', A.goals.join(' ')],
    ['من يشرف على البرنامج؟', `${P.title} ${P.level ? '— ' + P.level + ' — ' : ''}بإشراف ${P.supervisor}.`],
    ['ما مراحل البرنامج وموادّه؟', stages.map((s) => `${s.title}${s.subtitle ? ' (' + s.subtitle + ')' : ''}: ${s.courses.map((c) => c.title).join('، ')}.`).join(' ')],
    ['هل هذه المنصة هي الموقع الرسمي للبرنامج؟', A.disclaimerText],
    ['ماذا تقدّم هذه المنصة؟', 'مقرر كل يوم كما نشرته القناة الرسمية، وحفظ التقدّم والملاحظات برابط خاص دون حساب، وخطة شخصية للمتأخر («مساري»)، وتذكيرًا يوميًّا في التقويم أو تنبيهًا على الجهاز، وبحثًا في تفريغ المحاضرات ونصوص الكتب، وكتبًا مسموعة بقراءة آلية، وإثراءً من مجموعة الطلاب بعد مراجعته. وهي مجانية.'],
  ];
}
function pageShell(req, { title, desc, pathName, body, ld }) {
  const o = siteOrigin(req); const url = o + pathName;
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${h(title)}</title><meta name="description" content="${h(desc)}"><link rel="canonical" href="${h(url)}">
<meta property="og:type" content="website"><meta property="og:locale" content="ar_AR"><meta property="og:site_name" content="${h(SITE_NAME)}"><meta property="og:title" content="${h(title)}"><meta property="og:description" content="${h(desc)}"><meta property="og:url" content="${h(url)}"><meta property="og:image" content="${h(o)}/icon-512.png"><meta name="twitter:card" content="summary">
<link rel="icon" href="/icon.svg"><link rel="alternate" type="text/plain" href="/llms.txt" title="llms.txt">
${ld ? `<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>` : ''}
<style>body{font-family:system-ui,"IBM Plex Sans Arabic",sans-serif;line-height:1.85;max-width:780px;margin:0 auto;padding:18px;color:#1f2a29;background:#f6f3ec}a{color:#1f5c58}header{display:flex;gap:16px;align-items:center;flex-wrap:wrap;border-bottom:1px solid #e2dccd;padding-bottom:12px}header img{width:150px;height:auto}nav a{margin-inline-end:14px}h1{color:#1f5c58}.note{border:1px dashed #cfc6b2;border-radius:12px;padding:10px 14px;font-size:.92em;color:#5a5a52}.cta{display:inline-block;background:#2f7f7a;color:#fff;padding:9px 16px;border-radius:10px;text-decoration:none;margin:6px 0}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #e2dccd;padding:6px;text-align:start;vertical-align:top}footer{margin-top:32px;font-size:.9em;color:#5a5a52}@media (prefers-color-scheme:dark){body{background:#111615;color:#e9e5dc}a,h1{color:#8fd0c9}.cta{background:#5fb3ac;color:#0b1514}header img{filter:brightness(1.6)}td,th,header{border-color:#2d3734}}</style></head>
<body><header><a href="/"><img src="/logo.png" alt="برنامج البناء المنهجي" width="150" height="64"></a><nav><a href="/">المنصة</a><a href="/about">عن البرنامج</a><a href="/courses">المراحل والمواد</a><a href="/privacy">الخصوصية</a></nav></header>
<main>${body}</main><footer><p class="note">${h(siteCache.v.A.disclaimerText)}</p></footer></body></html>`;
}
async function seoRoute(req, res, p) {
  const S = await siteData(); const { P, A, stages, nLessons } = siteFacts(S);
  const o = siteOrigin(req); const C = S.C;
  const html = (b) => send(res, 200, b, { 'content-type': MIME['.html'], 'cache-control': 'public, max-age=600' });
  const text = (b, type = 'text/plain; charset=utf-8') => send(res, 200, b, { 'content-type': type, 'cache-control': 'public, max-age=3600' });
  const O = A.official || {}; const offProg = O.program || [], offSup = O.supervisor || [];
  const programLd = { '@type': 'EducationalOccupationalProgram', name: 'برنامج ' + P.title, description: A.intro, inLanguage: 'ar', educationalProgramMode: 'online', isAccessibleForFree: true,
    ...(offProg.length ? { url: offProg[0][1], sameAs: offProg.slice(1).map((x) => x[1]) } : {}),
    ...(P.supervisor ? { provider: { '@type': 'Person', name: P.supervisor.replace(/^الشيخ\s+/, ''), ...(offSup.length ? { sameAs: offSup.map((x) => x[1]) } : {}) } } : {}) };
  const offList = () => `<ul>${offProg.map(([t, u]) => `<li><a href="${h(u)}" rel="noopener">${h(t)}</a></li>`).join('')}${offSup.map(([t, u]) => `<li><a href="${h(u)}" rel="noopener">${h(t)}</a></li>`).join('')}</ul>`;
  const lessonRows = (c) => c.lessons.map((id) => C.lessons[id]).filter(Boolean).map((l, i) => { const v = (l.media || []).find((m) => m.type === 'youtube'); return `<tr><td>${i + 1}</td><td>${h(l.date)}</td><td>${h(l.portion || '')}</td><td>${v ? `<a href="${h(v.url)}" rel="nofollow noopener">المحاضرة</a>` : ''}</td></tr>`; }).join('');
  if (p === '/robots.txt') return text(`User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /cal/\n\nSitemap: ${o}/sitemap.xml\n`);
  if (p === '/sitemap.xml') {
    const urls = ['/', '/about', '/courses', '/privacy', ...C.courses.map((c) => '/course/' + c.id)];
    return text(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map((u) => `<url><loc>${h(o + u)}</loc><lastmod>${S.lastmod}</lastmod></url>`).join('\n')}\n</urlset>\n`, 'application/xml; charset=utf-8');
  }
  if (p === '/llms.txt' || p === '/llms-full.txt') {
    const full = p === '/llms-full.txt';
    const out = [`# ${SITE_NAME} (غير رسمية)`, '', `> منصة مجانية لمتابعة ${'برنامج ' + P.title} (${P.level}، ${P.cohort}، بإشراف ${P.supervisor}): المقرر اليومي كما نشرته القناة الرسمية، مع حفظ التقدّم والتذكير والبحث. ${A.disclaimerText}`, '',
      '## عن البرنامج (من موقعه الرسمي)', '', A.intro, '', '### أهداف البرنامج', ...A.goals.map((g) => '- ' + g), '', '### المحاور الرئيسية', ...A.tracks.map(([t, d]) => `- ${t}: ${d}`), '',
      `الفيديو التعريفي الرسمي: https://www.youtube.com/watch?v=${A.video}`, '', '## الروابط الرسمية للبرنامج (ليست هذه المنصة)', ...[...offProg, ...offSup].map(([t, u]) => `- [${t}](${u})`), '', '## الصفحات', `- [عن البرنامج والمنصة](${o}/about): التعريف والأهداف والمحاور وأسئلة شائعة`, `- [المراحل والمواد](${o}/courses): ${stages.length} مراحل، ${C.courses.length} مادة، ${nLessons} درسًا`, `- [المنصة نفسها](${o}/): تطبيق ويب بالعربية`, `- [الخصوصية والأمانة](${o}/privacy): ما تحفظه المنصة وما لا تحفظه، والتعامل مع المحتوى`, full ? '' : `- [النسخة الكاملة لهذا الملف](${o}/llms-full.txt): كل الدروس بتواريخها ومقرراتها`, '', '## المراحل والمواد'];
    for (const s of stages) {
      out.push('', `### ${s.title}${s.subtitle ? ' — ' + s.subtitle : ''}`);
      for (const c of s.courses) {
        out.push(`- [${c.title}](${o}/course/${c.id}): ${c.lessons.length} ${c.lessons.length > 10 ? 'درسًا' : 'دروس'}`);
        if (full) for (const id of c.lessons) { const l = C.lessons[id]; if (!l) continue; const v = (l.media || []).find((m) => m.type === 'youtube'); out.push(`  - ${l.date}: ${l.portion || ''}${v ? ' — ' + v.url : ''}`); }
      }
    }
    out.push('', '## أسئلة شائعة', ...faq(S).flatMap(([q, a]) => ['', `### ${q}`, a]));
    return text(out.filter((x) => x !== null).join('\n') + '\n');
  }
  if (p === '/about') {
    const F = faq(S);
    return html(pageShell(req, { title: `عن برنامج ${P.title} — ${SITE_NAME}`, desc: A.intro, pathName: '/about',
      ld: { '@context': 'https://schema.org', '@graph': [programLd, { '@type': 'FAQPage', mainEntity: F.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) }] },
      body: `<h1>عن برنامج ${h(P.title)}</h1><p>${h(P.level)} · ${h(P.cohort)} · بإشراف ${h(P.supervisor)}</p><p>${h(A.intro)}</p>
        <h2>أهداف البرنامج</h2><ul>${A.goals.map((g) => `<li>${h(g)}</li>`).join('')}</ul><h2>المحاور الرئيسية</h2>${A.tracks.map(([t, d]) => `<h3>${h(t)}</h3><p>${h(d)}</p>`).join('')}
        <p><small>من تعريف البرنامج على موقعه الرسمي.</small> — <a href="https://www.youtube.com/watch?v=${h(A.video)}" rel="noopener">الفيديو التعريفي الرسمي</a></p>
        <h2>الروابط الرسمية</h2>${offList()}
        <h2>أسئلة شائعة</h2>${F.map(([q, a]) => `<h3>${h(q)}</h3><p>${h(a)}</p>`).join('')}<p><a class="cta" href="/#/">افتح المنصة</a> <a href="/courses">المراحل والمواد</a> · <a href="/privacy">الخصوصية والأمانة</a></p>` }));
  }
  if (p === '/privacy') {
    return html(pageShell(req, { title: `الخصوصية والأمانة — ${SITE_NAME}`, desc: 'ما تحفظه منصة متابعة البناء المنهجي عن الطالب وما لا تحفظه، وكيف تتعامل مع محتوى البرنامج ومجموعة الطلاب، وممارسات الأمان.', pathName: '/privacy',
      body: `<h1>الخصوصية والأمانة</h1>${(A.practices || []).map(([t, items]) => `<h2>${h(t)}</h2><ul>${items.map((x) => `<li>${h(x)}</li>`).join('')}</ul>`).join('')}<p><a class="cta" href="/#/">افتح المنصة</a></p>` }));
  }
  if (p === '/courses') {
    return html(pageShell(req, { title: `مراحل ومواد ${P.title} — ${SITE_NAME}`, desc: `${stages.length} مراحل و${C.courses.length} مادة في برنامج ${P.title} (${P.level}): ${C.courses.slice(0, 8).map((c) => c.title).join('، ')}…`, pathName: '/courses',
      ld: { '@context': 'https://schema.org', '@type': 'ItemList', itemListElement: C.courses.map((c, i) => ({ '@type': 'ListItem', position: i + 1, url: `${o}/course/${c.id}`, name: c.title })) },
      body: `<h1>مراحل البرنامج وموادّه</h1><p>${h(P.level)} · ${h(P.cohort)}. ${nLessons} درسًا كما نشرتها القناة الرسمية.</p>${stages.map((s) => `<h2>${h(s.title)}</h2>${s.subtitle ? `<p>${h(s.subtitle)}</p>` : ''}<ul>${s.courses.map((c) => `<li><a href="/course/${h(c.id)}">${h(c.title)}</a> — ${c.lessons.length} ${c.lessons.length > 10 ? 'درسًا' : 'دروس'}</li>`).join('')}</ul>`).join('')}<p><a class="cta" href="/#/">افتح المنصة</a></p>` }));
  }
  const cm = /^\/course\/(c\d{1,3})$/.exec(p);
  if (cm) {
    const c = C.courses.find((x) => x.id === cm[1]); if (!c) return send(res, 404, 'Not found');
    const s = C.stages.find((x) => x.n === c.stage) || {};
    const desc = `${c.title}: مادة في ${s.title || ''} من برنامج ${P.title} (${P.level})، ${c.lessons.length} ${c.lessons.length > 10 ? 'درسًا' : 'دروس'} بمواعيدها ومقرراتها كما نشرتها القناة الرسمية.`;
    return html(pageShell(req, { title: `${c.title} — ${P.title}`, desc, pathName: '/course/' + c.id,
      ld: { '@context': 'https://schema.org', '@type': 'Course', name: c.title, description: desc, inLanguage: 'ar', isAccessibleForFree: true, isPartOf: programLd, provider: { '@type': 'Organization', name: 'برنامج ' + P.title } },
      body: `<p><a href="/courses">المراحل والمواد</a> ‹ ${h(s.title || '')}</p><h1>${h(c.title)}</h1><p>${h(desc)}</p>
        <table><thead><tr><th>#</th><th>التاريخ</th><th>المقرر</th><th></th></tr></thead><tbody>${lessonRows(c)}</tbody></table>
        <p><a class="cta" href="/#/course/${h(c.id)}">ادرسها في المنصة</a></p>` }));
  }
  if (p === '/' || p === '/index.html') {  // the app, with search-engine tags and a plain summary for no-JavaScript visitors
    const desc = `منصة مجانية غير رسمية لمتابعة برنامج ${P.title}: المقرر اليومي كما نشرته القناة الرسمية، وحفظ التقدّم، والتذكير اليومي، والبحث في المحاضرات والكتب.`;
    const head = `<meta name="description" content="${h(desc)}"><link rel="canonical" href="${h(o)}/">
  <meta property="og:type" content="website"><meta property="og:locale" content="ar_AR"><meta property="og:site_name" content="${h(SITE_NAME)}"><meta property="og:title" content="${h(SITE_NAME)}"><meta property="og:description" content="${h(desc)}"><meta property="og:url" content="${h(o)}/"><meta property="og:image" content="${h(o)}/icon-512.png"><meta name="twitter:card" content="summary">
  <link rel="alternate" type="text/plain" href="/llms.txt" title="llms.txt">
  <script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@graph': [{ '@type': 'WebSite', name: SITE_NAME, url: o + '/', inLanguage: 'ar', description: desc, about: programLd }] }).replace(/</g, '\\u003c')}</script>
</head>`;
    const ns = `<noscript><div style="max-width:720px;margin:24px auto;padding:16px;line-height:1.9"><h1>${h(SITE_NAME)}</h1><p>${h(A.intro)}</p><p>${h(A.disclaimerText)}</p>
      <p><a href="/about">عن البرنامج</a> · <a href="/courses">المراحل والمواد</a> · <a href="/llms.txt">llms.txt</a></p><p>تحتاج المنصة إلى تفعيل JavaScript.</p></div></noscript>`;
    return send(res, 200, S.index.replace('</head>', head).replace(/<body([^>]*)>/, (m) => m + ns), { 'content-type': MIME['.html'], 'cache-control': 'no-cache' });
  }
  return false;
}
const SEO_PATHS = /^\/(|index\.html|about|privacy|courses|course\/c\d{1,3}|robots\.txt|sitemap\.xml|llms\.txt|llms-full\.txt)$/;

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  try {
    let url, p;
    try { url = new URL('http://x' + (req.url.startsWith('/') ? '' : '/') + req.url); p = decodeURIComponent(url.pathname); }
    catch { return send(res, 400, 'Bad request'); }  // e.g. //, bad % escapes
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('x-content-type-options', 'nosniff');
    // not embeddable by other sites (clickjacking); Replit's own preview pane may still show it
    res.setHeader('content-security-policy', "default-src 'self'; script-src 'self' 'unsafe-inline' https://www.youtube.com https://s.ytimg.com; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob: https:; media-src 'self' blob: https:; connect-src 'self' https:; frame-src https://www.youtube.com https://www.youtube-nocookie.com https://drive.google.com https://docs.google.com; worker-src 'self'; manifest-src 'self'; frame-ancestors 'self' https://replit.com https://*.replit.com https://*.replit.dev https://*.repl.co; base-uri 'self'; object-src 'none'; form-action 'self'");  // scripts/frames only from here + YouTube/Drive: unsafe text can't run
    res.setHeader('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    res.setHeader('cross-origin-opener-policy', 'same-origin');
    if (TRUST_PROXY) res.setHeader('strict-transport-security', 'max-age=15552000');
    const ip = clientIp(req);
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase().replace(/:\d+$/, '');
    if (CANONICAL_HOST && REDIRECT_HOSTS.has(host) && !/^\/(api|cal)\//.test(p))  // a second domain: one address for search engines
      return send(res, 301, '', { location: `https://${CANONICAL_HOST}${req.url.startsWith('/') ? req.url : '/'}` });

    const ucal = /^\/cal\/u\/([0-9a-f]{64})\.([0-9a-f]{24})\.ics$/.exec(p);  // my own plan (see reminders above)
    if (ucal) {
      if (overLimit('cal:' + ip, 60, 3600e3)) return send(res, 429, 'Too many requests');
      const rec = LINKS ? await readRem(ucal[1]).catch(() => null) : null; const S = rec && await secrets();
      if (!rec || !rec.on.cal || !safeEq(ucal[2], feedSig(S.hmac, ucal[1], rec.n))) return send(res, 404, 'Not found');
      const origin = (TRUST_PROXY ? 'https' : 'http') + '://' + String(req.headers['x-forwarded-host'] || req.headers.host || '').replace(/[^\w.:-]/g, '');
      return send(res, 200, personalIcs(rec, origin), { 'content-type': 'text/calendar; charset=utf-8', 'cache-control': 'private, max-age=1800' });
    }
    const cal = /^\/cal\/([0-9a-f]{32})\.ics$/.exec(p);  // calendar apps can't log in: the secret token is the permission
    if (cal) {
      if (overLimit('cal:' + ip, 60, 3600e3)) return send(res, 429, 'Too many requests');
      if (PASSCODE && !safeEq(cal[1], CAL_TOKEN)) return send(res, 404, 'Not found');  // public site: the feed is public, any old token works
      return send(res, 200, await calendar(), { 'content-type': 'text/calendar; charset=utf-8', 'cache-control': 'private, max-age=3600' });
    }

    if (p === '/login' && req.method === 'POST') {
      if (overLimit('login:' + ip, 10, 900e3, false)) return send(res, 429, LOGIN_PAGE(true).replace('رمز غير صحيح', 'محاولات كثيرة، حاول بعد ربع ساعة'), { 'content-type': MIME['.html'], 'x-binaa-login': '1' });
      const body = new URLSearchParams(await readBody(req, 4096));
      if (PASSCODE && safeEq(body.get('passcode') || '', PASSCODE)) {
        return send(res, 302, '', { location: '/', 'set-cookie': `${COOKIE}=${TOKEN}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000` });
      }
      noteFailure('login:' + ip, 900e3);
      return send(res, 401, LOGIN_PAGE(true), { 'content-type': MIME['.html'], 'x-binaa-login': '1' });
    }
    if (!authed(req)) {
      if (p.startsWith('/api/')) return json(res, 401, { error: 'passcode required' });
      return send(res, 200, LOGIN_PAGE(false), { 'content-type': MIME['.html'], 'x-binaa-login': '1' });
    }

    if (p === '/api/ping') return json(res, 200, { ok: true, storage: pg ? 'postgres' : DB_URL ? 'replit-db' : 'file', links: LINKS, share: SHARE_BUILD, cal: `/cal/${CAL_TOKEN}.ics`, feedback: true, reminders: LINKS, canonical: CANONICAL_HOST || undefined });
    if (LINKS && (p === '/api/state' || p === '/api/link' || p === '/api/link/rotate' || p === '/api/presence' || p === '/api/reminders' || p === '/api/reminders/test')) return await handleLinks(req, res, p);
    if (p === '/api/stats') {  // numbers only: how many private links exist, how many were active lately / today
      return json(res, 200, { registered: LINKS ? await countLinks() : null, active: activeNow(), today: seenDay.day === today() ? seenDay.ids.size : 0 });
    }
    if (p === '/api/tsearch') {
      if (overLimit('ts:' + ip, 60, 60e3)) return json(res, 429, { error: 'rate' });
      return json(res, 200, await transcriptSearch(url.searchParams.get('q') || ''));
    }
    if (p === '/api/feedback') {
      if (req.method === 'POST') {
        if (overLimit('fb:' + ip, 6, 3600e3) || overLimit('fb:*', 300, 86400e3)) return json(res, 429, { error: 'rate' });
        let b; try { b = JSON.parse(await readBody(req, 16 * 1024)); } catch { return json(res, 400, { error: 'bad body' }); }
        const text = clip(b && b.text, 3000);
        if (text.length < 3) return json(res, 400, { error: 'empty' });
        const e = { id: Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex'), at: new Date().toISOString().slice(0, 16),
          kind: FB_KINDS.includes(b.kind) ? b.kind : 'other', text, contact: clip(b.contact, 200), page: clip(b.page, 120).replace(/#k=.*/, '') };
        return (await addFeedback(e)) ? json(res, 201, { ok: true }) : json(res, 503, { error: 'full' });
      }
      if (!adminOk(req, ip)) return json(res, 404, { error: 'not found' });
      if (req.method === 'GET') return json(res, 200, { items: await listFeedback() });
      if (req.method === 'DELETE') { const id = clip(url.searchParams.get('id'), 40); if (!/^[a-z0-9]+-[0-9a-f]{8}$/.test(id)) return json(res, 400, { error: 'bad id' }); await deleteFeedback(id); return json(res, 200, { ok: true }); }
      return json(res, 405, { error: 'method not allowed' });
    }  // await: a storage failure must reach the catch below (500), not crash the process
    if (p === '/api/state') {
      if (req.method === 'GET') return json(res, 200, (await readState()) || { v: 1, items: {}, settings: {} });
      if (req.method === 'PUT' || req.method === 'POST') {
        const incoming = JSON.parse(await readBody(req));
        const merged = await serial(async () => {
          const m = mergeState(await readState(), incoming);
          await writeState(m);
          return m;
        });
        return json(res, 200, merged);
      }
      return json(res, 405, { error: 'method not allowed' });
    }

    // ---------- owner review (B4): loopback only, never on a shared/hosted build ----------
    if (p === '/review' || p.startsWith('/api/review/')) {
      if (!isLoopback(req) || SHARE_BUILD) return send(res, 404, 'Not found');
      if (p === '/review') return serveFile(req, res, path.join(ROOT, 'tools', 'enrich', 'review.html'));
      if (p === '/api/review/data') {
        let data;
        try { data = await fs.promises.readFile(REVIEW_DATA, 'utf8'); } catch { return json(res, 404, { error: 'run tools/enrich/review_data.py first' }); }
        return send(res, 200, `{"data":${data},"overrides":${JSON.stringify(await readOverrides())}}`, { 'content-type': MIME['.json'] });
      }
      if (p === '/api/review/decision' && req.method === 'PUT') {
        const list = [].concat(JSON.parse(await readBody(req, 2 * 1024 * 1024)));
        const ov = await serial(async () => {
          const o = await readOverrides();
          for (const d of list) {
            if (!d || typeof d.id !== 'string' || d.id.length > 200) continue;
            if (!d.decision) { delete o.items[d.id]; continue; }
            if (!['approve', 'reject'].includes(d.decision)) continue;
            const entry = { decision: d.decision, at: new Date().toISOString().slice(0, 19) };
            for (const k of ['title', 'body', 'course', 'visibility']) if (typeof d[k] === 'string') entry[k] = d[k].slice(0, 4000);
            if (Array.isArray(d.lessons)) entry.lessons = d.lessons.filter((x) => typeof x === 'string').slice(0, 30);
            o.items[d.id] = entry;
          }
          const sorted = { version: 1, items: Object.fromEntries(Object.entries(o.items).sort(([a], [b]) => a.localeCompare(b))) };
          const tmp = OVERRIDES + '.tmp';
          await fs.promises.writeFile(tmp, JSON.stringify(sorted, null, 1) + '\n');
          await fs.promises.rename(tmp, OVERRIDES);
          return sorted;
        });
        return json(res, 200, { ok: true, count: Object.keys(ov.items).length });
      }
      return json(res, 405, { error: 'method not allowed' });
    }

    // ---------- search inside the group's PDFs (local build; index from tools/enrich/pdf_index.py) ----------
    if (p === '/api/pdfsearch') {
      if (SHARE_BUILD) return send(res, 404, 'Not found');
      const idx = await loadPdfIndex();
      if (!idx) return json(res, 200, { ready: false });
      return json(res, 200, pdfSearch(idx, url.searchParams.get('q') || '', url.searchParams.get('kind') || '', url.searchParams.get('doc') || ''));
    }

    if (SEO_PATHS.test(p) && req.method === 'GET' || req.method === 'HEAD' && SEO_PATHS.test(p)) { const r = await seoRoute(req, res, p); if (r !== false) return; }
    if (p === '/') p = '/index.html';
    const filePath = path.normalize(path.join(ROOT, p));
    const rel = path.relative(ROOT, filePath);
    if (rel.startsWith('..') || rel.split(path.sep).some((s) => s.startsWith('.'))) return send(res, 403, 'Forbidden');
    // pipeline data and tooling are never served (student text lives in work/)
    const top = rel.split(path.sep)[0];
    if (['work', 'tools', 'docs', 'HANDOVER.md', 'CLAUDE.md', 'README-LMS.md', 'README.md'].includes(top)) return send(res, 404, 'Not found');
    // and the server's own files, notes and scripts at the top level
    if (!rel.includes(path.sep) && /^(server\.js|pglite\.js|package(-lock)?\.json|replit\.nix)$|\.(md|py|sh|txt|log|nix|toml|lock)$/i.test(rel)) return send(res, 404, 'Not found');
    if (SHARE_BUILD && top === 'group-export') return send(res, 404, 'Not found');
    serveFile(req, res, filePath);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) json(res, 500, { error: 'server error' });  // details stay in the server log
  }
});

// `node server.js new-link [state.json]`: create a private link (optionally holding an existing progress file) and exit
if (process.argv[2] === 'feedback') {  // `node server.js feedback`: read students' messages from a shell
  listFeedback().then((xs) => { for (const x of xs) console.log(`\n[${x.at}] ${x.kind}${x.page ? ' · ' + x.page : ''}${x.contact ? ' · ' + x.contact : ''}\n${x.text}`); console.log(`\n${xs.length} message(s)`); })
    .catch((e) => { console.error(e); process.exit(1); });
} else if (process.argv[2] === 'new-link') {
  (async () => {
    let s = emptyServerState();
    if (process.argv[3]) s = mergeState(s, JSON.parse(fs.readFileSync(process.argv[3], 'utf8')));
    const key = newKey(); await writeLink(linkId(key), s);
    console.log(`new private link (${Object.keys(s.items).length} items). Open it on your devices and keep it safe:\n  http://localhost:${PORT}/#k=${key}`);
    if (!LINKS) console.log('note: the server serves private links only when started with LINKS=1');
  })().catch((e) => { console.error(e); process.exit(1); });
} else storageInit().then((m) => { if (m) console.log('storage: ' + m); server.listen(PORT, () => {
  server.keepAliveTimeout = 65e3; server.headersTimeout = 70e3;  // behind Replit's proxy: reuse connections, drop slow senders
  console.log(`البناء المنهجي — http://localhost:${PORT}`);
  console.log(`progress storage: ${pg ? 'PostgreSQL' : DB_URL ? 'Replit DB' : LINKS ? LINK_DIR + ' (private links, max ' + MAX_LINKS + ')' : STATE_FILE}${PASSCODE ? ' | passcode: on' : ''}`);
  const prune = () => pruneBackups().catch((e) => console.error('backup prune:', e.message));
  if (LINKS || DB_URL) { prune(); setInterval(prune, 864e5).unref(); }
  if (LINKS && !SHARE_BUILD_NO_PUSH) loadRemIndex().then((n) => { console.log(`daily reminders: ${n} subscribed`); setInterval(() => pushTick(), 60e3).unref(); }).catch((e) => console.error('reminders:', e.message));
  setTimeout(() => loadTranscripts().then((v) => console.log(`transcript search: ${v.length} lectures indexed`)).catch((e) => console.error('transcripts:', e.message)), 1500).unref();
  if (!SHARE_BUILD) loadPdfIndex().then((x) => x && console.log(`PDF search: ${x.docs.length} files indexed`)).catch((e) => console.error('PDF index:', e.message));
}); }).catch((e) => { console.error('storage init failed:', e.message); process.exit(1); });
