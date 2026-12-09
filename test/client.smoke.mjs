/*
 * 客户端冒烟测试：在 jsdom 里真的把面板挂起来，点一遍五个页签，再点一次 chip 触发保存。
 *
 * 需要 devDependencies（react / react-dom / jsdom），只在开发时跑：
 *
 *   npm i --no-save react@18 react-dom@18 jsdom
 *   node test/client.smoke.mjs
 */

import fs from 'node:fs';
import { JSDOM } from 'jsdom';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';

const clientPath = process.argv[2];
if (!clientPath) throw new Error('usage: node smoke.mjs <client.js>');

const dom = new JSDOM('<!doctype html><html><head></head><body><div id="root"></div></body></html>', {
  url: 'http://localhost:60247/',
  pretendToBeVisual: true,
});

globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Node = dom.window.Node;
globalThis.MouseEvent = dom.window.MouseEvent;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });

/* ---------------------------------------------------------------- 假数据 */

const sample = {
  version: 1,
  updatedAt: new Date().toISOString(),
  books: [
    {
      id: 'bk-1',
      name: '社会心理学（第11版）',
      author: 'Myers',
      parts: [
        { id: 'pt-1', title: '第一部分 社会思维', topicIds: ['tp-1'] },
        { id: 'pt-2', title: '第二部分 社会影响', topicIds: ['tp-2'] },
      ],
    },
  ],
  topics: [
    { id: 'tp-1', name: '归因与判断', note: '人如何解释行为', bookIds: ['bk-1'], conceptIds: ['c-2'] },
    { id: 'tp-2', name: '态度与行为', note: '态度被行为反塑', bookIds: ['bk-1'], conceptIds: ['c-1'] },
  ],
  concepts: [
    { id: 'c-1', name: '认知失调', aliases: ['dissonance'], parentIds: [] },
    { id: 'c-2', name: '基本归因错误', aliases: [], parentIds: [] },
  ],
  fragments: [
    { id: 'fg-1', bookId: 'bk-1', bookName: '社会心理学（第11版）', chapter: '第6章', note: '核心机制', text: '认知失调指个体认识到态度与行为之间存在矛盾时产生的难受感觉。', conceptIds: ['c-1'], addedAt: new Date().toISOString() },
    { id: 'fg-2', bookId: 'bk-1', bookName: '社会心理学（第11版）', chapter: '第3章', note: '', text: '人们倾向于把行为原因归结为内部特质，这被称为基本归因错误。', conceptIds: ['c-2'], addedAt: new Date().toISOString() },
  ],
};

/* ---------------------------------------------------------------- 假网络 */

let current = JSON.parse(JSON.stringify(sample));
const calls = [];

globalThis.fetch = async (url, options = {}) => {
  const u = String(url);
  calls.push({ url: u, method: options.method || 'GET', body: options.body });
  const json = (payload) => ({ ok: true, status: 200, json: async () => payload });
  if (u.includes('state.json')) {
    return json({ ok: true, root: 'D:/心理学/读书笔记', file: 'D:/心理学/读书笔记/读书笔记.json', exists: true, db: current, pid: 1 });
  }
  if (u.includes('/api')) {
    const body = JSON.parse(options.body || '{}');
    if (body.op === 'save') {
      current = body.db;
      return json({ ok: true, file: 'D:/心理学/读书笔记/读书笔记.json', db: current, pid: 1 });
    }
    return json({ ok: true, db: current });
  }
  throw new Error(`unexpected fetch ${u}`);
};

/* ---------------------------------------------------------------- 挂载 */

let captured = null;
dom.window.__ModuleLoader__ = {
  load({ id, factory }) {
    captured = { id, exports: factory((name) => (name === 'react' ? React : throwUnknown(name))) };
  },
};
function throwUnknown(name) {
  throw new Error(`unexpected require(${name})`);
}

const code = fs.readFileSync(clientPath, 'utf8');
new Function('window', 'document', 'require', code)(dom.window, dom.window.document, (n) => (n === 'react' ? React : throwUnknown(n)));

if (!captured) throw new Error('client.js 没有调用 window.__ModuleLoader__.load');
console.log('module id:', captured.id, '| inject:', JSON.stringify(captured.exports.inject));

const slots = [];
const ctx = {
  slots: {
    register(meta, component) {
      slots.push({ meta, component });
      return () => {};
    },
  },
};
captured.exports.apply(ctx);
console.log('slots:', slots.map((s) => `${s.meta.name}${s.meta.key ? `(${s.meta.key})` : ''}`).join(', '));
if (!slots.some((s) => s.meta.name === 'sidebar.panellist')) throw new Error('没注册侧边栏');
if (!slots.some((s) => s.meta.name === 'main' && s.meta.key === 'reading-notes')) throw new Error('没注册主面板');

const Panel = slots.find((s) => s.meta.name === 'main').component;

/* ---------------------------------------------------------------- 交互 */

const root = createRoot(document.getElementById('root'));
const text = () => document.getElementById('root').textContent || '';
const buttons = () => Array.from(document.querySelectorAll('button'));
const findButton = (label) => buttons().find((b) => (b.textContent || '').includes(label));

await act(async () => {
  root.render(React.createElement(Panel, null));
});
await act(async () => {
  await new Promise((r) => setTimeout(r, 30));
});

const assert = (cond, msg) => {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log('ok -', msg);
};

assert(text().includes('读书笔记'), '标题渲染');
assert(text().includes('社会心理学'), '当前书名渲染');
assert(text().includes('第一部分 社会思维'), '脑图渲染到「部」');
assert(text().includes('归因与判断'), '脑图渲染到「主题」');
assert(text().includes('基本归因错误'), '脑图渲染到「概念」');
assert(text().includes('共 2 段原文'), '脑图底部统计');

// 切到「原文片段」
await act(async () => {
  findButton('原文片段').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
});
await act(async () => {
  await new Promise((r) => setTimeout(r, 10));
});
assert(text().includes('录入原文片段'), '片段页有录入区');
assert(text().includes('认知失调指个体认识到态度与行为之间'), '片段页列出原文');
assert(text().includes('本书已有 2 段'), '片段页计数');

// 书籍页：点主题 chip -> 触发整库保存（不依赖键盘输入）
await act(async () => {
  findButton('书籍').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
});
await act(async () => {
  await new Promise((r) => setTimeout(r, 10));
});
const before = calls.filter((c) => c.method === 'POST').length;
const chip = Array.from(document.querySelectorAll('button.psyn-chip')).find((b) => (b.textContent || '').includes('态度与行为'));
assert(!!chip, '书籍页找到主题 chip');
await act(async () => {
  chip.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
});
await act(async () => {
  await new Promise((r) => setTimeout(r, 30));
});
const saved = calls.filter((c) => c.method === 'POST');
assert(saved.length > before, '点 chip 后确实 POST 了');
const posted = JSON.parse(saved[saved.length - 1].body);
assert(posted.op === 'save', '提交的是 save');
const book = posted.db.books[0];
const on = book.parts.some((p) => (p.topicIds || []).includes('tp-2'));
assert(on, '主题 chip 的切换进了提交的库');

// 概念页：点第二个概念，看它被哪些片段提到
await act(async () => {
  findButton('概念').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
});
await act(async () => {
  await new Promise((r) => setTimeout(r, 10));
});
assert(text().includes('段原文提到它'), '概念页显示「N 段原文提到它」');

// 书籍页 / 主题页能渲染
await act(async () => {
  findButton('书籍').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
});
await act(async () => {
  await new Promise((r) => setTimeout(r, 10));
});
assert(text().includes('新建一本书'), '书籍页渲染');
assert(text().includes('部（主题挂在这里'), '书籍页有「部」区块');

await act(async () => {
  findButton('主题').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
});
await act(async () => {
  await new Promise((r) => setTimeout(r, 10));
});
assert(text().includes('新建主题'), '主题页渲染');
assert(text().includes('包含的书籍'), '主题页有书籍 N:N');

await act(async () => {
  root.unmount();
});

console.log('\nCLIENT SMOKE TEST PASSED');
