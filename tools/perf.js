// Đo hiệu năng giao diện bằng Chrome headless thật (CDP qua WebSocket có sẵn của Node 22 — không cần cài gói nào).
//   HUB_DATA=<dir> HUB_WORKERS=1 PORT=3100 node server.js &      (server riêng cho bài đo, dữ liệu tạm)
//   node tools/perf.js 3100 <dir>                                  (CHROME=<đường dẫn> nếu không tự tìm được Chrome/Edge)
// Dựng tài khoản giả mặc trọn từng bộ sưu tập (khung ảnh, hiệu ứng tên, khung chat, lưng bài, xúc xắc, giá vẽ, mũ, danh hiệu)
// rồi đo: trang chủ, phòng chờ (7 người + chat mở) và từng game (người mặc đồ ngồi bàn, mình xem). Hỏng (mã thoát 1) khi:
//   • có animation đang chạy KHÔNG chạy được trên GPU (animate thứ khác ngoài transform/opacity/filter màu) — bắt cả keyframes
//     khai báo ở file khác, animation gắn bằng JS/style="", animation-iteration-count tách riêng mà tools/csscheck.js đọc tĩnh không thấy;
//   • trang chủ / phòng chờ lúc rảnh vẫn bắt main thread làm việc (tính style > MAX_RECALC lần/giây hoặc bận > MAX_BUSY%):
//     dấu hiệu vòng lặp setInterval/requestAnimationFrame ghi DOM hay animation không-GPU.
// Trong ván (bot đang đánh) chỉ in % bận để theo dõi, không chặn — số đo phụ thuộc diễn biến ván và tốc độ máy CI.
// Ngoại lệ có chủ đích: bảng cửa hàng (#modal .shop) — xem ALLOW trong tools/csscheck.js.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { COLLECTIONS, ITEMS, WEAR } from '../public/shop-data.js';
import { TITLES } from '../public/achievements-data.js';

const PORT = +(process.argv[2] || 3100), DATA = process.argv[3] || process.env.HUB_DATA;
const BASE = `http://127.0.0.1:${PORT}/`, WS = `ws://127.0.0.1:${PORT}/ws`;
const MAX_RECALC = 4, MAX_BUSY = 15;          // trang chủ / phòng chờ lúc rảnh (máy dev ~2%; chừa chỗ cho máy CI chậm)
if (!DATA) { console.error('Cần thư mục dữ liệu của server (HUB_DATA) để mặc đồ cho tài khoản thử: node tools/perf.js <port> <dir>'); process.exit(2); }
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- tài khoản mặc đồ ----------
async function wsClient(room) {
  const ws = new WebSocket(WS + (room ? '?room=' + room : ''));
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('Không kết nối được ' + WS)); });
  let seq = 0; const wait = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.t === 'res' && wait.has(m.id)) { wait.get(m.id)(m); wait.delete(m.id); } };
  ws.req = (t, data = {}) => new Promise(r => { const id = ++seq; wait.set(id, r); ws.send(JSON.stringify({ id, t, ...data })); });
  return ws;
}
async function account(name) {
  const ws = await wsClient();
  let r = await ws.req('register', { name, pin: '2468' });
  if (!r.ok) r = await ws.req('login', { name, pin: '2468' });
  ws.close();
  if (!r.ok) throw new Error(`Không tạo được tài khoản ${name}: ${r.err}`);
  return { name, token: r.token, id: r.user.id };
}
// Ghi thẳng ví vào hub.db (server chưa đọc ví các tài khoản này nên không có bộ nhớ tạm cũ).
function equip(accts) {
  const db = new DatabaseSync(path.join(DATA, 'hub.db'));
  const fancy = TITLES.filter(t => t.fx).sort((a, b) => 'lerc'.indexOf(a.rar) - 'lerc'.indexOf(b.rar));
  accts.forEach((a, i) => {
    const eq = {};
    for (const it of ITEMS) if (it.col === a.col && WEAR.includes(it.slot) && !eq[it.slot]) eq[it.slot] = it.id;
    eq.title = fancy[i % fancy.length].id;
    db.prepare("INSERT INTO wallet (acct, owned, eq, spent, bag) VALUES (?, ?, ?, 0, '{}') ON CONFLICT(acct) DO UPDATE SET owned = excluded.owned, eq = excluded.eq")
      .run(a.id, JSON.stringify(Object.values(eq)), JSON.stringify(eq));
  });
  db.close();
}

// ---------- Chrome qua CDP ----------
function chromePath() {
  if (process.env.CHROME) return process.env.CHROME;
  const c = process.platform === 'win32'
    ? ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe']
    : process.platform === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
      : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  const p = c.find(f => fs.existsSync(f));
  if (!p) throw new Error('Không tìm thấy Chrome/Edge — đặt biến CHROME=<đường dẫn>');
  return p;
}
async function launch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-perf-'));
  const proc = spawn(chromePath(), ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${dir}`, '--no-first-run',
    '--no-default-browser-check', '--window-size=1600,900', ...(process.env.CI ? ['--no-sandbox'] : []), '--autoplay-policy=no-user-gesture-required', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const url = await new Promise((ok, no) => {
    let buf = '';
    proc.stderr.on('data', d => { buf += d; const m = buf.match(/DevTools listening on (ws:\/\/\S+)/); if (m) ok(m[1]); });
    proc.on('exit', c => no(new Error('Chrome thoát sớm (mã ' + c + ')\n' + buf)));
    setTimeout(() => no(new Error('Chrome không mở cổng DevTools\n' + buf)), 20000);
  });
  const ws = new WebSocket(url);
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
  let seq = 0; const wait = new Map(), on = new Map();
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id && wait.has(m.id)) { const [ok, no] = wait.get(m.id); wait.delete(m.id); m.error ? no(new Error(m.error.message)) : ok(m.result); }
    else if (m.method && on.has(m.method)) on.get(m.method)(m.params);
  };
  const send = (method, params = {}, sessionId) => new Promise((ok, no) => { const id = ++seq; wait.set(id, [ok, no]); ws.send(JSON.stringify({ id, method, params, sessionId })); });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const S = (m, p) => send(m, p, sessionId);
  await S('Page.enable'); await S('Runtime.enable'); await S('Performance.enable');
  await S('Emulation.setFocusEmulationEnabled', { enabled: true });   // trang luôn được coi là đang hiển thị (không bị hãm như tab nền)
  const evaluate = async expr => {
    const r = await S('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('Lỗi JS trong trang: ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text));
    return r.result.value;
  };
  const errors = [];
  on.set('Runtime.exceptionThrown', p => errors.push(p.exceptionDetails.exception ? p.exceptionDetails.exception.description : p.exceptionDetails.text));
  const go = async u => { await S('Page.navigate', { url: u }); for (let i = 0; i < 100; i++) { await sleep(100); if (await evaluate('document.readyState') === 'complete') return; } };
  const metrics = async () => Object.fromEntries((await S('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
  return { S, evaluate, go, metrics, errors, close: () => { try { ws.close(); } catch {} proc.kill(); setTimeout(() => fs.rmSync(dir, { recursive: true, force: true }), 500); } };
}

// Animation đang chạy mà animate thuộc tính ngoài transform/opacity/filter màu (đọc keyframes thật của từng animation).
const AUDIT = `(() => {
  const OK = new Set(['transform', 'opacity', 'translate', 'rotate', 'scale', 'offset', 'easing', 'composite', 'computedOffset']);
  const camel = s => s.replace(/-([a-z])/g, (m, c) => c.toUpperCase());
  const KF = {};
  const walk = rs => { for (const r of rs) { if (r instanceof CSSKeyframesRule) { const p = (KF[r.name] ||= []); for (const k of r.cssRules) for (let i = 0; i < k.style.length; i++) p.push([k.style[i], k.style.getPropertyValue(k.style[i])]); } else if (r.cssRules) walk(r.cssRules); } };
  for (const sh of document.styleSheets) { try { walk(sh.cssRules); } catch {} }
  const bad = {};
  for (const a of document.getAnimations()) {
    if (a.playState !== 'running' || a instanceof CSSTransition) continue;
    const t = a.effect && a.effect.target; if (!t || !t.isConnected) continue;
    if (t.closest('#modal .shop')) continue;                                  // ngoại lệ: bảng cửa hàng
    const r = t.getBoundingClientRect(); if (!r.width || !r.height) continue;
    const decl = KF[a.animationName] || a.effect.getKeyframes().flatMap(k => Object.entries(k));
    const props = [...new Set(decl.filter(([p, v]) => !OK.has(p) && !OK.has(camel(p)) && !((p === 'filter') && !/blur|drop-shadow/.test(v))).map(([p]) => p))];
    if (!props.length) continue;
    const k = (a.animationName || 'JS animation') + ' [' + props.join(',') + '] @ ' + (t.id ? '#' + t.id : t.tagName.toLowerCase()) + [...t.classList].slice(0, 3).map(c => '.' + c).join('') + (a.effect.pseudoElement || '');
    bad[k] = (bad[k] || 0) + 1;
  }
  return Object.entries(bad).map(([k, n]) => n + '× ' + k);
})()`;

async function measure(B, ms = 3000) {
  const m0 = await B.metrics(), t0 = Date.now();
  await sleep(ms);
  const m1 = await B.metrics(), s = (Date.now() - t0) / 1000;
  return { busy: 100 * (m1.TaskDuration - m0.TaskDuration) / s, recalc: (m1.RecalcStyleCount - m0.RecalcStyleCount) / s, layout: (m1.LayoutCount - m0.LayoutCount) / s, bad: await B.evaluate(AUDIT) };
}

// Cảnh lúc rảnh: hiệu ứng ngồi xuống / tin chat mới còn chạy vài giây → đo tối đa 3 lần, lấy lần nhẹ nhất.
async function settled(B) {
  let best;
  for (let k = 0; k < 3; k++) {
    const r = await measure(B);
    if (!best || r.busy + 5 * r.recalc < best.busy + 5 * best.recalc) best = r;
    if (best.recalc <= MAX_RECALC && best.busy <= MAX_BUSY) break;
  }
  return best;
}

// ---------- chạy ----------
const fails = [];
const report = (label, r, strict) => {
  const line = `${label.padEnd(26)} bận ${r.busy.toFixed(1).padStart(5)}%  tính style ${r.recalc.toFixed(1).padStart(5)}/s  layout ${r.layout.toFixed(1).padStart(5)}/s`;
  const why = [];
  if (r.bad.length) why.push('animation không chạy trên GPU:\n      ' + r.bad.join('\n      '));
  if (strict && r.recalc > MAX_RECALC) why.push(`lúc rảnh vẫn tính style ${r.recalc.toFixed(1)} lần/giây (tối đa ${MAX_RECALC}) — có vòng lặp/animation bắt main thread chạy mỗi khung hình`);
  if (strict && r.busy > MAX_BUSY) why.push(`lúc rảnh main thread bận ${r.busy.toFixed(1)}% (tối đa ${MAX_BUSY}%)`);
  console.log((why.length ? '✗ ' : '✓ ') + line + (why.length ? '\n    ' + why.join('\n    ') : ''));
  if (why.length) fails.push(label);
};

const hostWs = await wsClient();
const hello = await hostWs.req('hello');
const games = hello.catalog.filter(g => !g.id.startsWith('_'));
const accts = [];
for (const c of COLLECTIONS) accts.push({ ...(await account('perf' + c.id)), col: c.id });
equip(accts);
const host = await account('perfhost');
await hostWs.req('auth', { token: host.token });

const B = await launch();
try {
  // Trang chủ: người xem mặc bộ đầu tiên
  await B.go(BASE);
  await B.evaluate(`localStorage.setItem('hub_token', ${JSON.stringify(accts[0].token)}); localStorage.setItem('hub_name', ${JSON.stringify(accts[0].name)})`);
  await B.go(BASE);
  await sleep(2500);
  report('Trang chủ', await settled(B), true);

  // Phòng chờ: chủ phòng (WS) tạo phòng, 6 người mặc đồ ngồi + chat, trình duyệt vào xem với panel chat mở
  const made = await hostWs.req('create', { name: host.name });
  if (!made.ok) throw new Error('Không tạo được phòng: ' + made.err);
  const code = made.code || (made.room && made.room.code);
  const players = [];
  for (const a of accts.slice(1)) {
    const ws = await wsClient(code);
    await ws.req('auth', { token: a.token });
    await ws.req('join', { code, name: a.name });
    players.push(ws);
  }
  await B.evaluate(`(() => { const i = document.querySelector('#in-code'); i.value = ${JSON.stringify(code)}; document.querySelector('#btn-join').click(); })()`);
  await sleep(1500);
  for (const [i, ws] of players.entries()) { await ws.req('sit', { seat: i }); await ws.req('chat', { text: 'Thử khung chat ' + accts[i + 1].col }); await sleep(450); }
  await B.evaluate(`document.querySelector('#chat-btn') && document.querySelector('#chat-btn').click()`);
  await sleep(2500);
  const worn = await B.evaluate(`document.querySelectorAll('.lk-fr, .lk-nx, .lk-ttl').length`);
  if (worn < accts.length) { console.log(`✗ Phòng chờ chỉ thấy ${worn} món đồ đang mặc — tài khoản thử không mặc được đồ, bài đo vô nghĩa`); fails.push('đồ mặc'); }
  report('Phòng chờ (+ chat mở)', await settled(B), true);
  await B.evaluate(`document.querySelector('#chat-btn') && document.querySelector('#chat-btn').click()`);

  // Từng game: người mặc đồ ngồi bàn, bot lấp chỗ trống; họ rời mạng → hub cho bot đánh thay sau 3s
  for (const g of games) {
    await hostWs.req('lobby');
    await hostWs.req('selectGame', { game: g.id });
    for (const [i, ws] of players.entries()) if (ws.readyState !== WebSocket.OPEN) {
      players[i] = await wsClient(code);
      await players[i].req('auth', { token: accts[i + 1].token });
      await players[i].req('join', { code, name: accts[i + 1].name });
    }
    for (const [i, ws] of players.entries()) if (i < g.maxPlayers - 1) await ws.req('sit', { seat: i });
    await hostWs.req('fillBots');
    const st = await hostWs.req('start');
    if (!st.ok) { console.log(`? ${g.name}: không bắt đầu được (${st.err})`); continue; }
    await sleep(1000);
    for (const ws of players) ws.close();
    await sleep(6000);
    const r = await measure(B);
    report(`${g.icon} ${g.name}`, r, false);
    if (r.busy > 40) console.log(`    (lưu ý: bận ${r.busy.toFixed(0)}% — cao hơn mức thường thấy, xem lại nếu lặp lại)`);
  }
  if (B.errors.length) { console.log('✗ Lỗi JS trong trang:\n    ' + [...new Set(B.errors)].slice(0, 10).join('\n    ')); fails.push('lỗi JS'); }
} finally {
  B.close(); hostWs.close();
}
console.log(fails.length ? `\n✗ ${fails.length} mục không đạt: ${fails.join(', ')}` : '\n✓ Hiệu năng giao diện đạt.');
process.exit(fails.length ? 1 : 0);
