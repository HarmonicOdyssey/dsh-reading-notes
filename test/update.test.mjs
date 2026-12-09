/*
 * 「一键更新」的自检：证明 op:"update" 真的走了宿主的 pluginManager.installBundle，
 * 而且 spec 钉到了远端 commit。
 *
 *   node test/update.test.mjs
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.join(os.tmpdir(), `psyn-update-${process.pid}`);
fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(root, { recursive: true });
process.chdir(root);
process.env.DSH_READING_NOTES_STATE = path.join(root, '.state.json');
delete process.env.DSH_WORKSPACE;
delete process.env.DSH_CWD;

const ok = [];
function check(name, fn) {
  fn();
  ok.push(name);
}

/* 假的宿主：抓 webServer / tools，可选的 pluginManager */
function fakeCtx({ manager } = {}) {
  const routes = new Map();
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
    pluginManager: manager,
    get(name) {
      return name === 'pluginManager' ? manager : undefined;
    },
  };
  const ctx = {
    routes,
    tools: [],
    inject(services, cb) {
      const list = Array.isArray(services) ? services : [services];
      if (list.includes('webServer')) cb(child);
      else if (list.includes('pluginManager') && manager) cb(child);
    },
    toolsRegister(def) {
      ctx.tools.push(def);
    },
    registerTool(def) {
      ctx.tools.push(def);
    },
    effect(fn) {
      fn();
    },
  };
  ctx.tools = { register: (def) => ctx.tools.push(def) };
  return ctx;
}

async function call(handler, payload) {
  const listeners = new Map();
  const req = {
    method: 'POST',
    url: '/dsh-reading-notes/api',
    headers: { host: 'localhost:1', origin: 'http://localhost:1', 'content-type': 'application/json', 'x-psyn': '1' },
    on(event, cb) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(cb);
      return req;
    },
    destroy() {},
  };
  const res = {
    status: 0,
    body: '',
    writeHead(status) {
      res.status = status;
    },
    setHeader() {},
    end(chunk) {
      res.body = String(chunk ?? '');
    },
  };
  const done = handler(req, res);
  const body = JSON.stringify(payload);
  setTimeout(() => {
    for (const cb of listeners.get('data') || []) cb(Buffer.from(body, 'utf8'));
    for (const cb of listeners.get('end') || []) cb();
  }, 0);
  await done;
  return { status: res.status, json: res.body ? JSON.parse(res.body) : {} };
}

async function load() {
  const mod = await import(pathToFileURL(path.join(PKG, 'index.js')).href + '?v=' + Date.now() + Math.random());
  return mod;
}

/* 1. 没有 pluginManager 时：不崩，老实说"去终端装" */
{
  const mod = await load();
  const ctx = fakeCtx({});
  mod.apply(ctx);
  const handler = ctx.routes.get('/dsh-reading-notes/api');
  assert.equal(typeof handler, 'function', 'api 路由应已注册');
  const out = await call(handler, { op: 'update' });
  check('无 pluginManager 时不崩', () => assert.equal(out.status, 200));
  check('无 pluginManager 时返回 unsupported', () => assert.equal(out.json.ok, false));
  check('提示里有终端安装命令', () => assert.match(String(out.json.error), /dsh plugin/));
}

/* 2. 有 pluginManager 且远端有新提交：真调 installBundle，spec 钉 commit */
{
  const sha = 'eac806b00000000000000000000000000000000';
  const calls = [];
  const manager = {
    async installBundle(spec, opts) {
      calls.push({ spec, opts });
      return { changed: true, application: 'restart-required', target: 'dsh-reading-notes' };
    },
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/commits/main')) {
      return new Response(JSON.stringify({ sha, commit: { committer: { date: '2026-12-09T09:00:00Z' }, message: 'feat: one-click update' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ name: 'dsh-reading-notes', version: '9.9.9' }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const mod = await load();
    const ctx = fakeCtx({ manager });
    mod.apply(ctx);
    const handler = ctx.routes.get('/dsh-reading-notes/api');
    const out = await call(handler, { op: 'update' });
    check('有新版时 installBundle 被调用一次', () => assert.equal(calls.length, 1));
    check('spec 钉到新 commit', () => assert.equal(calls[0].spec, `github:HarmonicOdyssey/dsh-reading-notes#${sha}`));
    check('安装时保持启用', () => assert.equal(calls[0].opts.enabled, true));
    check('返回 restart-required 并带版本', () => {
      assert.equal(out.json.ok, true);
      assert.equal(out.json.application, 'restart-required');
      // 装完要报盘上的版本，而不是远端最新号
      const onDisk = JSON.parse(fs.readFileSync(path.join(PKG, 'package.json'), 'utf8')).version;
      assert.equal(typeof out.json.installed, 'string');
      assert.equal(out.json.version, onDisk);
      assert.equal(out.json.current, onDisk);
    });

    /* 3. 已经最新：不重复安装 */
    const mod2 = await load();
    const ctx2 = fakeCtx({ manager });
    mod2.apply(ctx2);
    const handler2 = ctx2.routes.get('/dsh-reading-notes/api');
    globalThis.fetch = async (url) => {
      if (String(url).includes('/commits/main')) {
        return new Response(JSON.stringify({ sha, commit: { committer: { date: '2026-12-09T09:00:00Z' }, message: 'same' } }), { status: 200 });
      }
      const pkg = JSON.parse(fs.readFileSync(path.join(PKG, 'package.json'), 'utf8'));
      return new Response(JSON.stringify({ version: pkg.version }), { status: 200 });
    };
    const before = calls.length;
    const out2 = await call(handler2, { op: 'update' });
    check('已最新时不调用安装器', () => assert.equal(calls.length, before));
    check('已最新时 application=none', () => assert.equal(out2.json.application, 'none'));
  } finally {
    globalThis.fetch = realFetch;
  }
}

console.log(ok.map((n) => `  ✓ ${n}`).join('\n'));
console.log(`\nUPDATE FLOW: ${ok.length} checks passed`);
