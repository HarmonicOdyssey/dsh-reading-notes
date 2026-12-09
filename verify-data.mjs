import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const stateFile = path.join(os.tmpdir(), 'psyn-verify-state.json');
fs.writeFileSync(stateFile, JSON.stringify({ cwd: 'D:/心理学' }), 'utf8');
process.env.DSH_READING_NOTES_STATE = stateFile;

const handlers = new Map();
const ctx = {
  logger: { warn() {}, info() {} },
  webServer: { register(r) { handlers.set(r.path, r.handler); return () => {}; } },
  tools: { register() {} },
  inject(_d, fn) { fn(ctx); },
  effect(fn) { return fn(); },
};
const mod = await import('./index.js');
mod.apply(ctx);

function fakeRes() {
  const r = { statusCode: 0, text: '', writeHead(s) { this.statusCode = s; }, end(t) { this.text = t || ''; } };
  return r;
}
async function req(method, body, headers = {}) {
  const { Readable } = await import('node:stream');
  const stream = Readable.from([Buffer.from(JSON.stringify(body || {}))]);
  stream.method = method;
  stream.headers = { host: '127.0.0.1:1', origin: 'http://127.0.0.1:1', 'x-psyn': '1', 'content-type': 'application/json', ...headers };
  const res = fakeRes();
  await handlers.get('/dsh-reading-notes/api')(stream, res);
  return { status: res.statusCode, json: JSON.parse(res.text) };
}

const st = fakeRes();
const { Readable } = await import('node:stream');
const getReq = Readable.from([]);
getReq.method = 'GET';
getReq.headers = { host: '127.0.0.1:1' };
await handlers.get('/dsh-reading-notes/state.json')(getReq, st);
const s = JSON.parse(st.text);
console.log('state:', s.ok, '| root:', s.root, '| exists:', s.exists);
console.log('counts:', s.db.books.length, s.db.topics.length, s.db.concepts.length, s.db.fragments.length);
console.log('topic-1 conceptIds:', JSON.stringify(s.db.topics[0].conceptIds), '| bookIds:', JSON.stringify(s.db.topics[0].bookIds));
console.log('frag-1 conceptIds:', JSON.stringify(s.db.fragments[0].conceptIds));

// 反向索引：认知失调 -> 片段
const target = s.db.concepts.find((c) => c.name === '认知失调');
const hits = s.db.fragments.filter((f) => f.conceptIds.includes(target.id));
console.log('reverse index 认知失调 ->', hits.length, '段:', hits.map((f) => f.id).join(','));

// 保存一次，确认往返不丢
const sample = await req('POST', { op: 'sample' });
console.log('sample op:', sample.status, sample.json.ok);
const saved = await req('POST', { op: 'save', db: s.db });
console.log('save op:', saved.status, saved.json.ok, '| file:', saved.json.file);
const again = fakeRes();
const g2 = Readable.from([]); g2.method = 'GET'; g2.headers = {};
await handlers.get('/dsh-reading-notes/state.json')(g2, again);
const s2 = JSON.parse(again.text);
console.log('after save counts:', s2.db.books.length, s2.db.topics.length, s2.db.concepts.length, s2.db.fragments.length);
const bad = await req('POST', { op: 'save', db: s.db }, { 'x-psyn': '' });
console.log('csrf rejected:', bad.status, bad.json.error);
