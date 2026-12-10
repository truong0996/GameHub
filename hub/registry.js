// Nạp các game từ thư mục games/. Mỗi game là 1 thư mục có manifest.js + server.js + client.js.
// Thư mục bắt đầu bằng "_" (vd _template) chỉ được nạp khi bật chế độ dev (HUB_DEV=1).
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { registerGame, defaultOpts, catalogEntry } from './catalog.js';

export { registerGame, defaultOpts, catalogEntry };

export async function loadGames(gamesDir, { dev = false } = {}) {
  const games = new Map();
  for (const dir of fs.readdirSync(gamesDir).sort()) {
    const base = path.join(gamesDir, dir);
    if (!fs.statSync(base).isDirectory()) continue;
    if (dir.startsWith('_') && !dev) continue;
    const imp = f => import(pathToFileURL(path.join(base, f)).href).then(m => m.default);
    registerGame(games, dir, await imp('manifest.js'), await imp('server.js'));
  }
  if (!games.size) throw new Error('Không tìm thấy game nào trong ' + gamesDir);
  return games;
}
