'use strict';
// Для запуска тестов без нативной сборки better-sqlite3: подставляет совместимую обёртку над встроенным node:sqlite.
// На Windows-сборке (где better-sqlite3 установлен) подмена не используется.
const Module = require('node:module');
let real = true;
try { require.resolve('better-sqlite3'); } catch { real = false; }
if (!real) {
  const { DatabaseSync } = require('node:sqlite');
  class Database {
    constructor(file) { this.db = new DatabaseSync(file); this.depth = 0; }
    pragma(s) { this.db.exec('PRAGMA ' + s); }
    exec(sql) { this.db.exec(sql); }
    function(name, fn) { this.db.function(name, fn); }
    prepare(sql) {
      const st = this.db.prepare(sql);
      return {
        run: (...a) => { const r = st.run(...a); return { changes: r.changes, lastInsertRowid: r.lastInsertRowid }; },
        get: (...a) => st.get(...a),
        all: (...a) => st.all(...a),
      };
    }
    transaction(fn) {
      return (...args) => {
        if (this.depth > 0) return fn(...args);
        this.db.exec('BEGIN'); this.depth++;
        try { const r = fn(...args); this.db.exec('COMMIT'); return r; } catch (e) { this.db.exec('ROLLBACK'); throw e; } finally { this.depth--; }
      };
    }
    async backup(target) { this.db.exec(`VACUUM INTO '${String(target).replace(/'/g, "''")}'`); }
    close() { this.db.close(); }
  }
  const orig = Module._load;
  Module._load = function (request, ...rest) { return request === 'better-sqlite3' ? Database : orig.call(this, request, ...rest); };
}
