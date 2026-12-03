// pglite — a tiny PostgreSQL client on node:net/tls/crypto, no dependencies (server.js keeps its "no npm" rule).
// Enough for a key-value table: TLS (sslmode), SCRAM-SHA-256 / md5 / cleartext auth, parameterised queries
// (extended protocol, text format), a small pool, reconnect on a dropped connection (e.g. Neon's auto-suspend).
//   const db = pglite(process.env.DATABASE_URL); const rows = await db.query('select $1::text as x', ['hi']); → [{x:'hi'}]
'use strict';
const net = require('net'), tls = require('tls'), crypto = require('crypto');

function parseUrl(url) {
  const u = new URL(url);
  const sp = u.searchParams;
  return { host: u.hostname, port: Number(u.port) || 5432, user: decodeURIComponent(u.username), password: decodeURIComponent(u.password),
    database: decodeURIComponent(u.pathname.slice(1)) || decodeURIComponent(u.username), ssl: sp.get('sslmode') || (/localhost|127\.0\.0\.1/.test(u.hostname) ? 'disable' : 'require') };
}
const msg = (type, body) => { const b = Buffer.alloc(5 + body.length); b.write(type, 0, 'latin1'); b.writeInt32BE(4 + body.length, 1); body.copy(b, 5); return b; };
const cstr = (s) => Buffer.concat([Buffer.from(String(s), 'utf8'), Buffer.from([0])]);
const i16 = (n) => { const b = Buffer.alloc(2); b.writeInt16BE(n); return b; };
const i32 = (n) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };

class Conn {
  constructor(cfg) { this.cfg = cfg; this.buf = Buffer.alloc(0); this.waiters = []; this.queue = Promise.resolve(); this.dead = false; }
  async open() {
    const c = this.cfg;
    let sock = net.connect(c.port, c.host); sock.setNoDelay(true);
    await new Promise((res, rej) => { sock.once('connect', res); sock.once('error', rej); });
    if (c.ssl !== 'disable') {
      sock.write(Buffer.concat([i32(8), i32(80877103)]));
      const a = await new Promise((res, rej) => { sock.once('data', (d) => res(d.toString('latin1', 0, 1))); sock.once('error', rej); });
      if (a !== 'S') { if (c.ssl === 'prefer' || c.ssl === 'allow') {} else throw new Error('server does not accept TLS'); }
      else sock = tls.connect({ socket: sock, servername: net.isIP(c.host) ? undefined : c.host, rejectUnauthorized: !['no-verify', 'prefer', 'allow'].includes(c.ssl) });
      if (a === 'S') await new Promise((res, rej) => { sock.once('secureConnect', res); sock.once('error', rej); });
    }
    this.sock = sock;
    sock.on('data', (d) => { this.buf = Buffer.concat([this.buf, d]); this.pump(); });
    const fail = (e) => { this.dead = true; const w = this.waiters; this.waiters = []; w.forEach((x) => x.rej(e || new Error('connection closed'))); };
    sock.on('error', fail); sock.on('close', () => fail());
    const params = Buffer.concat([cstr('user'), cstr(c.user), cstr('database'), cstr(c.database), cstr('application_name'), cstr('binaa'), cstr('client_encoding'), cstr('UTF8'), Buffer.from([0])]);
    const start = Buffer.concat([i32(196608), params]);
    sock.write(Buffer.concat([i32(4 + start.length), start]));
    let scram = null;
    for (;;) {
      const m = await this.next();
      if (m.type === 'E') throw pgError(m.body);
      if (m.type === 'R') {
        const code = m.body.readInt32BE(0);
        if (code === 0) continue;
        if (code === 3) { sock.write(msg('p', cstr(c.password))); continue; }
        if (code === 5) { const salt = m.body.subarray(4, 8); const inner = crypto.createHash('md5').update(c.password + c.user).digest('hex');
          sock.write(msg('p', cstr('md5' + crypto.createHash('md5').update(Buffer.concat([Buffer.from(inner), salt])).digest('hex')))); continue; }
        if (code === 10) {
          if (!m.body.toString('utf8', 4).split('\0').includes('SCRAM-SHA-256')) throw new Error('no supported SASL mechanism');
          const nonce = crypto.randomBytes(18).toString('base64'); const first = `n=*,r=${nonce}`; const data = Buffer.from('n,,' + first);
          scram = { nonce, first }; sock.write(msg('p', Buffer.concat([cstr('SCRAM-SHA-256'), i32(data.length), data]))); continue;
        }
        if (code === 11) {
          const sf = m.body.toString('utf8', 4); const f = Object.fromEntries(sf.split(',').map((x) => [x[0], x.slice(2)]));
          if (!f.r.startsWith(scram.nonce)) throw new Error('SCRAM nonce mismatch');
          const salted = crypto.pbkdf2Sync(c.password.normalize('NFKC'), Buffer.from(f.s, 'base64'), Number(f.i), 32, 'sha256');
          const hmac = (k, s) => crypto.createHmac('sha256', k).update(s).digest();
          const clientKey = hmac(salted, 'Client Key'); const storedKey = crypto.createHash('sha256').update(clientKey).digest();
          const without = `c=biws,r=${f.r}`; const auth = `${scram.first},${sf},${without}`;
          const sig = hmac(storedKey, auth); const proof = Buffer.from(clientKey.map((b, i) => b ^ sig[i]));
          scram.server = hmac(hmac(salted, 'Server Key'), auth).toString('base64');
          sock.write(msg('p', Buffer.from(`${without},p=${proof.toString('base64')}`))); continue;
        }
        if (code === 12) { const v = m.body.toString('utf8', 4); if (!scram || v !== 'v=' + scram.server) throw new Error('SCRAM server signature mismatch'); continue; }
        throw new Error('unsupported auth ' + code);
      }
      if (m.type === 'Z') return this;
    }
  }
  pump() {
    while (this.buf.length >= 5) {
      const len = this.buf.readInt32BE(1); if (this.buf.length < 1 + len) return;
      const m = { type: this.buf.toString('latin1', 0, 1), body: this.buf.subarray(5, 1 + len) }; this.buf = this.buf.subarray(1 + len);
      if (m.type === 'N' || m.type === 'S' || m.type === 'K' || m.type === 'A') continue;  // notices, parameters, key data, notifications
      const w = this.waiters.shift(); if (w) w.res(m); else (this.pending ||= []).push(m);
    }
  }
  next() { if (this.pending && this.pending.length) return Promise.resolve(this.pending.shift()); if (this.dead) return Promise.reject(new Error('connection closed')); return new Promise((res, rej) => this.waiters.push({ res, rej })); }
  query(sql, params = []) {
    const run = async () => {
      const bind = [cstr(''), cstr(''), i16(0), i16(params.length)];
      for (const p of params) { if (p == null) bind.push(i32(-1)); else { const b = Buffer.from(typeof p === 'string' ? p : JSON.stringify(p), 'utf8'); bind.push(i32(b.length), b); } }
      bind.push(i16(0));
      this.sock.write(Buffer.concat([msg('P', Buffer.concat([cstr(''), cstr(sql), i16(0)])), msg('B', Buffer.concat(bind)), msg('D', Buffer.concat([Buffer.from('P'), cstr('')])), msg('E', Buffer.concat([cstr(''), i32(0)])), msg('S', Buffer.alloc(0))]));
      let cols = [], rows = [], err = null, count = 0;
      for (;;) {
        const m = await this.next();
        if (m.type === 'T') { const n = m.body.readInt16BE(0); let o = 2; cols = []; for (let i = 0; i < n; i++) { const e = m.body.indexOf(0, o); cols.push(m.body.toString('utf8', o, e)); o = e + 1 + 18; } }
        else if (m.type === 'D') { const n = m.body.readInt16BE(0); let o = 2; const r = {}; for (let i = 0; i < n; i++) { const l = m.body.readInt32BE(o); o += 4; r[cols[i]] = l < 0 ? null : m.body.toString('utf8', o, o + l); if (l > 0) o += l; } rows.push(r); }
        else if (m.type === 'C') { const t = m.body.toString('utf8', 0, m.body.length - 1); count = Number(t.split(' ').pop()) || 0; }
        else if (m.type === 'E') err = pgError(m.body);
        else if (m.type === 'Z') { if (err) throw err; rows.count = count; return rows; }
      }
    };
    const p = this.queue.then(run, run); this.queue = p.catch(() => {}); return p;
  }
  close() { try { this.sock.end(msg('X', Buffer.alloc(0))); } catch {} this.dead = true; }
}
function pgError(body) {
  const f = {}; let o = 0; while (o < body.length && body[o] !== 0) { const k = String.fromCharCode(body[o]); const e = body.indexOf(0, o + 1); f[k] = body.toString('utf8', o + 1, e); o = e + 1; }
  return Object.assign(new Error(`postgres: ${f.M || 'error'}${f.D ? ' — ' + f.D : ''}`), { code: f.C, pg: true });
}

module.exports = function pglite(url, size = 4) {
  const cfg = parseUrl(url); const pool = new Array(size).fill(null); let rr = 0;
  function conn(i) {
    const cur = pool[i]; if (cur && !(cur.c && cur.c.dead)) return cur.p;
    const ent = {}; ent.p = new Conn(cfg).open().then((c) => (ent.c = c), (e) => { if (pool[i] === ent) pool[i] = null; throw e; });
    pool[i] = ent; return ent.p;
  }
  return {
    async query(sql, params) {
      const i = rr++ % size;
      for (let attempt = 0; ; attempt++) {
        try { const c = await conn(i); return await c.query(sql, params); }
        catch (e) { if (e.pg || attempt >= 1) throw e; pool[i] = null; }  // a dropped connection: reconnect once
      }
    },
    async end() { for (const e of pool) if (e) (await e.p.catch(() => null))?.close(); pool.fill(null); },
  };
};
