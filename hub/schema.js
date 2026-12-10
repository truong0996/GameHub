// Lược đồ SQLite + hàm thuần dùng chung giữa server Node (hub/db.js) và Cloudflare Durable Object (cloudflare/do-db.js).
// Không import node:sqlite hay node:fs để chạy được trên cả Node và Cloudflare Workers.
import { CREDIT } from '../public/shop-data.js';

const DAY_MS = 86400000;
const TZ_MS = 7 * 3600000; // giới hạn credit mỗi ngày tính theo giờ Việt Nam

// Ngày (số nguyên) theo giờ Việt Nam từ timestamp ms.
export const dayOf = t => Math.floor((t + TZ_MS) / DAY_MS);

// Biểu thức SQLite thuần tương đương weightOf(dur) và creditOf(dur, rank) — không phụ thuộc db.function() nên chạy được ở cả node:sqlite lẫn Cloudflare SQLite.
export const wSql = (col = 'dur') =>
  `MIN(3.0, MAX(1.0, ROUND(CAST(COALESCE(${col}, 0) AS REAL) / 300000.0) / 2.0))`;

export const creditSql = (durCol = 'dur', rankCol = 'rank') =>
  `CAST(ROUND(${Number(CREDIT.base)} * ${wSql(durCol)} * (CASE WHEN ${rankCol} = 1 THEN ${Number(CREDIT.winMul)} ELSE 1.0 END)) AS INTEGER)`;

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL, nkey TEXT NOT NULL UNIQUE, salt TEXT NOT NULL, hash TEXT NOT NULL, at INTEGER);
CREATE TABLE IF NOT EXISTS tokens (h TEXT PRIMARY KEY, id TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS tokens_id ON tokens(id, at);
CREATE TABLE IF NOT EXISTS fails (k TEXT PRIMARY KEY, n INTEGER NOT NULL, until INTEGER NOT NULL);
-- Một dòng mỗi ván đã ghi; rec = bản ghi đầy đủ dạng JSON { at, dur, room, game, opts, aborted?, by?, players } để hiện "ván gần đây".
CREATE TABLE IF NOT EXISTS matches (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, dur INTEGER NOT NULL, room TEXT, game TEXT NOT NULL,
  aborted INTEGER NOT NULL DEFAULT 0, by TEXT, rec TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS matches_at ON matches(at);
CREATE INDEX IF NOT EXISTS matches_game ON matches(game, at);
-- Một dòng cho mỗi tài khoản trong một ván KHÔNG bỏ dở: thứ hạng + điểm ván d (−1…+1, null = không xếp hạng / bàn < 2 tài khoản).
-- Trọng số và credit KHÔNG lưu — tính lúc đọc từ dur nên đổi công thức là áp dụng cho cả lịch sử.
CREATE TABLE IF NOT EXISTS mp (mid INTEGER NOT NULL, acct TEXT NOT NULL, at INTEGER NOT NULL, day INTEGER NOT NULL, game TEXT NOT NULL,
  dur INTEGER NOT NULL, rank INTEGER, d REAL);
CREATE INDEX IF NOT EXISTS mp_acct ON mp(acct, at);
CREATE INDEX IF NOT EXISTS mp_at ON mp(at);
CREATE INDEX IF NOT EXISTS mp_mid ON mp(mid);
CREATE TABLE IF NOT EXISTS wallet (acct TEXT PRIMARY KEY, owned TEXT NOT NULL, eq TEXT NOT NULL, spent INTEGER NOT NULL, bag TEXT NOT NULL DEFAULT '{}');
CREATE TABLE IF NOT EXISTS achievements (acct TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (acct, id));
CREATE TABLE IF NOT EXISTS ach_prog (acct TEXT NOT NULL, k TEXT NOT NULL, v INTEGER NOT NULL, PRIMARY KEY (acct, k));
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`;

// Chạy fn trong một giao dịch SQLite.
// - Cloudflare Durable Object SQLite: dùng db.transactionSync(fn) (không được gọi BEGIN/COMMIT trực tiếp).
// - Node node:sqlite: dùng BEGIN IMMEDIATE để giữ quyền ghi ngay từ đầu, tránh hai tiến trình ghi đè nhau.
export function tx(db, fn) {
  if (typeof db.transactionSync === 'function') return db.transactionSync(fn);
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}
