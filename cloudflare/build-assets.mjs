// Chuẩn bị tệp tĩnh và danh sách game cho Cloudflare Workers (không cần npm install).
// - Chép public/ → cloudflare/dist-assets/
// - Chép games/<dir>/ (trừ thư mục "_" và mọi file/thư mục bắt đầu bằng "server") → cloudflare/dist-assets/games/<dir>/
// - Sinh cloudflare/games.gen.js (import tĩnh tất cả game) vì Workers không có fs.readdirSync lúc runtime.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const GAMES = path.join(ROOT, 'games');
const OUT_ASSETS = path.join(ROOT, 'cloudflare', 'dist-assets');
const OUT_GAMES = path.join(ROOT, 'cloudflare', 'games.gen.js');

function copyDir(src, dst, { skipServer = false } = {}) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    if (skipServer && /^server/i.test(ent.name)) continue; // tuyệt đối không lộ logic/từ khoá phía server
    const from = path.join(src, ent.name);
    const to = path.join(dst, ent.name);
    if (ent.isDirectory()) copyDir(from, to);
    else if (ent.isFile()) fs.copyFileSync(from, to);
  }
}

fs.rmSync(OUT_ASSETS, { recursive: true, force: true });
copyDir(PUBLIC, OUT_ASSETS);

const dirs = fs.readdirSync(GAMES).sort().filter(d => {
  if (d.startsWith('_')) return false;
  return fs.statSync(path.join(GAMES, d)).isDirectory();
});

for (const dir of dirs) {
  copyDir(path.join(GAMES, dir), path.join(OUT_ASSETS, 'games', dir), { skipServer: true });
}

// Sinh file import tĩnh các game (manifest.js + server.js).
const lines = [
  '// Tự động sinh bởi cloudflare/build-assets.mjs — không sửa tay.',
  "import { registerGame } from '../hub/catalog.js';",
];
dirs.forEach((dir, i) => {
  lines.push(`import m${i} from '../games/${dir}/manifest.js';`);
  lines.push(`import s${i} from '../games/${dir}/server.js';`);
});
lines.push('export function loadStaticGames() {');
lines.push('  const games = new Map();');
dirs.forEach((dir, i) => {
  lines.push(`  registerGame(games, ${JSON.stringify(dir)}, m${i}, s${i});`);
});
lines.push('  return games;');
lines.push('}');
fs.writeFileSync(OUT_GAMES, lines.join('\n') + '\n', 'utf8');

console.log(`[cloudflare] đã đóng gói ${dirs.length} game và tệp tĩnh vào cloudflare/dist-assets/`);
