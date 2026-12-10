// Cơ sở dữ liệu của hub: một file SQLite <data>/hub.db (node:sqlite có sẵn trong Node ≥ 22.13, không cần thư viện).
// Mọi tiến trình phòng (xem server.js — mỗi lõi CPU một tiến trình) mở chung file này: tài khoản, token đăng nhập,
// lịch sử ván, ví credit. Chế độ WAL cho nhiều tiến trình đọc song song với một người ghi.
// HUB_DB_WAL=0 → journal kiểu cũ (DELETE) cho ổ mạng (Azure Files/SMB không hỗ trợ bộ nhớ chung của WAL) — khi đó chỉ nên chạy 1 tiến trình.
//
// Lần đầu chạy: tự chuyển dữ liệu từ các file JSON của bản cũ (accounts.json, matches.jsonl, wallet.json) vào hub.db rồi xoá chúng.
// Sao lưu = chép hub.db (khi server đang tắt) hoặc dùng lệnh .backup của sqlite3.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA, tx } from './schema.js';
import { weightOf, insertMatch } from './stats.js';
import { creditOf } from './wallet.js';
import { COSMETIC, WEAR } from '../public/shop-data.js';
import { ACHIEVEMENT } from '../public/achievements-data.js';

export { SCHEMA, tx, insertMatch };

export const dbFile = dir => path.join(dir, 'hub.db');

// Mở hub.db (tạo nếu chưa có). readOnly: luồng tính báo cáo.
export function openDb(dir, { readOnly = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(dbFile(dir), { readOnly });
  db.exec('PRAGMA busy_timeout = 5000');
  if (!readOnly) {
    db.exec(`PRAGMA journal_mode = ${process.env.HUB_DB_WAL === '0' ? 'DELETE' : 'WAL'}`);
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec(SCHEMA);
    const cols = db.prepare('PRAGMA table_info(wallet)').all().map(c => c.name);
    if (!cols.includes('bag')) db.exec("ALTER TABLE wallet ADD COLUMN bag TEXT NOT NULL DEFAULT '{}'");
  }
  db.function('w', { deterministic: true }, dur => weightOf(dur));
  db.function('credit', { deterministic: true }, (dur, rank) => creditOf({ dur }, { acct: 1, rank }));
  return db;
}

// Chuyển dữ liệu từ file JSON cũ (chỉ khi bảng tương ứng còn trống) rồi xoá file đó. Gọi một lần lúc khởi động, trước khi tách tiến trình.
// File có dòng hỏng không nạp được thì đổi tên thành *.bad thay vì xoá, để còn xem lại.
export function migrateLegacy(db, dir) {
  const log = [];
  const done = (f, ok = true) => { if (ok) fs.rmSync(f); else fs.renameSync(f, f + '.bad'); };
  const empty = t => db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n === 0;

  const acc = path.join(dir, 'accounts.json');
  if (fs.existsSync(acc) && empty('users')) {
    const old = JSON.parse(fs.readFileSync(acc, 'utf8'));
    tx(db, () => {
      const u = db.prepare('INSERT OR IGNORE INTO users (id, name, nkey, salt, hash, at) VALUES (?, ?, ?, ?, ?, ?)');
      for (const x of Object.values(old.users || {})) u.run(x.id, x.name, x.name.normalize('NFC').toLowerCase(), x.salt, x.hash, x.at || 0);
      const t = db.prepare('INSERT OR IGNORE INTO tokens (h, id, at) VALUES (?, ?, ?)');
      for (const [h, x] of Object.entries(old.tokens || {})) t.run(h, x.id, x.at || 0);
    });
    done(acc);
    log.push(`${Object.keys(old.users || {}).length} tài khoản`);
  }

  const mfile = path.join(dir, 'matches.jsonl');
  if (fs.existsSync(mfile) && empty('matches')) {
    let n = 0, bad = 0;
    tx(db, () => {
      for (const line of fs.readFileSync(mfile, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try { insertMatch(db, JSON.parse(line)); n++; } catch { bad++; console.error('[db] bỏ qua dòng hỏng trong', mfile); }
      }
    });
    done(mfile, !bad);
    log.push(`${n} ván`);
  }

  const wfile = path.join(dir, 'wallet.json');
  if (fs.existsSync(wfile) && empty('wallet')) {
    const old = JSON.parse(fs.readFileSync(wfile, 'utf8'));
    tx(db, () => {
      const ins = db.prepare('INSERT INTO wallet (acct, owned, eq, spent) VALUES (?, ?, ?, ?)');
      for (const [acct, u] of Object.entries(old.users || {})) {
        // Làm sạch như bản cũ: bỏ món không còn bán, spent hỏng thì tính lại theo giá các món đang có.
        const owned = (Array.isArray(u.owned) ? u.owned : []).filter(id => COSMETIC(id));
        const eq = Object.fromEntries(Object.entries(u.eq || {}).filter(([s, id]) => WEAR.includes(s) && owned.includes(id)));
        const spent = Number.isFinite(u.spent) ? u.spent : owned.reduce((s, id) => s + ((COSMETIC(id) && COSMETIC(id).price) || 0), 0);
        ins.run(acct, JSON.stringify(owned), JSON.stringify(eq), spent);
      }
    });
    done(wfile);
    log.push(`${Object.keys(old.users || {}).length} ví`);
  }
  if (log.length) console.log(`   [db] đã chuyển dữ liệu cũ vào hub.db: ${log.join(', ')}`);
  migrateShopV2(db);
}

const SHOP_MIGRATION = 'shop_refund_v2';
// Chạy một lần khi triển khai bản mới: hoàn 100% xu đã tiêu (spent = 0) và xoá toàn bộ đồ cửa hàng đã mua để người chơi mua lại từ đầu.
export function migrateShopV2(db) {
  tx(db, () => {
    if (db.prepare('SELECT 1 FROM meta WHERE k = ?').get(SHOP_MIGRATION)) return;
    const rows = db.prepare('SELECT acct, owned, eq, spent, bag FROM wallet').all();
    const upd = db.prepare('UPDATE wallet SET owned = ?, eq = ?, spent = 0, bag = ? WHERE acct = ?');
    const achStmt = db.prepare('SELECT id FROM achievements WHERE acct = ?');
    let n = 0;
    for (const r of rows) {
      const achTitles = new Set();
      for (const a of achStmt.all(r.acct)) {
        const def = ACHIEVEMENT[a.id];
        if (def && def.title) achTitles.add(def.title.id);
      }
      let oldOwned = [], oldEq = {};
      try { oldOwned = JSON.parse(r.owned); } catch {}
      try { oldEq = JSON.parse(r.eq); } catch {}
      const prevOwned = Array.isArray(oldOwned) ? oldOwned : [];
      const nextOwned = [...new Set([...prevOwned.filter(id => achTitles.has(id)), ...achTitles])];
      const nextEq = oldEq && oldEq.title && achTitles.has(oldEq.title) ? { title: oldEq.title } : {};
      const changed = (r.spent || 0) !== 0 || JSON.stringify(nextOwned) !== JSON.stringify(prevOwned) ||
        JSON.stringify(nextEq) !== JSON.stringify(oldEq || {}) || (r.bag && r.bag !== '{}');
      if (changed) {
        upd.run(JSON.stringify(nextOwned), JSON.stringify(nextEq), '{}', r.acct);
        n++;
      }
    }
    db.prepare('INSERT INTO meta (k, v) VALUES (?, ?)').run(SHOP_MIGRATION, String(Date.now()));
    if (n) console.log(`   [db] đã hoàn 100% xu & xoá đồ cửa hàng cho ${n} tài khoản (${SHOP_MIGRATION})`);
  });
}
