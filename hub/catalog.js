// Tiện ích thuần cho danh sách game (không dùng fs) — dùng chung giữa Node (hub/registry.js) và Cloudflare Workers.
const REQUIRED_MANIFEST = ['id', 'name', 'icon', 'minPlayers', 'maxPlayers'];
const REQUIRED_LOGIC = ['create', 'act', 'isOver'];

export function registerGame(games, dir, manifest, logic) {
  for (const k of REQUIRED_MANIFEST) if (manifest[k] == null) throw new Error(`games/${dir}/manifest.js thiếu "${k}"`);
  for (const k of REQUIRED_LOGIC) if (typeof logic[k] !== 'function') throw new Error(`games/${dir}/server.js thiếu hàm "${k}"`);
  if (logic.tickRate && typeof logic.tick !== 'function') throw new Error(`games/${dir}/server.js có tickRate nhưng thiếu tick()`);
  if (games.has(manifest.id)) throw new Error(`Trùng id game "${manifest.id}"`);
  if (!manifest.seats || manifest.seats.length < manifest.maxPlayers) throw new Error(`games/${dir}/manifest.js: seats phải có ${manifest.maxPlayers} phần tử`);
  games.set(manifest.id, { id: manifest.id, dir, manifest, logic });
}

export function defaultOpts(manifest) {
  const o = {};
  for (const opt of manifest.options || []) o[opt.key] = opt.default;
  return o;
}

// Thông tin game gửi cho client (dữ liệu thuần, không có hàm).
export function catalogEntry(g) {
  const m = g.manifest;
  return {
    id: m.id, dir: g.dir, name: m.name, icon: m.icon, tagline: m.tagline || '', description: m.description || '',
    minPlayers: m.minPlayers, maxPlayers: m.maxPlayers, seats: m.seats.slice(0, m.maxPlayers),
    options: m.options || [], tags: m.tags || [], realtime: !!g.logic.tickRate, turnMs: m.turnMs || 25000, order: m.order ?? 99,
  };
}
