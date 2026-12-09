/*
 * dsh-reading-notes 的自检：不依赖 DSH 运行时，直接把 host 入口当普通 ESM 加载，
 * 用假的 ctx 抓住 webServer 的 handler，然后按面板的真实请求顺序打一遍。
 *
 *   node test/host.test.mjs
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.join(os.tmpdir(), `psyn-test-${process.pid}`);
fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(root, { recursive: true });
process.chdir(root);

// 隔离「上次保存的目录」记录，别被上一次跑留下的状态带跑。
process.env.DSH_READING_NOTES_STATE = path.join(root, '.state.json');
delete process.env.DSH_WORKSPACE;
delete process.env.DSH_CWD;

/* ---------------------------------------------------------------- 假 ctx */

const routes = new Map();

function fakeCtx() {
  const child = {
    webServer: {
      register({ path: p, handler }) {
        routes.set(p, handler);
        return () => routes.delete(p);
      },
    },
    effect(fn) {
      fn();
    },
  };
  return {
    inject(_names, cb) {
      cb(child);
    },
  };
}

/* ---------------------------------------------------------------- 假 req/res */

function makeReq(method, url, headers, body) {
  const listeners = new Map();
  const req = {
    method,
    url,
    headers,
    on(event, cb) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(cb);
      return req;
    },
    destroy() {},
  };
  if (body !== undefined) {
    setTimeout(() => {
      for (const cb of listeners.get('data') || []) cb(Buffer.from(body, 'utf8'));
      for (const cb of listeners.get('end') || []) cb();
    }, 0);
  }
  return req;
}

function makeRes() {
  const res = {
    status: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      res.status = status;
      res.headers = headers || {};
    },
    end(chunk) {
      res.body = String(chunk ?? '');
    },
    json() {
      return JSON.parse(res.body);
    },
  };
  return res;
}

const HEADERS = { host: 'localhost:1', origin: 'http://localhost:1', 'content-type': 'application/json', 'x-psyn': '1' };

async function get(url) {
  const res = makeRes();
  await routes.get('/dsh-reading-notes/state.json')(
    makeReq('GET', url, { host: 'localhost:1' }),
    res,
  );
  return res;
}

async function post(payload, headers = HEADERS) {
  const res = makeRes();
  await routes.get('/dsh-reading-notes/api')(makeReq('POST', '/dsh-reading-notes/api', headers, JSON.stringify(payload)), res);
  return res;
}

/* ---------------------------------------------------------------- 跑 */

const mod = await import(pathToFileURL(path.join(PKG, 'index.js')).href);
assert.equal(mod.name, 'dsh-reading-notes');
assert.ok(Array.isArray(mod.inject) && mod.inject.includes('webServer'), 'inject 里应有 webServer');

mod.apply(fakeCtx());
assert.ok(routes.has('/dsh-reading-notes/state.json'), '没注册数据路由');
assert.ok(routes.has('/dsh-reading-notes/api'), '没注册 API 路由');
console.log('routes registered: ok');

let res = await get('/dsh-reading-notes/state.json');
assert.equal(res.status, 200);
let json = res.json();
assert.equal(json.ok, true);
assert.equal(json.db.books.length, 0, '空目录应当得到空库');
console.log('empty state:', json.file.endsWith(path.join('读书笔记', '读书笔记.json')) ? 'ok' : json.file);

res = await post({ op: 'sample', persist: true });
json = res.json();
assert.equal(res.status, 200);
assert.equal(json.db.books.length, 1);
assert.equal(json.db.fragments.length, 4);
assert.equal(json.db.concepts.length, 9);
console.log('sample:', json.db.books.length, '书', json.db.topics.length, '主题', json.db.concepts.length, '概念', json.db.fragments.length, '片段');

/* 面板的典型一次「新建书 + 贴一段 + 勾概念」：整库提交。 */
const db = JSON.parse(JSON.stringify(json.db));
db.books.push({ id: 'bk-2', name: '思考，快与慢', author: 'Kahneman', parts: [{ id: 'pt-3', title: '第一部分 两个系统', topicIds: ['tp-judge'] }] });
db.topics.push({ id: 'tp-judge', name: '判断与决策', note: '', bookIds: ['bk-2'], conceptIds: ['c-system1'] });
db.concepts.push({ id: 'c-system1', name: '系统1', aliases: ['快思考'], parentIds: [] });
db.fragments.push({
  id: 'fg-9',
  bookId: 'bk-2',
  bookName: '思考，快与慢',
  chapter: '第1章',
  note: '',
  text: '系统1的运行是无意识且快速的，不怎么费脑力。',
  conceptIds: ['c-system1'],
  addedAt: new Date().toISOString(),
});

res = await post({ op: 'save', db });
json = res.json();
assert.equal(res.status, 200);
assert.equal(json.db.books.length, 2);
assert.equal(json.db.topics.length, 3);
assert.equal(json.db.fragments.length, 5);
console.log('save round-trip: ok');

const onDisk = JSON.parse(fs.readFileSync(json.file, 'utf8'));
assert.equal(onDisk.books.length, 2, '落盘内容与响应不一致');
assert.equal(onDisk.fragments.find((f) => f.id === 'fg-9').bookName, '思考，快与慢');
assert.ok(!fs.existsSync(`${json.file}.${process.pid}`), '临时文件没清干净');
console.log('on disk:', onDisk.books.length, '书', onDisk.fragments.length, '片段');

/* 悬空引用：片段指向不存在的书 / 概念，落盘前要被丢掉。 */
const dirty = JSON.parse(JSON.stringify(onDisk));
dirty.fragments.push({ id: 'fg-x', bookId: 'nope', text: '引用不存在的书', conceptIds: ['nope'] });
dirty.books.push({ id: 'bk-3', name: '空书', author: '', parts: [{ id: 'p', title: '部', topicIds: ['nope'] }] });
res = await post({ op: 'save', db: dirty });
json = res.json();
const saved = json.db.fragments.find((f) => f.id === 'fg-x');
assert.equal(saved.bookId, '', '悬空 bookId 应当被清掉');
assert.deepEqual(saved.conceptIds, [], '悬空 conceptId 应当被清掉');
assert.deepEqual(json.db.books.find((b) => b.id === 'bk-3').parts[0].topicIds, [], '悬空 topicId 应当被清掉');
console.log('dangling refs dropped: ok');

/* 主题 <-> 书籍 双向补全：只给主题挂书，书本那边也要出现这个主题。 */
const head = JSON.parse(fs.readFileSync(json.file, 'utf8'));
head.books = head.books.filter((b) => b.id === 'bk-2');
head.books[0].parts[0].topicIds = [];
head.topics = head.topics.filter((t) => t.id === 'tp-judge');
head.topics[0].bookIds = ['bk-2'];
res = await post({ op: 'save', db: head });
json = res.json();
assert.deepEqual(json.db.books[0].parts[0].topicIds, ['tp-judge'], '主题挂书后，书那边应补上主题');
console.log('topic<->book mirror: ok');

/* CSRF：没有 X-Psyn 头或跨站 Origin 都要拒绝。 */
res = await post({ op: 'save', db: {} }, { host: 'localhost:1', 'content-type': 'application/json' });
assert.equal(res.status, 403);
res = await post({ op: 'save', db: {} }, { host: 'localhost:1', origin: 'http://evil.example', 'x-psyn': '1' });
assert.equal(res.status, 403);
res = await post({ op: 'nope', db: {} });
assert.equal(res.status, 400);
console.log('csrf + unknown op: ok');

try {
  process.chdir(os.tmpdir());
  fs.rmSync(root, { recursive: true, force: true });
} catch {}
console.log('\nALL HOST TESTS PASSED');
