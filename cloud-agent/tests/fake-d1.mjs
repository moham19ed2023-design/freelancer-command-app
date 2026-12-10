// Scriptable in-memory fake of the Cloudflare D1 binding API supporting
// the statement shapes D1Store issues (INSERT/UPSERT/SELECT/UPDATE/
// DELETE with equality + <= conditions, ORDER BY, LIMIT). Test-only:
// a real-D1 rehearsal remains the Phase-1/4 acceptance gate.
function parseConds(wherePart) {
  if (!wherePart) return [];
  return wherePart.split(" AND ").map((c) => c.trim()).filter(Boolean);
}
function condMatches(row, cond, args, state) {
  const m = cond.match(/^(\w+)\s*(<=|>=|=)\s*(.+)$/);
  if (!m) return true;
  const [, col, op, rhs] = m;
  let expected;
  if (rhs.trim() === "?") expected = args[state.i++];
  else expected = rhs.trim().replace(/^'([\s\S]*)'$/, "$1");
  const actual = row[col];
  if (op === "=") return String(actual) === String(expected);
  if (op === "<=") return String(actual) <= String(expected);
  if (op === ">=") return String(actual) >= String(expected);
  return true;
}
function applyConds(rows, wherePart, args) {
  const conds = parseConds(wherePart);
  return rows.filter((r) => {
    const state = { i: 0 }; // arg cursor resets per row
    return conds.every((c) => condMatches(r, c, args, state));
  });
}

export class FakeD1Stmt {
  constructor(fake, sql) {
    this.fake = fake;
    this.sql = sql.replace(/\s+/g, " ").trim();
    this.args = [];
  }
  bind(...args) { this.args = args; return this; }
  _keyFor(table, row) {
    if (table === "tool_permissions") return row.bridge_id + "|" + row.tool_name;
    if (table === "usage_counters") return row.user_id + "|" + row.day;
    if (table === "discovery_cache") return row.bridge_id;
    if (table === "events") return row.idempotency_key ? row.user_id + "|" + row.idempotency_key : row.id;
    return row.id;
  }
  async run() {
    const sql = this.sql;
    if (sql.startsWith("INSERT INTO")) {
      const table = sql.match(/INSERT INTO (\w+)/)[1];
      const cols = sql.match(/\(([^)]+)\)/)[1].split(",").map((s) => s.trim());
      const row = {};
      cols.forEach((c, i) => { row[c] = this.args[i]; });
      const store = this.fake.table(table);
      if (table === "agent_tasks") {
        for (const r of store.values()) {
          if (r.user_id === row.user_id && r.idempotency_key === row.idempotency_key) throw new Error("UNIQUE constraint failed: agent_tasks.user_id, agent_tasks.idempotency_key");
        }
      }
      if (table === "events" && row.idempotency_key) {
        for (const r of store.values()) {
          if (r.user_id === row.user_id && r.idempotency_key === row.idempotency_key) throw new Error("UNIQUE constraint failed: events.user_id, events.idempotency_key");
        }
      }
      const key = this._keyFor(table, row);
      if (store.has(key)) {
        const conflict = sql.match(/ON CONFLICT\([^)]+\) DO UPDATE SET (.+)$/);
        if (!conflict) throw new Error("UNIQUE constraint failed: " + table);
        const existing = store.get(key);
        for (const assign of conflict[1].split(",")) {
          const [col, expr] = assign.split("=").map((s) => s.trim());
          if (expr.startsWith("excluded.")) existing[col] = row[expr.slice("excluded.".length)];
          else if (expr.startsWith(col + "+excluded.")) existing[col] = (existing[col] || 0) + row[expr.slice((col + "+excluded.").length)];
        }
        return { meta: { changes: 1 } };
      }
      row._seq = this.fake.seq++;
      store.set(key, row);
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith("UPDATE")) {
      const table = sql.match(/UPDATE (\w+)/)[1];
      const setPart = sql.slice(sql.indexOf("SET") + 3, sql.indexOf(" WHERE"));
      const setCols = setPart.split(",").map((s) => s.split("=")[0].trim());
      const wherePart = sql.slice(sql.indexOf(" WHERE") + 7);
      const setArgs = this.args.slice(0, setCols.length);
      const whereArgs = this.args.slice(setCols.length);
      let changes = 0;
      for (const row of this.fake.table(table).values()) {
        if (applyConds([row], wherePart, whereArgs).length) {
          setCols.forEach((c, i) => { row[c] = setArgs[i]; });
          changes++;
        }
      }
      return { meta: { changes } };
    }
    if (sql.startsWith("DELETE FROM")) {
      const table = sql.match(/DELETE FROM (\w+)/)[1];
      const wherePart = sql.includes(" WHERE ") ? sql.slice(sql.indexOf(" WHERE") + 7) : "";
      const store = this.fake.table(table);
      let changes = 0;
      for (const [k, r] of [...store.entries()]) {
        if (applyConds([r], wherePart, this.args).length) { store.delete(k); changes++; }
      }
      return { meta: { changes } };
    }
    throw new Error("FakeD1: unsupported run SQL: " + sql);
  }
  _select() {
    const table = this.sql.match(/FROM (\w+)/)[1];
    let rows = [...this.fake.table(table).values()];
    const whereMatch = this.sql.match(/WHERE (.+?)( ORDER BY| LIMIT|$)/);
    let condArgCount = 0;
    if (whereMatch) {
      const conds = parseConds(whereMatch[1]);
      condArgCount = conds.filter((c) => c.includes("?")).length;
      rows = applyConds(rows, whereMatch[1], this.args);
    }
    const orderMatch = this.sql.match(/ORDER BY (.+?)( LIMIT|$)/);
    if (orderMatch) {
      const terms = orderMatch[1].split(",").map((t) => t.trim().split(/\s+/));
      rows.sort((a, b) => {
        for (const [col, dir] of terms) {
          const ka = col === "rowid" ? a._seq : a[col];
          const kb = col === "rowid" ? b._seq : b[col];
          const cmp = String(ka).localeCompare(String(kb));
          if (cmp !== 0) return String(dir).toUpperCase() === "DESC" ? -cmp : cmp;
        }
        return 0;
      });
    }
    if (/LIMIT \?/.test(this.sql)) {
      rows = rows.slice(0, this.args[condArgCount]);
    }
    return rows.map((r) => { const { _seq, ...rest } = r; return { ...rest }; });
  }
  async first() { return this._select()[0] || null; }
  async all() { return { results: this._select() }; }
}

export class FakeD1 {
  constructor() { this.tables = new Map(); this.seq = 0; }
  table(name) {
    if (!this.tables.has(name)) this.tables.set(name, new Map());
    return this.tables.get(name);
  }
  prepare(sql) { return new FakeD1Stmt(this, sql); }
  async batch(stmts) {
    const out = [];
    for (const s of stmts) out.push(await s.run());
    return out;
  }
}
