/**
 * The program a SQL query runs in: a separate process, because a runaway query stays inside one
 * native SQLite call that nothing in-process can interrupt.
 *
 * It is one self-contained string passed with `-e`, so it works from `dist`, from TypeScript
 * sources and inside the Bun-compiled binary without a file to locate. It must not contain
 * backticks or template placeholders.
 *
 * stdin: a JSON header line, then one JSON array per row. A line with only a number says which table
 * the rows after it belong to. stdout: one JSON result.
 */
export const SQL_CHILD_SOURCE = String.raw`
const { Worker } = process.getBuiltinModule('node:worker_threads');
let header = null, inserts = null, at = 0, db = null, pending = '';

function fail(message) {
  process.stdout.write(JSON.stringify({ error: message }), () => process.exit(0));
}
function encode(v) {
  if (typeof v === 'bigint') {
    const n = Number(v);
    return Number.isSafeInteger(n) ? n : String(v);
  }
  if (typeof v === 'number' && !Number.isFinite(v)) return Number.isNaN(v) ? null : String(v);
  if (v instanceof Uint8Array) return '<bytes:' + v.byteLength + '>';
  return v;
}
function decode(v, type) {
  if (v !== null && typeof v === 'object') {
    if ('i' in v) return BigInt(v.i);
    if ('f' in v) return Number(v.f);
    return Buffer.from(v.b, 'base64');
  }
  return typeof v === 'number' && type !== 'REAL' && Number.isInteger(v) ? BigInt(v) : v;
}
function quote(name) {
  return '"' + name.replace(/"/g, '""') + '"';
}
function open(line) {
  header = JSON.parse(line);
  // Outlives a dead parent and enforces the memory limit while SQLite blocks this thread.
  new Worker(
    'const { limit, ms } = require("node:worker_threads").workerData;' +
    'const die = () => process.kill(process.pid, "SIGKILL");' +
    'setTimeout(die, ms);' +
    'setInterval(() => { if (process.memoryUsage.rss() > limit) die(); }, 25);',
    { eval: true, workerData: { limit: header.maxMemoryBytes, ms: header.timeoutMs + 2000 } }
  ).unref();
  const sqlite = process.getBuiltinModule('node:sqlite');
  if (!sqlite || !sqlite.StatementSync.prototype.setReturnArrays) {
    throw new Error('SQL needs Node.js 22.16 or newer.');
  }
  db = new sqlite.DatabaseSync(':memory:', { enableDoubleQuotedStringLiterals: false });
  db.exec('PRAGMA temp_store = MEMORY; PRAGMA trusted_schema = OFF');
  for (const t of header.tables) {
    db.exec('CREATE TABLE ' + quote(t.name) + ' (' + t.columns.map((c) => quote(c.name) + ' ' + c.type).join(', ') + ')');
  }
  db.exec('BEGIN');
  if (header.blankRows) {
    db.prepare(
      'INSERT INTO data WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) SELECT NULL FROM n'
    ).run(header.blankRows);
  }
  inserts = header.tables.map((t) =>
    db.prepare('INSERT INTO ' + quote(t.name) + ' VALUES (' + t.columns.map(() => '?').join(',') + ')')
  );
}
function onLine(line) {
  if (!header) return open(line);
  const row = JSON.parse(line);
  if (typeof row === 'number') {
    at = row;
    return;
  }
  const types = header.tables[at].columns;
  inserts[at].run(...row.map((v, i) => decode(v, types[i].type)));
}
function run() {
  db.exec('COMMIT');
  db.exec('PRAGMA query_only = ON');
  const statement = db.prepare(header.sql);
  statement.setReadBigInts(true);
  statement.setReturnArrays(true);
  const columns = statement.columns().map((c) => c.name);
  const rows = [];
  let bytes = 0, total = 0, stopAt = 0, complete = true;
  for (const row of statement.iterate()) {
    total++;
    if (!stopAt) {
      const text = JSON.stringify(Array.from(row, encode));
      bytes += text.length;
      if (rows.length < header.maxRows && bytes <= header.maxResultBytes) {
        rows.push(text);
        continue;
      }
      if (rows.length === 0) throw new Error('A single result row is too large to return.');
      // Enough rows to show. Keep counting briefly so the total is exact when it can be.
      stopAt = Date.now() + 1000;
    } else if (total % 1000 === 0 && Date.now() > stopAt) {
      complete = false;
      break;
    }
  }
  const out = '{"columns":' + JSON.stringify(columns) + ',"total":' + (complete ? total : null) +
    ',"rows":[' + rows.join(',') + ']}';
  process.stdout.write(out, () => process.exit(0));
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  try {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop();
    for (const line of lines) onLine(line);
  } catch (err) {
    process.stdin.destroy();
    fail(err.message);
  }
});
process.stdin.on('end', () => {
  try {
    run();
  } catch (err) {
    fail(err.message);
  }
});
`
