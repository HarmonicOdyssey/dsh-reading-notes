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

/* 假的 ctx.llm：够 host 调一次流式请求、把 JSON 塞回来。 */
let lastLlmRequest = null;
/* 想模拟"模型不照格式回"的测试，把这段设成任意文本即可。 */
let llmReply = null;
/* 想完全掌控分片时用它（例如只给 reasoning-delta、只给字节流、给 length 结束）。 */
let llmChunks = null;
const DEFAULT_LLM_REPLY =
  '{"concepts":[{"name":"认知失调","aliases":["cognitive dissonance"],"why":"态度与行为冲突带来的不适"},' +
  '{"name":"态度—行为一致性","aliases":[],"why":"为了减少不适去调整态度"}]}';
const fakeLlm = {
  listProviders: () => ['deepseek-official'],
  listModels: () => [{ id: 'deepseek-chat', provider: 'deepseek-official' }],
  stream(options) {
    lastLlmRequest = options;
    if (llmChunks) {
      const chunks = llmChunks;
      return (async function* () {
        for (const c of chunks) yield c;
      })();
    }
    const text = llmReply ?? DEFAULT_LLM_REPLY;
    const half = Math.floor(text.length / 2);
    return (async function* () {
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text: text.slice(0, half) };
      yield { type: 'text-delta', index: 0, text: text.slice(half) };
      yield { type: 'finish', reason: 'stop' };
    })();
  },
};

function fakeCtx() {
  const child = {
    llm: fakeLlm,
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
    llm: fakeLlm,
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
  await routes.get(url)(makeReq('GET', url, { host: 'localhost:1' }), res);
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
// llm 不能是必需依赖：模型服务缺席时面板仍然要出现（llm 在 apply 里动态捕获）。
assert.ok(!mod.inject.includes('llm'), 'inject 不能包含 llm');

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
db.books.push({ id: 'bk-2', name: '思考，快与慢', author: 'Kahneman', topicIds: ['tp-judge'] });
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
dirty.books.push({ id: 'bk-3', name: '空书', author: '', topicIds: ['nope'] });
res = await post({ op: 'save', db: dirty });
json = res.json();
const saved = json.db.fragments.find((f) => f.id === 'fg-x');
assert.equal(saved.bookId, '', '悬空 bookId 应当被清掉');
assert.deepEqual(saved.conceptIds, [], '悬空 conceptId 应当被清掉');
assert.deepEqual(json.db.books.find((b) => b.id === 'bk-3').topicIds, [], '悬空 topicId 应当被清掉');
console.log('dangling refs dropped: ok');

/* 主题 <-> 书籍 双向补全：只给主题挂书，书本那边也要出现这个主题。 */
const head = JSON.parse(fs.readFileSync(json.file, 'utf8'));
head.books = head.books.filter((b) => b.id === 'bk-2');
head.books[0].topicIds = [];
head.topics = head.topics.filter((t) => t.id === 'tp-judge');
head.topics[0].bookIds = ['bk-2'];
res = await post({ op: 'save', db: head });
json = res.json();
assert.deepEqual(json.db.books[0].topicIds, ['tp-judge'], '主题挂书后，书那边应补上主题');
console.log('topic<->book mirror: ok');

/* 设置：提示词存到 插件设置.json，下一次读数据要能带回来。 */
res = await post({ op: 'settings', settings: { extractPrompt: '自定义提示：{{CONCEPTS}} | {{TEXT}}', maxTokens: 900 } });
json = res.json();
assert.equal(json.ok, true);
assert.equal(json.settings.maxTokens, 900, 'maxTokens 没存下来');
res = await get('/dsh-reading-notes/state.json');
json = res.json();
assert.equal(json.settings.extractPrompt, '自定义提示：{{CONCEPTS}} | {{TEXT}}', 'state.json 没带上设置');
console.log('settings round-trip: ok');

/* 提概念：走 ctx.llm.stream，prompt 里的两个变量都要被替换掉。 */
res = await post({ op: 'extract', text: '认知失调是指个体认识到自己的态度之间、或者态度与行为之间存在矛盾时产生的不适感。' });
json = res.json();
assert.equal(json.ok, true, 'extract 失败：' + json.error);
assert.equal(json.concepts.length, 2);
assert.equal(json.concepts[0].name, '认知失调');
assert.ok(lastLlmRequest, '没有调用 llm.stream');
assert.equal(lastLlmRequest.provider, 'deepseek-official');
assert.equal(lastLlmRequest.model, 'deepseek-chat');
const sent = lastLlmRequest.messages[0].content[0].text;
assert.ok(!sent.includes('{{TEXT}}'), '{{TEXT}} 没被替换');
assert.ok(!sent.includes('{{CONCEPTS}}'), '{{CONCEPTS}} 没被替换');
assert.ok(sent.includes('认知失调是指个体认识到自己的态度之间'), '原文没进 prompt');
console.log('extract via ctx.llm: ok');

/* 短文本要被挡掉，不浪费一次模型调用。 */
lastLlmRequest = null;
res = await post({ op: 'extract', text: '太短' });
json = res.json();
assert.equal(json.ok, false);
assert.equal(lastLlmRequest, null, '短文本不该调模型');
console.log('extract guard: ok');

/* 模型不老实时的解析：带解释、带围栏、尾逗号、中文引号、纯数组，都要能吃下。 */
const messy = [
  '好的，我从这段话里抽到两个概念：\n```json\n{"concepts":[{"name":"认知失调","aliases":["cognitive dissonance"],"why":"不适感"},\n{"name":"态度—行为一致性","why":"减少不适"},]}\n```',
  '{"data":{"concepts":[{"name":"归因","why":"解释原因"}]}}',
  '[{"name":"自我","why":"自我概念"}]',
  '{"concepts":[{"concept":"\\\\u5f52\\\\u56e0","why":"x"}]}',
];
for (const text of messy) {
  llmReply = text;
  res = await post({ op: 'extract', text: '人们倾向于把行为的原因归结为内部特质，而低估情境的作用，这被称为基本归因错误。' });
  json = res.json();
  assert.equal(json.ok, true, '解析失败：' + json.error + ' | 输入=' + text.slice(0, 40));
  assert.ok(json.concepts.length >= 1, '没解析出概念：' + text.slice(0, 40));
}
llmReply = null;
console.log('extract tolerant parse: ok');

/* 完全不是 JSON 时，错误信息要带上模型的原话，方便判断是截断还是跑题。 */
llmReply = '这段话主要在讨论认知失调，它让人不舒服。';
res = await post({ op: 'extract', text: '认知失调是指个体认识到自己的态度之间、或者态度与行为之间存在矛盾时产生的不适感。' });
json = res.json();
assert.equal(json.ok, false);
assert.ok(json.error.includes('模型没按要求返回 JSON'), '错误文案变了：' + json.error);
assert.ok(json.error.includes('这段话主要在讨论'), '错误里没有带上模型原话');
llmReply = null;
console.log('extract bad reply: ok');

/* 推理模型只吐思考、正文一个字没有：要明确说是"只输出了思考过程"。 */
llmChunks = [
  { type: 'block-start', index: 0, blockType: 'reasoning' },
  { type: 'reasoning-delta', index: 0, text: '先判断这段话在讲六个视角……' },
  { type: 'finish', reason: 'length' },
];
res = await post({ op: 'extract', text: '现代心理学由6个主要视角构成，它们是生物视角、认知视角、行为视角、全人视角、发展视角和社会文化视角。' });
json = res.json();
assert.equal(json.ok, false);
assert.ok(json.error.includes('只输出了思考过程'), '没识别成推理截断：' + json.error);
console.log('extract reasoning-only: ok');

/* 什么都收不到（分片结构不认识时就是这种表现）也要说清楚。 */
llmChunks = [{ type: 'finish', reason: 'stop' }];
res = await post({ op: 'extract', text: '现代心理学由6个主要视角构成，它们是生物视角、认知视角、行为视角、全人视角、发展视角和社会文化视角。' });
json = res.json();
assert.equal(json.ok, false);
assert.ok(json.error.includes('没返回任何文本'), '空返回的文案不对：' + json.error);
console.log('extract empty stream: ok');

/* 有的适配器给的是字节流，也要能解出 UTF-8。 */
llmChunks = [new TextEncoder().encode('{"concepts":[{"name":"社会文化视角","why":"从文化看行为"}]}'), { type: 'finish', reason: 'stop' }];
res = await post({ op: 'extract', text: '现代心理学由6个主要视角构成，它们是生物视角、认知视角、行为视角、全人视角、发展视角和社会文化视角。' });
json = res.json();
assert.equal(json.ok, true, '字节流没解开：' + json.error);
assert.equal(json.concepts[0].name, '社会文化视角');
console.log('extract byte stream: ok');

/* finish=length 且 JSON 不完整：要提示截断。 */
llmChunks = [{ type: 'text-delta', index: 0, text: '{"concepts":[{"name":"生' }, { type: 'finish', reason: 'length' }];
res = await post({ op: 'extract', text: '现代心理学由6个主要视角构成，它们是生物视角、认知视角、行为视角、全人视角、发展视角和社会文化视角。' });
json = res.json();
assert.equal(json.ok, false);
assert.ok(json.error.includes('截断'), '没提示截断：' + json.error);
llmChunks = null;
console.log('extract truncated: ok');

/* 适配器用 finish.error 报错时，错误对象不能变成 [object Object]。 */
llmChunks = [
  { type: 'text-delta', index: 0, text: '{"concepts":[' },
  { type: 'finish', reason: 'error', error: { code: 'RATE_LIMIT', message: 'Too many requests' } },
];
res = await post({ op: 'extract', text: '认知失调是指个体认识到自己的态度与行为之间存在矛盾时产生的不适感。' });
json = res.json();
assert.equal(json.ok, false);
assert.ok(!String(json.error).includes('[object Object]'), '错误对象没被说清楚：' + json.error);
assert.ok(String(json.error).includes('RATE_LIMIT'), '错误里没有错误码：' + json.error);
console.log('extract error object: ok');

/* 每次调用都要留痕：成功、失败各一条，落在 llm-calls.json。 */
llmChunks = [
  { type: 'text-delta', index: 0, text: '{"concepts":[{"name":"归因","why":"解释原因"}]}' },
  { type: 'finish', reason: 'stop' },
];
res = await post({ op: 'extract', text: '归因是指人们解释自己或他人行为原因的过程，这会影响后续的情绪与行为。' });
json = res.json();
assert.equal(json.ok, true, '留痕用的成功调用没过：' + json.error);
const callsRes = await get('/dsh-reading-notes/llm-calls.json');
const calls = callsRes.json();
assert.equal(calls.ok, true);
assert.ok(Array.isArray(calls.calls) && calls.calls.length >= 2, '调用留痕条数不对：' + JSON.stringify(calls).slice(0, 160));
const latest = calls.calls[0];
assert.equal(latest.ok, true);
assert.equal(latest.finish, 'stop');
assert.ok(latest.promptChars > 0 && latest.ms >= 0);
assert.ok(calls.calls.some((c) => c.ok === false && String(c.error).includes('RATE_LIMIT')), '失败的那次没有留痕');
llmChunks = null;
console.log('llm call log: ok');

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
