// Chuyển toàn bộ dữ liệu từ hub.db + avatars/ (tải từ Azure hoặc local data/) lên Cloudflare HubDO.
// Cách dùng:
//   MIGRATE_SECRET=<bí mật> node cloudflare/migrate-data.mjs <thư mục data> <URL Cloudflare Worker>
// Ví dụ:
//   MIGRATE_SECRET=xxx node cloudflare/migrate-data.mjs ./tmp-azure-data https://celestials-hub.<subdomain>.workers.dev
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const [dataDir, targetUrl] = process.argv.slice(2);
const secret = process.env.MIGRATE_SECRET;
if (!dataDir || !targetUrl || !secret) {
  console.error('Cách dùng: MIGRATE_SECRET=<bí mật> node cloudflare/migrate-data.mjs <dataDir> <workerUrl>');
  process.exit(1);
}

const dbPath = path.join(path.resolve(dataDir), 'hub.db');
if (!fs.existsSync(dbPath)) {
  console.error('Không tìm thấy file:', dbPath);
  process.exit(1);
}

const db = new DatabaseSync(dbPath, { readOnly: true });
const tables = ['users', 'tokens', 'fails', 'matches', 'mp', 'wallet', 'achievements', 'ach_prog', 'meta'];
const existing = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name));
const payload = { clear: true };
for (const t of tables) {
  payload[t] = existing.has(t) ? db.prepare(`SELECT * FROM ${t}`).all() : [];
}
db.close();

// Đọc toàn bộ ảnh đại diện trong <dataDir>/avatars/
const avDir = path.join(path.resolve(dataDir), 'avatars');
payload.avatars = [];
if (fs.existsSync(avDir)) {
  for (const f of fs.readdirSync(avDir)) {
    const m = /^([0-9a-f]{6,32})\.(jpg|png|webp)$/i.exec(f);
    if (!m) continue;
    const buf = fs.readFileSync(path.join(avDir, f));
    payload.avatars.push({ id: m[1], data: buf.toString('base64') });
  }
}

console.log('Chuẩn bị chuyển:', Object.fromEntries(
  [...tables, 'avatars'].map(k => [k, payload[k].length])
));

const endpoint = targetUrl.replace(/\/+$/, '') + '/api/_admin/migrate';
const res = await fetch(endpoint, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${secret}`,
  },
  body: JSON.stringify(payload),
});
const text = await res.text();
if (!res.ok) {
  console.error(`Migrate thất bại (HTTP ${res.status}):`, text);
  process.exit(1);
}
console.log('Migrate thành công:', text);
