/* dsh-reading-notes — host entry.
 *
 * Keeps one JSON file per working directory and serves it to the panel:
 *
 *   <cwd>/读书笔记/读书笔记.json
 *
 * The panel talks to two same-origin routes; there is no separate database.
 * Everything else (mind map, concept index) is derived in the client from the
 * four flat arrays below, so the file stays readable and diff-friendly:
 *
 *   books     [{ id, name, author, parts: [{ id, title, topicIds: [] }] }]
 *   topics    [{ id, name, note, bookIds: [], conceptIds: [] }]
 *   concepts  [{ id, name, aliases: [], parentIds: [] }]
 *   fragments [{ id, bookId, bookName, chapter, note, text, conceptIds: [], addedAt }]
 *
 * Relations the panel exposes:
 *   topic  <-> book   N:N   (books[].parts[].topicIds / topics[].bookIds, kept in sync)
 *   book   ->  fragment 1:N (fragments[].bookId)
 *   fragment <-> concept N:N (fragments[].conceptIds)
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

/* ------------------------------------------------------------------ 诊断 */

const BOOT_LOG = path.join(os.tmpdir(), 'dsh-reading-notes-boot.log');
function bootMark(step) {
  try {
    fs.appendFileSync(BOOT_LOG, `${new Date().toISOString()} pid=${process.pid} ${step}\n`);
  } catch {}
}
bootMark('module-evaluated');

/* ------------------------------------------------------------------ 常量 */

const DIR_NAME = '读书笔记';
const FILE_NAME = '读书笔记.json';
const STATE_FILE = process.env.DSH_READING_NOTES_STATE || path.join(os.tmpdir(), 'dsh-reading-notes-cwd.json');
const API_ROUTE = '/dsh-reading-notes/api';
const DATA_ROUTE = '/dsh-reading-notes/state.json';
const MAX_BODY = 8 * 1024 * 1024;

/* ------------------------------------------------------------------ 工具 */

function uid(prefix) {
  return `${prefix}-${crypto.randomBytes(3).toString('hex')}`;
}

function text(value, max) {
  const s = String(value ?? '').trim();
  return max && s.length > max ? s.slice(0, max) : s;
}

function list(value) {
  return Array.isArray(value) ? value : [];
}

function unique(values) {
  const out = [];
  for (const v of list(values)) {
    const s = String(v ?? '');
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

function nowIso() {
  return new Date().toISOString();
}

/* ------------------------------------------------------------------ 存储 */

function readStateCwd() {
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf8');
    const cwd = JSON.parse(raw)?.cwd;
    if (typeof cwd === 'string' && cwd && fs.existsSync(cwd)) return cwd;
  } catch {}
  return '';
}

function rememberCwd(cwd) {
  try {
    if (!cwd) return;
    fs.writeFileSync(STATE_FILE, JSON.stringify({ cwd, at: nowIso() }), 'utf8');
  } catch {}
}

function notesRoot(cwd) {
  return path.join(cwd, DIR_NAME);
}

function notesFile(cwd) {
  return path.join(notesRoot(cwd), FILE_NAME);
}

function sampleDb() {
  return {
    version: 1,
    updatedAt: nowIso(),
    books: [
      {
        id: 'bk-social',
        name: '社会心理学（第11版）',
        author: 'Myers',
        parts: [
          { id: 'pt-1', title: '第一部分 社会思维', topicIds: ['tp-attribution'] },
          { id: 'pt-2', title: '第二部分 社会影响', topicIds: ['tp-attitude'] },
        ],
      },
    ],
    topics: [
      {
        id: 'tp-attribution',
        name: '归因与判断',
        note: '人如何解释行为的原因',
        bookIds: ['bk-social'],
        conceptIds: ['c-attribution', 'c-errors', 'c-efficacy'],
      },
      {
        id: 'tp-attitude',
        name: '态度与行为',
        note: '态度如何被行为反塑',
        bookIds: ['bk-social'],
        conceptIds: ['c-dissonance', 'c-choice', 'c-self', 'c-consistency'],
      },
    ],
    concepts: [
      { id: 'c-attribution', name: '归因', aliases: ['attribution'], parentIds: [] },
      { id: 'c-errors', name: '基本归因错误', aliases: [], parentIds: ['c-attribution'] },
      { id: 'c-effectiveness', name: '自我效能感', aliases: [], parentIds: ['c-attribution'] },
      { id: 'c-dissonance', name: '认知失调', aliases: ['cognitive dissonance'], parentIds: ['c-attribution'] },
      { id: 'c-consistency', name: '态度—行为一致性', aliases: [], parentIds: ['c-dissonance'] },
      { id: 'c-choice', name: '决策后失调', aliases: [], parentIds: ['c-dissonance'] },
      { id: 'c-self', name: '自我', aliases: ['self'], parentIds: [] },
      { id: 'c-salience', name: '显著性效应', aliases: [], parentIds: [] },
      { id: 'c-select', name: '选择', aliases: [], parentIds: [] },
    ],
    fragments: [
      {
        id: 'fg-1',
        bookId: 'bk-social',
        bookName: '社会心理学（第11版）',
        chapter: '第6章',
        note: '费斯汀格的核心机制：不适感驱动改变。',
        text: '认知失调指个体认识到自己的态度之间，或者态度与行为之间存在着矛盾时，所产生的一种不舒服的感觉。为了减少这种不适，人们往往会改变态度或行为，使其彼此协调。',
        conceptIds: ['c-dissonance', 'c-consistency'],
        addedAt: nowIso(),
      },
      {
        id: 'fg-2',
        bookId: 'bk-social',
        bookName: '社会心理学（第11版）',
        chapter: '第6章 p.187',
        note: '',
        text: '当我们做出一个决定之后，往往会更加喜欢所选择的选项，而贬低被放弃的选项。这种“决策后失调”说明，选择本身会重塑偏好。',
        conceptIds: ['c-dissonance', 'c-choice', 'c-select'],
        addedAt: nowIso(),
      },
      {
        id: 'fg-3',
        bookId: 'bk-social',
        bookName: '社会心理学（第11版）',
        chapter: '第3章',
        note: '',
        text: '人们倾向于把行为的原因归结为内部特质，而低估情境的作用，这被称为基本归因错误。',
        conceptIds: ['c-errors', 'c-attribution'],
        addedAt: nowIso(),
      },
      {
        id: 'fg-4',
        bookId: 'bk-social',
        bookName: '社会心理学（第11版）',
        chapter: '',
        note: '',
        text: '自我效能感指个体对自己能否成功完成某一行为的判断，它会影响人是否愿意投入努力。',
        conceptIds: ['c-efficacy'],
        addedAt: nowIso(),
      },
    ],
  };
}

function emptyDb() {
  return {
    version: 1,
    updatedAt: nowIso(),
    books: [],
    topics: [],
    concepts: [],
    fragments: [],
  };
}

/** 把磁盘/请求里的任意形状收敛成上面那个形状，顺手丢掉悬空引用。 */
function normalizeDb(input) {
  const db = emptyDb();
  const src = input && typeof input === 'object' ? input : {};

  const conceptIds = new Set();
  for (const c of list(src.concepts)) {
    if (!c || typeof c !== 'object') continue;
    const name = text(c.name, 80);
    if (!name) continue;
    const id = text(c.id, 80) || uid('c');
    if (conceptIds.has(id)) continue;
    conceptIds.add(id);
    const parents = c.parentIds ?? c.parents ?? (c.parentId ? [c.parentId] : []);
    db.concepts.push({
      id,
      name,
      aliases: unique(list(c.aliases).map((x) => text(x, 60))),
      parentIds: unique(list(parents)),
    });
  }

  const bookIds = new Set();
  for (const b of list(src.books)) {
    if (!b || typeof b !== 'object') continue;
    const name = text(b.name ?? b.title, 120);
    if (!name) continue;
    const id = text(b.id, 80) || uid('bk');
    if (bookIds.has(id)) continue;
    bookIds.add(id);
    const parts = [];
    for (const p of list(b.parts)) {
      if (!p || typeof p !== 'object') continue;
      parts.push({
        id: text(p.id, 80) || uid('pt'),
        title: text(p.title, 120),
        topicIds: unique(list(p.topicIds ?? p.topics)),
      });
    }
    db.books.push({ id, name, author: text(b.author, 80), parts });
  }

  const topicIds = new Set();
  for (const t of list(src.topics)) {
    if (!t || typeof t !== 'object') continue;
    const name = text(t.name, 120);
    if (!name) continue;
    const id = text(t.id, 80) || uid('tp');
    if (topicIds.has(id)) continue;
    topicIds.add(id);
    db.topics.push({
      id,
      name,
      note: text(t.note, 400),
      bookIds: unique(list(t.bookIds ?? t.books ?? t.bookSlugs ?? t.slugs)),
      conceptIds: unique(list(t.conceptIds ?? t.concepts).filter((x) => conceptIds.has(String(x)))),
    });
  }

  for (const topic of db.topics) {
    topic.bookIds = topic.bookIds.filter((x) => bookIds.has(x));
  }

  const fragmentIds = new Set();
  for (const f of list(src.fragments)) {
    if (!f || typeof f !== 'object') continue;
    const body = text(f.text, 20000);
    if (!body) continue;
    const id = text(f.id, 80) || uid('fg');
    if (fragmentIds.has(id)) continue;
    fragmentIds.add(id);
    db.fragments.push({
      id,
      bookId: bookIds.has(text(f.bookId, 80)) ? text(f.bookId, 80) : '',
      bookName: text(f.bookName, 120),
      chapter: text(f.chapter, 120),
      note: text(f.note, 600),
      text: body,
      conceptIds: unique(list(f.conceptIds ?? f.concepts).filter((x) => conceptIds.has(String(x)))),
      addedAt: text(f.addedAt, 40) || nowIso(),
    });
  }

  // 两边保持镜像：主题挂到书籍的某个「部」上 ⇄ 书籍出现在主题的 bookIds 里。
  const bookById = new Map(db.books.map((b) => [b.id, b]));
  for (const book of db.books) {
    for (const part of book.parts) {
      part.topicIds = part.topicIds.filter((x) => topicIds.has(x));
      for (const tid of part.topicIds) {
        const topic = db.topics.find((t) => t.id === tid);
        if (topic && !topic.bookIds.includes(book.id)) topic.bookIds.push(book.id);
      }
    }
  }
  for (const topic of db.topics) {
    for (const bid of topic.bookIds) {
      const book = bookById.get(bid);
      if (!book) continue;
      if (!book.parts.some((p) => p.topicIds.includes(topic.id))) {
        if (book.parts.length === 0) book.parts.push({ id: uid('pt'), title: '未分部', topicIds: [] });
        book.parts[0].topicIds.push(topic.id);
      }
    }
    topic.bookIds = topic.bookIds.filter((x) => bookById.has(x));
  }

  db.updatedAt = text(src.updatedAt, 40) || nowIso();
  return db;
}

function readDb(cwd) {
  const file = notesFile(cwd);
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    return { db: normalizeDb(parsed), exists: true, file };
  } catch {
    return { db: emptyDb(), exists: fs.existsSync(file), file };
  }
}

function writeDb(cwd, db) {
  const file = notesFile(cwd);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(db, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
  rememberCwd(cwd);
  return file;
}

/* ------------------------------------------------------------------ HTTP */

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (error) {
        reject(new Error(`请求体不是合法 JSON：${error instanceof Error ? error.message : error}`));
      }
    });
    req.on('error', reject);
  });
}

function payloadFor(cwd) {
  const { db, exists, file } = readDb(cwd);
  return { ok: true, root: notesRoot(cwd), file, exists, db, pid: process.pid };
}

function handleData(req, res) {
  try {
    sendJson(res, 200, payloadFor(fallbackCwd()));
  } catch (error) {
    sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}

const OPS = {
  save(cwd, args) {
    if (!args.db || typeof args.db !== 'object') throw new Error('缺少 db');
    const db = normalizeDb({ ...args.db, updatedAt: nowIso() });
    const file = writeDb(cwd, db);
    return { ok: true, file, db };
  },
  sample(cwd, args) {
    const db = sampleDb();
    if (args.persist) writeDb(cwd, db);
    return { ok: true, db };
  },
  clear(cwd) {
    const db = emptyDb();
    writeDb(cwd, db);
    return { ok: true, db };
  },
};

async function handleApi(req, res) {
  // 只接受同源 JSON + 自定义头：跨站表单无法伪造 X-Psyn，等于挡住了 CSRF。
  const origin = String(req.headers.origin ?? '');
  const host = String(req.headers.host ?? '');
  if (origin && host && !origin.includes(host)) {
    sendJson(res, 403, { ok: false, error: '跨站请求被拒绝' });
    return;
  }
  if (req.headers['x-psyn'] !== '1') {
    sendJson(res, 403, { ok: false, error: '缺少 X-Psyn 请求头' });
    return;
  }
  try {
    const body = await readBody(req);
    const op = String(body?.op ?? '');
    const handler = OPS[op];
    if (!handler) throw new Error(`未知操作：${op}`);
    const cwd = fallbackCwd();
    const result = handler(cwd, body) ?? {};
    sendJson(res, 200, { ...result, root: notesRoot(cwd), file: notesFile(cwd), pid: process.pid });
  } catch (error) {
    sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}

/* ------------------------------------------------------------------ 工作目录 */

/**
 * 面板不知道当前会话的 cwd，所以按这个顺序定：
 *   1. host 注入的工作区环境变量（DSH_WORKSPACE / DSH_CWD）
 *   2. 上次保存过的目录（记住，换工作区后第一次保存会更新它）
 *   3. 进程 cwd —— 必须可写，否则退到用户主目录
 */
function fallbackCwd() {
  for (const key of ['DSH_WORKSPACE', 'DSH_CWD']) {
    const value = process.env[key];
    if (typeof value === 'string' && value && fs.existsSync(value)) return value;
  }
  const remembered = readStateCwd();
  if (remembered) return remembered;
  const cwd = process.cwd();
  try {
    fs.accessSync(cwd, fs.constants.W_OK);
    return cwd;
  } catch {
    return os.homedir();
  }
}

/* ------------------------------------------------------------------ 装配 */

export const name = 'dsh-reading-notes';
export const inject = ['webServer'];

export function apply(ctx) {
  bootMark('apply-enter');
  ctx.inject(['webServer'], (child) => {
    child.effect(() => {
      const disposeData = child.webServer.register({ kind: 'exact', path: DATA_ROUTE, handler: handleData });
      const disposeApi = child.webServer.register({ kind: 'exact', path: API_ROUTE, handler: handleApi });
      bootMark('routes-registered');
      return () => {
        disposeData();
        disposeApi();
      };
    });
  });
  bootMark('apply-done');
}
