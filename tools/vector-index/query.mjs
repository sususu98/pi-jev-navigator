import { getApiKey, embedBatch, QUERY_PREFIX, openDb } from './lib.mjs';

function parseArgs(argv) {
  const args = argv.slice(2);
  let table = 'sessions';
  let k = 10;
  let project = null;
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--table') table = args[++i];
    else if (args[i] === '--k') k = parseInt(args[++i], 10);
    else if (args[i] === '--project') project = args[++i];
    else rest.push(args[i]);
  }
  const query = rest.join(' ');
  if (!query || !['memories', 'sessions'].includes(table)) {
    console.error('usage: node query.mjs [--table memories|sessions] [--k 10] [--project NAME] "<query>"');
    process.exit(2);
  }
  return { table, k, project, query };
}

const { table: tableName, k, project, query } = parseArgs(process.argv);
const apiKey = getApiKey();
const [vector] = await embedBatch([QUERY_PREFIX + query], apiKey);

const db = await openDb();
const table = await db.openTable(tableName);
let q = table.query().nearestTo(Array.from(vector)).limit(k);
if (project) {
  const col = 'project';
  q = q.where(`${col} = '${project.replace(/'/g, "''")}'`);
}
const rows = await q.toArray();

for (const r of rows) {
  const text = String(r.text).replace(/\s+/g, ' ').slice(0, 100);
  if (tableName === 'sessions') {
    const title = String(r.title).replace(/\s+/g, ' ').slice(0, 80);
    console.log(`${r._distance.toFixed(4)}  ${r.id}  part=${r.part} ${r.date} [${r.project}]  ${title}  |  ${text}`);
  } else {
    const scope = r.project ?? 'global';
    console.log(`${r._distance.toFixed(4)}  ${r.id}  [${scope}]  ${text}`);
  }
}
process.exit(0);
