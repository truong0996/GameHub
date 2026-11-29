// Kiểm tra animation chạy mãi (infinite) chỉ dùng thuộc tính GPU compositor xử lý được:
// transform / translate / rotate / scale / opacity, và filter màu (hue-rotate, brightness... — không blur/drop-shadow).
// Chỉ MỘT animation lặp mãi animate thứ khác (box-shadow, background-position, width, top, biến --x, stroke...) là trình duyệt
// phải tính style + vẽ lại trên main thread 60 lần/giây, kéo theo cập nhật mọi animation khác trên trang → máy yếu tụt FPS.
//   node tools/csscheck.js            (thoát mã 1 nếu có vi phạm — chạy trong CI)
// Đọc tĩnh, nhanh: @keyframes ở bất kỳ file CSS nào, dùng ở bất kỳ file CSS/JS nào (animation:, animation-name: kèm
// animation-iteration-count: infinite trong cùng khối, hay chuỗi style trong JS). Phần chạy thật trên Chrome: tools/perf.js.
// Kỹ thuật thay thế: xem "Animations" trong CLAUDE.md (bóng tĩnh trên lớp riêng + opacity, viền xoay bằng transform,
// gradient trượt bằng lớp con translateX, thanh đếm giờ bằng translateX thay cho width).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
// Ngoại lệ có chủ đích: chỉ chạy trong bảng cửa hàng (ô xem trước lớn; lưới chỉ chạy món đang rê chuột) và bị dừng
// trong ván (#game-root ... animation-play-state: paused / animation: none) — xem public/shop.css.
const ALLOW = new Set(['lk-ang', 'lk-slide', 'lk-flame', 'lk-fire-bub', 'lk-gal-glow', 'lk-fire-glow', 'lk-gold-glow',
  'lk-fire-up', 'lk-dc-drift', 'lk-dc-nebula', 'lk-dc-prism', 'lk-dc-cosmos', 'lk-ez-slide']);
const GPU = new Set(['transform', 'translate', 'rotate', 'scale', 'opacity', 'offset', 'animation-timing-function']);

const dirs = ['public', ...fs.readdirSync(path.join(ROOT, 'games')).map(d => `games/${d}`)].filter(d => fs.statSync(path.join(ROOT, d)).isDirectory());
const list = ext => dirs.flatMap(d => fs.readdirSync(path.join(ROOT, d)).filter(f => f.endsWith(ext)).map(f => `${d}/${f}`));
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const cssFiles = list('.css'), jsFiles = list('.js');
const noComments = s => s.replace(/\/\*[\s\S]*?\*\//g, '');

// 1) Mọi @keyframes animate thuộc tính ngoài GPU (gộp tất cả file — keyframes khai ở file này có thể được dùng ở file khác)
const badKf = new Map();                                  // tên → { file, props }
for (const f of cssFiles) {
  const css = noComments(read(f));
  for (const m of css.matchAll(/@keyframes\s+([\w-]+)\s*\{/g)) {
    let i = m.index + m[0].length, depth = 1;
    const start = i;
    while (depth && i < css.length) { if (css[i] === '{') depth++; else if (css[i] === '}') depth--; i++; }
    const body = css.slice(start, i - 1).replace(/\{/g, ';');
    const decls = [...body.matchAll(/(?:^|;)\s*([\w-]+)\s*:\s*([^;]*)/g)].map(d => [d[1], d[2]]);
    const props = [...new Set(decls.filter(([p, v]) => !GPU.has(p) && !(p === 'filter' && !/blur|drop-shadow/.test(v))).map(([p]) => p))];
    if (props.length && !ALLOW.has(m[1])) badKf.set(m[1], { file: f, props });
  }
}

// 2) Chỗ dùng chạy mãi: khối CSS (giữa { }) có tên animation + "infinite"; hoặc dòng JS đặt animation có tên + "infinite"
const found = new Map();                                  // tên → [vị trí dùng]
const hit = (name, where) => { if (!found.has(name)) found.set(name, []); found.get(name).push(where); };
const names = [...badKf.keys()];
const word = n => new RegExp(String.raw`(^|[^\w-])${n}([^\w-]|$)`);
for (const f of cssFiles) {
  const css = noComments(read(f)).replace(/@keyframes\s+[\w-]+\s*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, '');
  for (const b of css.matchAll(/\{([^{}]*)\}/g)) {
    const body = b[1];
    if (!/\binfinite\b/.test(body) || !/animation/.test(body)) continue;
    const anim = [...body.matchAll(/animation(?:-name)?\s*:\s*([^;]*)/g)].map(a => a[1]).join(',');
    for (const n of names) if (word(n).test(anim)) hit(n, `${f}:${css.slice(0, b.index).split('\n').length}`);
  }
}
for (const f of jsFiles) {
  read(f).split('\n').forEach((line, i) => {
    if (!/animation/i.test(line) || !/infinite|Infinity/.test(line)) return;
    for (const n of names) if (word(n).test(line)) hit(n, `${f}:${i + 1}`);
  });
}

let bad = 0;
for (const [n, uses] of found) {
  const k = badKf.get(n);
  console.log(`✗ @keyframes ${n} (${k.file}) animate ${k.props.join(', ')} — không chạy trên GPU — nhưng được dùng chạy mãi ở ${[...new Set(uses)].join(', ')}`);
  bad++;
}
console.log(bad ? `\n${bad} animation chạy mãi không chạy trên GPU — đổi sang transform/opacity (xem CLAUDE.md "Animations").`
  : `✓ ${cssFiles.length} file CSS + ${jsFiles.length} file JS: animation chạy mãi đều chạy trên GPU.`);
process.exit(bad ? 1 : 0);
