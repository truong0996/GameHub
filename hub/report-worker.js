// Luồng nền tính bảng xếp hạng (GET /api/report) từ hub.db — truy vấn gộp có thể mất vài giây khi lịch sử rất dài,
// chạy ở đây để vòng lặp sự kiện của tiến trình phòng không bị chặn. Nhận { id, q }, trả { id, R } hoặc { id, err }.
import { parentPort, workerData } from 'node:worker_threads';
import { openDb } from './db.js';
import { createReportBuilder } from './report-core.js';

const { dir, gameInfo } = workerData;
const db = openDb(dir, { readOnly: true });
const build = createReportBuilder(db, gameInfo);

parentPort.on('message', ({ id, q: query }) => {
  try { parentPort.postMessage({ id, R: build(query) }); } catch (e) { parentPort.postMessage({ id, err: e.message }); }
});
