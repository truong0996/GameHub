// Bắt lỗi tập trung cho server: một lỗi lập trình (trong logic game, một tin nhắn lạ, một request dị dạng...) không được
// làm sập cả tiến trình — sập là mọi phòng đang chơi mất sạch (phòng chỉ nằm trong RAM).
//   logError(where, e)  ghi lỗi kèm stack ra console + <data>/crash.log (container không giữ log cũ sau khi khởi động lại).
//   isBug(e)            lỗi lập trình/hệ thống (TypeError, lỗi SQLite...) — khác lỗi chủ ý `new Error('câu tiếng Việt')` báo cho người chơi.
//   installProcessGuards()  lưới cuối: uncaughtException/unhandledRejection chỉ ghi log rồi chạy tiếp; lỗi dồn dập
//                       (> STORM_MAX trong STORM_MS) thì mới thoát để nền tảng (Azure/cluster) khởi động lại tiến trình sạch.
import fs from 'node:fs';
import path from 'node:path';

const LOG_MAX = 1024 * 1024;   // crash.log quá 1MB → đổi tên thành crash.log.1 (giữ 1 bản cũ)
const STORM_MS = 60000, STORM_MAX = 20;

let logFile = null, tag = '';
export function setLogFile(dir, who = '') {
  logFile = dir ? path.join(dir, 'crash.log') : null;
  tag = who ? `[${who}] ` : '';
}

export function logError(where, e) {
  const line = `${new Date().toISOString()} ${tag}${where}${e == null ? '' : ': ' + ((e && e.stack) || e)}`;
  console.error(line);
  if (!logFile) return;
  try {
    try { if (fs.statSync(logFile).size > LOG_MAX) fs.renameSync(logFile, logFile + '.1'); } catch {}
    fs.appendFileSync(logFile, line + '\n');
  } catch {}
}

// Lỗi chủ ý của hub/game là `Error` thường, message tiếng Việt, không có `code`. Còn lại (TypeError, RangeError, lỗi SQLite/hệ thống
// có `code`...) là lỗi lập trình — ghi log đầy đủ, người chơi chỉ thấy câu chung chung.
export const isBug = e => !(e instanceof Error) || e.constructor !== Error || e.code != null;
export const BUG_MSG = 'Máy chủ gặp lỗi khi xử lý — thử lại nhé';

let installed = false;
export function installProcessGuards() {
  if (installed) return;
  installed = true;
  const recent = [];
  const onFatal = kind => e => {
    logError(kind, e);
    const now = Date.now();
    recent.push(now);
    while (recent.length && now - recent[0] > STORM_MS) recent.shift();
    if (recent.length > STORM_MAX) {
      logError('guard', `${recent.length} lỗi không bắt được trong ${STORM_MS / 1000}s — thoát để khởi động lại sạch`);
      process.exit(1);
    }
  };
  process.on('uncaughtException', onFatal('uncaughtException'));
  process.on('unhandledRejection', onFatal('unhandledRejection'));
}
