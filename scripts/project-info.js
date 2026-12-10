// Project registry helper. Each project keeps one base file: projects/<project>/project-info.csv
// (Category, Key, Value, Notes, Last Updated). Opens in Excel; tests read and update it through this module.
//   Tests:  const { get, set } = require('../scripts/project-info');
//   CLI:    node scripts/project-info.js get <project> <key>
//           node scripts/project-info.js set <project> <key> <value> [notes]
//           node scripts/project-info.js new <project>
//           node scripts/project-info.js har <project> <path-to-har>
const fs = require('fs');
const path = require('path');

const PROJECTS = path.resolve(__dirname, '..', 'projects');
const HEADER = ['Category', 'Key', 'Value', 'Notes', 'Last Updated'];
const infoFile = (p) => path.join(PROJECTS, p, 'project-info.csv');

function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  text = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((x) => x !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); if (row.some((x) => x !== '')) rows.push(row); }
  return rows;
}

const esc = (v) => (/[",\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v);
const toCsv = (rows) => rows.map((r) => r.map((v) => esc(String(v ?? ''))).join(',')).join('\r\n') + '\r\n';

function load(project) {
  const file = infoFile(project);
  if (!fs.existsSync(file)) throw new Error(`No project-info.csv for "${project}" (expected ${file}). Create it with: node scripts/project-info.js new ${project}`);
  const rows = parseCsv(fs.readFileSync(file, 'utf8'));
  return { file, rows: rows.length ? rows : [HEADER] };
}

function save(file, rows) {
  const tmp = file + '.tmp';
  try {
    fs.writeFileSync(tmp, toCsv(rows));
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw new Error(`Could not write ${file}. Close it in Excel and retry. (${e.code || e.message})`);
  }
}

function get(project, key) {
  const row = load(project).rows.slice(1).find((r) => r[1] === key);
  return row ? row[2] : undefined;
}

// Non-throwing variants for test collection: credentials files are gitignored
// and absent in CI, where specs must SKIP (not crash at import time).
function exists(project) {
  return fs.existsSync(infoFile(project));
}

function getSafe(project, key) {
  return exists(project) ? get(project, key) : undefined;
}

function set(project, key, value, notes, category) {
  const { file, rows } = load(project);
  const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
  const row = rows.slice(1).find((r) => r[1] === key);
  if (row) {
    while (row.length < 5) row.push('');
    row[2] = String(value);
    if (notes !== undefined) row[3] = notes;
    row[4] = now;
  } else {
    const cat = category || (/pass|user|email|login|token|otp|secret/i.test(key) ? 'credential' : /url|link/i.test(key) ? 'link' : 'other');
    rows.push([cat, key, String(value), notes || '', now]);
  }
  save(file, rows);
}

function newProject(name) {
  const dir = path.join(PROJECTS, name);
  if (fs.existsSync(dir)) throw new Error(`projects/${name} already exists.`);
  fs.mkdirSync(path.join(dir, 'har'), { recursive: true });
  const tpl = path.join(PROJECTS, '_template', 'project-info.csv');
  fs.copyFileSync(tpl, path.join(dir, 'project-info.csv'));
  fs.writeFileSync(path.join(dir, 'har', '.gitkeep'), '');
  const idx = path.join(PROJECTS, 'projects-index.csv');
  const rows = fs.existsSync(idx) ? parseCsv(fs.readFileSync(idx, 'utf8')) : [['Project', 'Folder', 'Type', 'Status', 'Base URL', 'Notes']];
  rows.push([name, name, '', 'New', '', '']);
  fs.writeFileSync(idx, toCsv(rows));
}

function moveHar(project, src) {
  const dest = path.join(PROJECTS, project, 'har', path.basename(src));
  if (!fs.existsSync(path.join(PROJECTS, project))) throw new Error(`Unknown project "${project}".`);
  if (fs.existsSync(dest)) throw new Error(`${dest} already exists.`);
  try { fs.renameSync(src, dest); } catch { fs.copyFileSync(src, dest); fs.unlinkSync(src); }
  return dest;
}

module.exports = { get, getSafe, exists, set, newProject, moveHar };

if (require.main === module) {
  const [cmd, a, b, c, d] = process.argv.slice(2);
  try {
    if (cmd === 'get' && a && b) { const v = get(a, b); if (v === undefined) { console.error('Key not found'); process.exit(1); } console.log(v); }
    else if (cmd === 'set' && a && b && c !== undefined) { set(a, b, c, d); console.log(`Updated ${b} in projects/${a}/project-info.csv`); }
    else if (cmd === 'new' && a) { newProject(a); console.log(`Created projects/${a}`); }
    else if (cmd === 'har' && a && b) { console.log('Moved to ' + moveHar(a, path.resolve(b))); }
    else { console.log('Usage: get <project> <key> | set <project> <key> <value> [notes] | new <project> | har <project> <file>'); process.exit(1); }
  } catch (e) { console.error(e.message); process.exit(1); }
}
