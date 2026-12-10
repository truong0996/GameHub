// Lớp bọc đồng bộ cho SQLite trong Cloudflare Durable Object (ctx.storage.sql),
// mô phỏng đúng tập con API của node:sqlite (DatabaseSync) mà hub/* đang dùng.
// Hỗ trợ: db.exec(), db.prepare(sql).get/all/run(), tham số đặt tên (:name), và db.transactionSync(fn).

// Đổi tham số đặt tên (:name) thành dấu ? (bỏ qua chuỗi trong dấu nháy đơn '...').
function compileSql(sql) {
  const names = [];
  let out = '', inStr = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (inStr) {
      out += ch;
      if (ch === "'") {
        if (sql[i + 1] === "'") { out += "'"; i++; }
        else inStr = false;
      }
      continue;
    }
    if (ch === "'") { inStr = true; out += ch; continue; }
    if (ch === ':' && /[A-Za-z_]/.test(sql[i + 1] || '')) {
      let j = i + 1;
      while (j < sql.length && /\w/.test(sql[j])) j++;
      names.push(sql.slice(i + 1, j));
      out += '?';
      i = j - 1;
      continue;
    }
    out += ch;
  }
  return { compiled: out, names, isInsert: /^\s*INSERT\b/i.test(out) };
}

export function createDoDb(storage) {
  const sql = storage.sql;

  function exec(query, ...params) {
    return sql.exec(query, ...params);
  }

  function prepare(rawSql) {
    const { compiled, names, isInsert } = compileSql(rawSql);
    const bindArgs = args => {
      if (names.length && args.length === 1 && args[0] && typeof args[0] === 'object' && !(args[0] instanceof Uint8Array)) {
        const obj = args[0];
        return names.map(k => (obj[k] === undefined ? null : obj[k]));
      }
      return args.map(v => (v === undefined ? null : v));
    };
    return {
      setAllowUnknownNamedParameters() {},
      get(...args) {
        const cur = sql.exec(compiled, ...bindArgs(args));
        for (const row of cur) return row;
        return undefined;
      },
      all(...args) {
        return sql.exec(compiled, ...bindArgs(args)).toArray();
      },
      run(...args) {
        const cur = sql.exec(compiled, ...bindArgs(args));
        const changes = cur.rowsWritten;
        const lastInsertRowid = isInsert ? Number(sql.exec('SELECT last_insert_rowid() AS id').one().id) : 0;
        return { changes, lastInsertRowid };
      },
    };
  }

  return {
    exec,
    prepare,
    transactionSync(fn) {
      return storage.transactionSync(fn);
    },
  };
}
