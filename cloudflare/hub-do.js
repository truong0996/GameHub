// Durable Object trung tâm của Celestials Game Hub trên Cloudflare Workers (gói Free).
// Giữ toàn bộ phòng chơi trong RAM + lưu tài khoản, lịch sử ván, ví, thành tựu, ảnh đại diện trong SQLite tích hợp (ctx.storage.sql).
// - Khi có phòng đang mở: giữ sống định kỳ để phòng/ván không bị mất khi đang chơi.
// - Khi không còn phòng nào: tắt hết timer/alarm để DO tự ngủ (hibernate) → 0 GB-s.
import { DurableObject } from 'cloudflare:workers';
import crypto from 'node:crypto';
import { SCHEMA, tx } from '../hub/schema.js';
import { createAccounts } from '../hub/accounts.js';
import { createStats } from '../hub/stats.js';
import { createWallet } from '../hub/wallet.js';
import { createAchievements } from '../hub/achievements.js';
import { createReportBuilder } from '../hub/report-core.js';
import { createHub } from '../hub/rooms.js';
import { createDoDb } from './do-db.js';
import { createDoAvatars } from './do-avatars.js';
import { loadStaticGames } from './games.gen.js';

const REPORT_TTL = 30000;
const KEEPALIVE_MS = 10000;
const SWEEP_EVERY = 6; // 6 × 10s = 60s dọn phòng bỏ hoang

// Lớp bọc WebSocket của Cloudflare DO cho khớp giao diện WebSocketConn (hub/ws.js) mà hub/rooms.js dùng.
class DoWsAdapter {
  constructor(raw, onDone) {
    this.raw = raw;
    this.onDone = onDone;
    this.open = true;
    this._done = false;
    this._ls = { message: [], binary: [], close: [] };
  }
  on(ev, fn) { if (this._ls[ev]) this._ls[ev].push(fn); }
  emit(ev, arg) { for (const fn of this._ls[ev] || []) fn(arg); }
  get buffered() { return 0; }
  send(str) {
    if (!this.open) return;
    try { this.raw.send(str); } catch { this._closed(); }
  }
  sendBinary(buf) {
    if (!this.open) return;
    try {
      const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
      this.raw.send(u8);
    } catch { this._closed(); }
  }
  close(code = 1000) {
    if (!this.open) return;
    this.open = false;
    try { this.raw.close(code); } catch {}
    this._closed();
  }
  _closed() {
    if (this._done) return;
    this._done = true;
    this.open = false;
    this.onDone();
    this.emit('close');
  }
}

function timingSafeStr(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

export class HubDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.db = createDoDb(ctx.storage);
    this.db.exec(SCHEMA);
    const cols = this.db.prepare('PRAGMA table_info(wallet)').all().map(c => c.name);
    if (!cols.includes('bag')) this.db.exec("ALTER TABLE wallet ADD COLUMN bag TEXT NOT NULL DEFAULT '{}'");

    const games = loadStaticGames();
    const gameInfo = Object.fromEntries([...games].map(([id, g]) => [id, { name: g.manifest.name, icon: g.manifest.icon }]));

    this.accounts = createAccounts(this.db, { hashAlg: 'pbkdf2' });
    this.stats = createStats(this.db);
    this.wallet = createWallet(this.db);
    this.avatars = createDoAvatars(this.db);
    this.achievements = createAchievements(this.db, { wallet: this.wallet });
    this.buildReport = createReportBuilder(this.db, gameInfo);
    this.reportCache = new Map();

    this.hub = createHub({
      games,
      lanUrls: () => [],
      publicUrl: () => null,
      accounts: this.accounts,
      stats: this.stats,
      wallet: this.wallet,
      avatars: this.avatars,
      achievements: this.achievements,
      shard: 0,
      shards: 1,
      autoSweep: false,
    });

    this.conns = new Map();
    this.keepTimer = null;
    this.sweepTick = 0;

    // Nếu DO vừa thức dậy sau khi hibernate/deploy mà vẫn còn WS cũ (không còn trạng thái trong RAM),
    // đóng gọn với mã 1012 để client (hub.js) tự kết nối lại và đồng bộ ngay sau ~400ms.
    for (const ws of ctx.getWebSockets()) {
      try { ws.close(1012, 'Khởi động lại máy chủ'); } catch {}
    }
  }

  // Chỉ giữ DO thức khi còn ít nhất 1 phòng; hết phòng thì dừng timer/alarm để hibernate (0 GB-s).
  syncKeepAlive() {
    if (this.hub.rooms.size > 0) {
      if (!this.keepTimer) {
        this.sweepTick = 0;
        this.keepTimer = setInterval(() => {
          if (++this.sweepTick >= SWEEP_EVERY) {
            this.sweepTick = 0;
            this.hub.sweepIdle();
          }
          if (this.hub.rooms.size === 0) this.syncKeepAlive();
        }, KEEPALIVE_MS);
      }
      this.ctx.storage.getAlarm().then(a => {
        if (!a && this.hub.rooms.size > 0) this.ctx.storage.setAlarm(Date.now() + 60000);
      }).catch(() => {});
    } else {
      if (this.keepTimer) { clearInterval(this.keepTimer); this.keepTimer = null; }
      this.ctx.storage.deleteAlarm().catch(() => {});
    }
  }

  async alarm() {
    this.hub.sweepIdle();
    if (this.hub.rooms.size > 0) {
      await this.ctx.storage.setAlarm(Date.now() + 60000);
    } else {
      this.syncKeepAlive();
    }
  }

  async fetch(request) {
    const url = new URL(request.url);

    // WebSocket /ws
    if (url.pathname === '/ws') {
      if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket', { status: 426 });
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      const adapter = new DoWsAdapter(server, () => {
        this.conns.delete(server);
        this.syncKeepAlive();
      });
      this.conns.set(server, adapter);
      this.hub.handleConnection(adapter);
      return new Response(null, { status: 101, webSocket: client });
    }

    // GET /api/report
    if (url.pathname === '/api/report') {
      if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
      return this.handleReport(url);
    }

    // GET /api/health
    if (url.pathname === '/api/health') {
      const l = this.hub.load();
      return Response.json(
        { runtime: 'cloudflare', workers: 1, rooms: l.rooms, playing: l.playing, conns: this.conns.size },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    }

    // GET /avatar/<id>
    const av = /^\/avatar\/([0-9a-f]+)$/.exec(url.pathname);
    if (av) {
      if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
      const data = this.avatars.read(av[1]);
      if (!data) return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
      return new Response(request.method === 'HEAD' ? null : data.buf, {
        status: 200,
        headers: {
          'Content-Type': data.type,
          'Cache-Control': 'public, max-age=31536000, immutable',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox",
        },
      });
    }

    // POST /api/_admin/migrate — chỉ bật khi có secret MIGRATE_SECRET (xoá secret sau khi migrate xong)
    if (url.pathname === '/api/_admin/migrate' && request.method === 'POST') {
      return this.handleMigrate(request);
    }

    return new Response('Not found', { status: 404 });
  }

  handleReport(url) {
    const q = url.searchParams;
    const num = k => (q.get(k) && Number.isFinite(+q.get(k)) ? +q.get(k) : undefined);
    const query = { from: num('from') ?? 0, to: num('to') ?? null, game: q.get('game') || '' };
    const key = JSON.stringify(query), now = Date.now(), c = this.reportCache.get(key);
    let R;
    if (c && now - c.at < REPORT_TTL) {
      R = c.R;
    } else {
      R = this.buildReport(query);
      if (this.reportCache.size > 200) this.reportCache.clear();
      this.reportCache.set(key, { at: now, R });
    }
    const body = JSON.stringify({ ...R, players: R.players.map(p => ({ ...p, av: this.avatars.url(p.id) })) });
    return new Response(body, {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  async handleMigrate(request) {
    const secret = this.env.MIGRATE_SECRET;
    if (!secret) return new Response('Not found', { status: 404 });
    const auth = request.headers.get('Authorization') || '';
    if (!auth.startsWith('Bearer ') || !timingSafeStr(auth.slice(7), secret)) {
      return new Response('Unauthorized', { status: 401 });
    }
    const payload = await request.json();
    const counts = {};
    tx(this.db, () => {
      if (payload.clear) {
        for (const t of ['users', 'tokens', 'fails', 'matches', 'mp', 'wallet', 'achievements', 'ach_prog', 'meta', 'avatars']) {
          this.db.exec(`DELETE FROM ${t}`);
        }
      }
      if (Array.isArray(payload.users)) {
        const s = this.db.prepare('INSERT OR REPLACE INTO users (id, name, nkey, salt, hash, at) VALUES (?, ?, ?, ?, ?, ?)');
        for (const r of payload.users) s.run(r.id, r.name, r.nkey, r.salt, r.hash, r.at ?? 0);
        counts.users = payload.users.length;
      }
      if (Array.isArray(payload.tokens)) {
        const s = this.db.prepare('INSERT OR REPLACE INTO tokens (h, id, at) VALUES (?, ?, ?)');
        for (const r of payload.tokens) s.run(r.h, r.id, r.at);
        counts.tokens = payload.tokens.length;
      }
      if (Array.isArray(payload.fails)) {
        const s = this.db.prepare('INSERT OR REPLACE INTO fails (k, n, until) VALUES (?, ?, ?)');
        for (const r of payload.fails) s.run(r.k, r.n, r.until);
        counts.fails = payload.fails.length;
      }
      if (Array.isArray(payload.matches)) {
        const s = this.db.prepare('INSERT OR REPLACE INTO matches (id, at, dur, room, game, aborted, by, rec) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
        for (const r of payload.matches) s.run(r.id, r.at, r.dur, r.room ?? null, r.game, r.aborted ?? 0, r.by ?? null, r.rec);
        counts.matches = payload.matches.length;
      }
      if (Array.isArray(payload.mp)) {
        const s = this.db.prepare('INSERT INTO mp (mid, acct, at, day, game, dur, rank, d) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
        for (const r of payload.mp) s.run(r.mid, r.acct, r.at, r.day, r.game, r.dur, r.rank ?? null, r.d ?? null);
        counts.mp = payload.mp.length;
      }
      if (Array.isArray(payload.wallet)) {
        const s = this.db.prepare('INSERT OR REPLACE INTO wallet (acct, owned, eq, spent, bag) VALUES (?, ?, ?, ?, ?)');
        for (const r of payload.wallet) s.run(r.acct, r.owned, r.eq, r.spent, r.bag || '{}');
        counts.wallet = payload.wallet.length;
      }
      if (Array.isArray(payload.achievements)) {
        const s = this.db.prepare('INSERT OR REPLACE INTO achievements (acct, id, at) VALUES (?, ?, ?)');
        for (const r of payload.achievements) s.run(r.acct, r.id, r.at);
        counts.achievements = payload.achievements.length;
      }
      if (Array.isArray(payload.ach_prog)) {
        const s = this.db.prepare('INSERT OR REPLACE INTO ach_prog (acct, k, v) VALUES (?, ?, ?)');
        for (const r of payload.ach_prog) s.run(r.acct, r.k, r.v);
        counts.ach_prog = payload.ach_prog.length;
      }
      if (Array.isArray(payload.meta)) {
        const s = this.db.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)');
        for (const r of payload.meta) s.run(r.k, r.v);
        counts.meta = payload.meta.length;
      }
      if (Array.isArray(payload.avatars)) {
        let n = 0;
        for (const a of payload.avatars) {
          if (this.avatars.importRaw(a.id, Buffer.from(a.data, 'base64'))) n++;
        }
        counts.avatars = n;
      }
    });
    this.avatars.reload();
    this.reportCache.clear();
    return Response.json({ ok: true, counts });
  }

  webSocketMessage(ws, message) {
    const conn = this.conns.get(ws);
    if (!conn) {
      try { ws.close(1012, 'Phiên hết hạn'); } catch {}
      return;
    }
    if (typeof message === 'string') conn.emit('message', message);
    else conn.emit('binary', Buffer.from(message));
    this.syncKeepAlive();
  }

  webSocketClose(ws) {
    const conn = this.conns.get(ws);
    if (conn) conn._closed();
    else this.syncKeepAlive();
  }

  webSocketError(ws) {
    const conn = this.conns.get(ws);
    if (conn) conn._closed();
    else this.syncKeepAlive();
  }
}
