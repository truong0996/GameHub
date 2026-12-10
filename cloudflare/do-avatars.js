// Ảnh đại diện lưu trong SQLite của Durable Object (bảng avatars) — cùng giao diện với hub/avatars.js.
// Không cần R2 (không cần gắn thẻ thanh toán trên Cloudflare Free); mỗi ảnh ≤ 96KB, trình duyệt và Cloudflare Edge cache mãi theo ?v=<hash>.
import crypto from 'node:crypto';

export const AVATAR_MAX = 96 * 1024;
const TYPES = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const ID_RE = /^[0-9a-f]{6,32}$/;

function kindOf(b) {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.length > 8 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a) return 'png';
  if (b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}
const verOf = buf => crypto.createHash('sha1').update(buf).digest('hex').slice(0, 10);

export function createDoAvatars(db) {
  db.exec('CREATE TABLE IF NOT EXISTS avatars (id TEXT PRIMARY KEY, ext TEXT NOT NULL, v TEXT NOT NULL, data BLOB NOT NULL)');
  const q = {
    meta: db.prepare('SELECT id, ext, v FROM avatars'),
    get: db.prepare('SELECT ext, v, data FROM avatars WHERE id = ?'),
    put: db.prepare('INSERT INTO avatars (id, ext, v, data) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET ext = excluded.ext, v = excluded.v, data = excluded.data'),
    del: db.prepare('DELETE FROM avatars WHERE id = ?'),
  };

  const index = new Map(); // id tài khoản → { ext, v }
  function reload() {
    index.clear();
    for (const r of q.meta.all()) {
      if (ID_RE.test(r.id) && TYPES[r.ext]) index.set(r.id, { ext: r.ext, v: r.v });
    }
  }
  reload();

  return {
    reload,
    url(id) {
      const a = id && index.get(id);
      return a ? `/avatar/${id}?v=${a.v}` : null;
    },
    set(id, data) {
      if (!ID_RE.test(String(id))) throw new Error('Tài khoản không hợp lệ');
      if (!data) { q.del.run(id); index.delete(id); return null; }
      const b64 = String(data).replace(/^data:image\/[a-z]+;base64,/, '');
      if (b64.length > AVATAR_MAX * 1.4) throw new Error('Ảnh quá lớn');
      const buf = Buffer.from(b64, 'base64');
      if (buf.length > AVATAR_MAX) throw new Error('Ảnh quá lớn');
      const ext = kindOf(buf);
      if (!ext) throw new Error('Chỉ nhận ảnh JPEG, PNG hoặc WebP');
      const v = verOf(buf);
      q.put.run(id, ext, v, new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
      index.set(id, { ext, v });
      return this.url(id);
    },
    // Nhập trực tiếp ảnh khi migrate từ Azure (đã là Buffer hợp lệ).
    importRaw(id, buf) {
      if (!ID_RE.test(String(id)) || !buf || !buf.length || buf.length > AVATAR_MAX) return false;
      const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
      const ext = kindOf(b);
      if (!ext) return false;
      const v = verOf(b);
      q.put.run(id, ext, v, new Uint8Array(b.buffer, b.byteOffset, b.byteLength));
      index.set(id, { ext, v });
      return true;
    },
    refresh() {},
    read(id) {
      if (!ID_RE.test(String(id))) return null;
      const r = q.get.get(id);
      if (!r || !TYPES[r.ext]) return null;
      const buf = r.data instanceof Uint8Array ? r.data : new Uint8Array(r.data);
      return { buf, type: TYPES[r.ext], v: r.v };
    },
  };
}
