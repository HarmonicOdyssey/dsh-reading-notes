import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const stateFile = path.join(os.tmpdir(), 'psyn-reset-state.json');
fs.writeFileSync(stateFile, JSON.stringify({ cwd: 'D:/心理学' }), 'utf8');
process.env.DSH_READING_NOTES_STATE = stateFile;

const handlers = new Map();
const ctx = {
  logger: { warn() {}, info() {} },
  webServer: {
    register(route) {
      handlers.set(route.path, route.handler);
      return () => {};
    },
  },
  tools: { register() {} },
  inject(_deps, fn) { fn(ctx); },
  effect(fn) { return fn(); },
};
const mod = await import('./index.js');
mod.apply(ctx);
if (!mod.setup) console.log('(no setup export)');

const res = (body) => {
  const r = { statusCode: 0, headers: {}, text: '', writeHead(s, h) { this.statusCode = s; Object.assign(this.headers, h || {}); }, end(t) { this.text = t || ''; } };
  return r;
};

const post = async (body) => {
  const req = { method: 'POST', headers: { host: '127.0.0.1:1', origin: 'http://127.0.0.1:1', 'x-psyn': '1', 'content-type': 'application/json' } };
  req[Symbol.asyncIterator] = async function* () { yield Buffer.from(JSON.stringify(body)); };
  const r = res();
  await handlers.get('/dsh-reading-notes/api')(req, r);
  return { status: r.statusCode, json: JSON.parse(r.text) };
};

console.log('sample persist ->', (await post({ op: 'sample', persist: true })).status);
const st = res();
await handlers.get('/dsh-reading-notes/state.json')({ method: 'GET', headers: {} }, st);
const s = JSON.parse(st.text);
console.log('root:', s.root, '| file:', s.file, '| exists:', s.exists);
const db = s.db;
console.log('counts:', db.books.length, '书 /', db.topics.length, '主题 /', db.concepts.length, '概念 /', db.fragments.length, '片段');
console.log('sample text:', db.fragments[0].text.slice(0, 40));
console.log('schema keys:', Object.keys(db).join(','), '| fragment keys:', Object.keys(db.fragments[0]).join(','));
