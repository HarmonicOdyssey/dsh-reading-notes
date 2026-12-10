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
 *   books     [{ id, name, author, topicIds: [] }]
 *   topics    [{ id, name, note, bookIds: [], conceptIds: [] }]
 *   concepts  [{ id, name, aliases: [], parentIds: [] }]
 *   fragments [{ id, bookId, bookName, chapter, note, text, conceptIds: [], addedAt }]
 *
 * Relations the panel exposes:
 *   topic  <-> book   N:N   (books[].topicIds / topics[].bookIds, kept in sync)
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
const UPDATE_ROUTE = '/dsh-reading-notes/update.json';
const CALLS_ROUTE = '/dsh-reading-notes/llm-calls.json';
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

/** 模型调用留痕文件：最近 20 次请求的元信息（不含原文与完整回复），放同一个目录。 */
const CALL_LOG_LIMIT = 20;

function callsFile(cwd) {
  return path.join(notesRoot(cwd), 'llm-calls.json');
}

/** 把任意值压成一段可读、可存、不会炸的 JSON 文本。 */
function safeJson(value, max = 600) {
  const seen = new WeakSet();
  let out;
  try {
    out = JSON.stringify(value, (key, val) => {
      if (typeof val === 'string' && val.length > 200) return val.slice(0, 200) + '…';
      if (val && typeof val === 'object') {
        if (seen.has(val)) return '[循环]';
        seen.add(val);
      }
      return val;
    });
  } catch {
    out = String(value);
  }
  if (typeof out !== 'string') out = String(out);
  return out.length > max ? out.slice(0, max) + '…' : out;
}

/** 结束分片里的 error 可能是字符串 / Error / 普通对象，统一说成人话（避免 [object Object]）。 */
function describeChunkError(err) {
  if (!err) return '';
  if (typeof err === 'string') return err;
  if (typeof err !== 'object') return String(err);
  const code = err.code ?? err.type ?? err.kind ?? err.name ?? '';
  const message = typeof err.message === 'string' ? err.message : '';
  if (code && message) return String(code) + ': ' + message;
  if (message) return message;
  if (code) return String(code);
  return safeJson(err, 300);
}

function readCalls(cwd) {
  try {
    const parsed = JSON.parse(fs.readFileSync(callsFile(cwd), 'utf8'));
    return Array.isArray(parsed?.calls) ? parsed.calls.slice(0, CALL_LOG_LIMIT) : [];
  } catch {
    return [];
  }
}

function appendCall(cwd, entry) {
  try {
    const calls = readCalls(cwd);
    calls.unshift(entry);
    fs.mkdirSync(notesRoot(cwd), { recursive: true });
    fs.writeFileSync(
      callsFile(cwd),
      JSON.stringify({ updatedAt: nowIso(), calls: calls.slice(0, CALL_LOG_LIMIT) }, null, 2),
      'utf8',
    );
  } catch {
    // 留痕失败不影响主流程
  }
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
        topicIds: ['tp-attribution', 'tp-attitude'],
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
    // 旧文件的 parts 层直接摊平：取每一部里挂过的主题并集。
    const carried = [];
    for (const p of list(b.parts)) for (const tid of list(p?.topicIds ?? p?.topics)) carried.push(tid);
    db.books.push({
      id,
      name,
      author: text(b.author, 80),
      topicIds: unique([...list(b.topicIds ?? b.topicsRange), ...carried]),
    });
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

  // 两边保持镜像：书挂上主题 ⇄ 主题的 bookIds 里出现这本书。
  const bookById = new Map(db.books.map((b) => [b.id, b]));
  for (const book of db.books) {
    book.topicIds = unique(book.topicIds.filter((x) => topicIds.has(x)));
    for (const tid of book.topicIds) {
      const topic = db.topics.find((t) => t.id === tid);
      if (topic && !topic.bookIds.includes(book.id)) topic.bookIds.push(book.id);
    }
  }
  for (const topic of db.topics) {
    for (const bid of topic.bookIds) {
      const book = bookById.get(bid);
      if (book && !book.topicIds.includes(topic.id)) book.topicIds.push(topic.id);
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

/* ------------------------------------------------------------------ 版本/更新 */

const REPO = 'HarmonicOdyssey/dsh-reading-notes';
const UPDATE_TTL = 10 * 60 * 1000;

/** 由宿主注入的插件管理器；只有桌面 / Web 宿主才有，命令行环境可能没有。 */
let pluginManager = null;

function ownVersion() {
  try {
    const file = new URL('./package.json', import.meta.url);
    return String(JSON.parse(fs.readFileSync(file, 'utf8')).version || '0.0.0');
  } catch {
    return '0.0.0';
  }
}

const LOADED_VERSION = ownVersion();

function versionParts(v) {
  return String(v).replace(/^v/, '').split('.').map((x) => Number.parseInt(x, 10) || 0);
}

function versionNewer(latest, current) {
  const a = versionParts(latest);
  const b = versionParts(current);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x !== y) return x > y;
  }
  return false;
}

/**
 * 读远端的 package.json 版本号。
 * 先走 api.github.com/contents（每次现算，不被 CDN 缓存），再退回 raw + 时间戳。
 * raw.githubusercontent 的 CDN 会把 package.json 缓存几分钟，刚发布的版本会被读成旧版本，
 * 于是「已是最新」——这是 0.6.2 之后才发现的问题。
 */
async function fetchRemoteVersion(headers, timeout) {
  const urls = [
    `https://api.github.com/repos/${REPO}/contents/package.json?ref=main`,
    `https://raw.githubusercontent.com/${REPO}/main/package.json?t=${Date.now()}`,
  ];
  for (const url of urls) {
    try {
      const res = await fetch(url, { headers, signal: timeout(), cache: 'no-store' });
      if (!res.ok) continue;
      const body = await res.json();
      const text = typeof body?.content === 'string' ? Buffer.from(body.content, 'base64').toString('utf8') : '';
      const version = text ? JSON.parse(text)?.version : body?.version;
      if (version) return String(version);
    } catch {
      /* 试下一个来源 */
    }
  }
  return '';
}

let updateCache = { at: 0, payload: null };

/**
 * 只读检查：问 GitHub 要 main 的最新提交 + package.json 版本。
 * 不做任何升级动作——升级要重载 bundle，必须由用户自己决定。
 */
async function checkUpdate(force = false) {
  const now = Date.now();
  if (!force && updateCache.payload && now - updateCache.at < UPDATE_TTL) return updateCache.payload;

  const current = LOADED_VERSION;
  const installed = ownVersion();
  const headers = { 'user-agent': 'dsh-reading-notes-update-check', accept: 'application/vnd.github+json' };
  const payload = {
    ok: true,
    repo: REPO,
    current,
    latest: '',
    sha: '',
    shaFull: '',
    date: '',
    message: '',
    hasUpdate: false,
    checkedAt: nowIso(),
    installed,
    pending: versionNewer(installed, current),
  };

  try {
    const timeout = () => AbortSignal.timeout(8000);
    const [commitRes, latest] = await Promise.all([
      fetch(`https://api.github.com/repos/${REPO}/commits/main`, { headers, signal: timeout() }),
      fetchRemoteVersion(headers, timeout),
    ]);
    if (!commitRes.ok) throw new Error(`GitHub 返回 ${commitRes.status}`);
    const commit = await commitRes.json();
    payload.shaFull = String(commit?.sha ?? '');
    payload.sha = payload.shaFull.slice(0, 7);
    payload.date = String(commit?.commit?.committer?.date ?? '');
    payload.message = String(commit?.commit?.message ?? '').split('\n')[0].slice(0, 120);
    payload.latest = latest;
    payload.hasUpdate = Boolean(payload.latest) && versionNewer(payload.latest, current);
    updateCache = { at: now, payload };
    return payload;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error), current, checkedAt: nowIso() };
  }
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
  return { ok: true, root: notesRoot(cwd), file, exists, db, settings: readSettings(cwd), pid: process.pid };
}

function handleData(req, res) {
  try {
    sendJson(res, 200, payloadFor(fallbackCwd()));
  } catch (error) {
    sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}

/* ---------------------------------------------------------------- 提概念（ctx.llm） */

let hostCtx = null;
/** ctx.inject(['llm']) 拿到后缓存下来的模型服务；拿不到就是 null。 */
let capturedLlm = null;

const settingsFile = (cwd) => path.join(notesRoot(cwd), '插件设置.json');

const DEFAULT_EXTRACT_PROMPT = [
  '你是读书笔记的概念抽取助手。下面是书里的一整段完整观点。',
  '请抽出这段话真正在讲的“核心概念”，用来建立「原文片段 ↔ 核心概念」的索引。',
  '',
  '规则：',
  '1. 只抽原文里确实出现的概念，每段 2-6 个；不要“心理学”“研究”“人们”这种泛词。',
  '2. 用书中通行的中文术语，尽量短（2-8 字）；有通行英文名就放进 aliases。',
  '3. 优先复用“已有概念”里的写法；意思相同就沿用已有名字，不要造近义新词。',
  '4. 原文只是在举例或铺垫时，抽最贴近的 1-2 个即可。',
  '5. 只输出 JSON，不要解释，不要 Markdown 代码块。',
  '',
  '输出格式：',
  '{"concepts":[{"name":"认知失调","aliases":["cognitive dissonance"],"why":"这句话里它指什么"}]}',
  '',
  '已有概念：{{CONCEPTS}}',
  '',
  '原文：',
  '{{TEXT}}',
].join('\n');

// 600 对「提示词 + 一整段原文 + 概念 JSON」偏紧，模型很容易吐到一半被截断，
// 表现出来就是「没按要求返回 JSON」。默认给 1500。
const DEFAULT_SETTINGS = { extractPrompt: DEFAULT_EXTRACT_PROMPT, provider: '', model: '', maxTokens: 1500 };

function readSettings(cwd) {
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(settingsFile(cwd), 'utf8'));
  } catch {
    raw = null;
  }
  const merged = { ...DEFAULT_SETTINGS };
  if (raw && typeof raw === 'object') {
    if (typeof raw.extractPrompt === 'string' && raw.extractPrompt.trim()) merged.extractPrompt = raw.extractPrompt;
    if (typeof raw.provider === 'string') merged.provider = raw.provider.trim();
    if (typeof raw.model === 'string') merged.model = raw.model.trim();
    if (Number.isFinite(Number(raw.maxTokens)) && Number(raw.maxTokens) > 0) {
      merged.maxTokens = Math.min(4000, Math.round(Number(raw.maxTokens)));
    }
  }
  return merged;
}

function writeSettings(cwd, patch) {
  const next = readSettings(cwd);
  if (patch && typeof patch === 'object') {
    if (typeof patch.extractPrompt === 'string') next.extractPrompt = patch.extractPrompt;
    if (typeof patch.provider === 'string') next.provider = patch.provider.trim();
    if (typeof patch.model === 'string') next.model = patch.model.trim();
    if (patch.maxTokens !== undefined && Number.isFinite(Number(patch.maxTokens))) {
      const n = Math.round(Number(patch.maxTokens));
      if (n > 0) next.maxTokens = Math.min(4000, n);
    }
  }
  fs.mkdirSync(notesRoot(cwd), { recursive: true });
  const file = settingsFile(cwd);
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return next;
}

function pickFirstId(value) {
  const list = Array.isArray(value) ? value : value && Array.isArray(value.items) ? value.items : [];
  const first = list[0];
  if (!first) return '';
  if (typeof first === 'string') return first;
  return String(first.id ?? first.model ?? first.provider ?? first.name ?? '');
}

/**
 * 取宿主 llm 服务。
 *
 * 直接写 `ctx.llm` 在没声明 inject 时会抛 `cannot get property "llm" without inject`，
 * 所以先用 `ctx.get('llm')`（Cordis 的免 inject 读取），再兜底试属性访问。
 */
function getLlmService() {
  if (capturedLlm) return capturedLlm;
  if (!hostCtx) return null;
  try {
    if (typeof hostCtx.get === 'function') {
      const viaGet = hostCtx.get('llm');
      if (viaGet) return viaGet;
    }
  } catch {
    // 服务还没就绪
  }
  try {
    return hostCtx.llm ?? null;
  } catch {
    // 未注入时属性访问会抛错
    return null;
  }
}

/** 调宿主 llm 服务抽概念。ctx.llm 是进入提供方适配器的唯一受支持入口，不直接发 HTTP。 */
async function runExtract(text) {
  const cwd = fallbackCwd();
  const settings = readSettings(cwd);
  const startedAt = Date.now();
  const maxTokens = Math.max(1200, Math.min(8000, Number(settings.maxTokens) || 0));
  let provider = settings.provider;
  let model = settings.model;
  let promptChars = 0;
  let out = '';
  let reasoning = '';
  let finishReason = '';
  let chunkKinds = new Set();
  let finishDetail = '';
  let blocked = '';
  let failure = '';
  /** 每次调用都留一条痕迹（成功也留），面板「设置」里能回看，报告问题时也拿得出来。 */
  const logCall = (result, extra) => {
    try {
      appendCall(cwd, {
        at: nowIso(),
        ms: Date.now() - startedAt,
        provider: provider || '',
        model: model || '',
        maxTokens,
        promptChars,
        ok: !!result.ok,
        error: result.error ? String(result.error) : '',
        outputChars: out.length,
        reasoningChars: reasoning.length,
        finish: finishReason,
        chunks: Array.from(chunkKinds),
        finishChunk: finishDetail,
        ...(extra || {}),
      });
    } catch {
      // 留痕失败不影响主流程
    }
    return result;
  };
  const llm = getLlmService();
  if (!llm || typeof llm.stream !== 'function') {
    return logCall({
      ok: false,
      application: 'unsupported',
      error: '当前环境没有提供 llm 服务（ctx.llm），没法直接调模型；可以先用「复制提取提示词」',
    });
  }
  const body = String(text || '').trim();
  if (body.length < 8) return logCall({ ok: false, error: '原文太短了，至少贴一句完整的话' });

  const known = readDb(cwd).db.concepts.map((c) => c.name).filter(Boolean).join('、') || '（还没有）';
  const prompt = String(settings.extractPrompt || DEFAULT_EXTRACT_PROMPT)
    .split('{{CONCEPTS}}').join(known)
    .split('{{TEXT}}').join(body);
  promptChars = prompt.length;

  try {
    if (!provider && typeof llm.listProviders === 'function') provider = pickFirstId(await llm.listProviders());
    if (!model && typeof llm.listModels === 'function') model = pickFirstId(await llm.listModels(provider ? { provider } : undefined));
  } catch {
    // 拿不到清单就让适配器走默认 route
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90000);
  const decoder = new TextDecoder();
  try {
    let stream = llm.stream({
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      maxTokens,
      signal: controller.signal,
    });
    // 有的适配器把 stream() 做成 async 函数（返回 Promise），两种都接住。
    if (stream && typeof stream.then === 'function') stream = await stream;
    for await (const chunk of stream) {
      if (!chunk) continue;
      // 万一拿到的是字节流（ReadableStream<Uint8Array>），按 UTF-8 解出来。
      if (chunk instanceof Uint8Array) {
        out += decoder.decode(chunk, { stream: true });
        continue;
      }
      if (typeof chunk === 'string') {
        out += chunk;
        continue;
      }
      const type = String(chunk.type ?? '');
      chunkKinds.add(type);
      if (type === 'reasoning-delta' && typeof chunk.text === 'string') reasoning += chunk.text;
      else if (type === 'text-delta' && typeof chunk.text === 'string') out += chunk.text;
      else if (type === 'block-end' && chunk.block && chunk.block.type === 'text') blocked += String(chunk.block.text ?? '');
      else if (typeof chunk.text === 'string' && chunk.text) out += chunk.text;
      else if (chunk.delta && typeof chunk.delta.text === 'string') out += chunk.delta.text;
      if (type === 'finish') {
        finishReason = String(chunk.reason ?? chunk.kind ?? '');
        finishDetail = safeJson(chunk, 700);
        const bad = chunk.reason && !['stop', 'end', 'length', 'tool-calls'].includes(String(chunk.reason));
        if (!chunk.reason && chunk.kind && chunk.kind !== 'stop' && chunk.kind !== 'end') {
          failure = describeChunkError(chunk.error) || String(chunk.kind);
        } else if (bad) {
          failure = describeChunkError(chunk.error) || String(chunk.reason);
        }
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : describeChunkError(error) || String(error);
    return logCall({
      ok: false,
      error: /abort/i.test(message) ? '等模型返回超时（90 秒）' : '调用模型失败：' + message,
    });
  } finally {
    clearTimeout(timer);
  }
  if (failure) {
    return logCall({
      ok: false,
      error:
        '模型没有正常结束（finish=' + (finishReason || '无') + '）：' + failure + '｜结束分片：' + (finishDetail || '无'),
      raw: finishDetail,
    });
  }
  if (!out && blocked) out = blocked;

  // 一个字都没拿到：多半是推理模型把 token 全用在思考上了，或者适配器换了 chunk 结构。
  if (!out) {
    if (reasoning) {
      return logCall({
        ok: false,
        error:
          '模型只输出了思考过程（' + reasoning.length + ' 字），没给正文。把「设置」里的 maxTokens 调到 2000 以上，或换一个非推理模型再试。',
        raw: reasoning.slice(0, 240),
      });
    }
    return logCall({
      ok: false,
      error:
        '模型这次没返回任何文本（finish=' + (finishReason || '无') + '，收到的分片类型：' + (Array.from(chunkKinds).join('/') || '无') + '）。',
    });
  }

  const truncated = finishReason === 'length' || !/[}\]]\s*$/.test(out.trim());
  const rows = parseConceptList(out);
  if (!rows) {
    return logCall({
      ok: false,
      error:
        '模型没按要求返回 JSON' +
        (truncated ? '（输出像是被截断了，去「设置」把 maxTokens 调到 2000 再试）' : '') +
        '。它实际返回的开头：' +
        out.slice(0, 240),
      raw: out.slice(0, 800),
    });
  }
  const concepts = toConcepts(rows);
  if (!concepts.length) {
    return logCall({
      ok: false,
      error: '模型给回了 JSON，但里面没有可用的概念名。原始返回：' + out.slice(0, 240),
      raw: out.slice(0, 800),
    });
  }
  return logCall({ ok: true, concepts, provider, model, chars: out.length });
}

/**
 * 从模型输出里捞出概念数组。
 *
 * 不赌模型只吐 JSON：可能带解释、带 ``` 围栏、带尾逗号、用中文引号，
 * 也可能直接给一个数组。按"最像的那段"依次尝试，全都失败才返回 null。
 */
function parseConceptList(raw) {
  const text = String(raw || '');
  const cleaned = text.replace(/```[a-zA-Z]*\s*/g, '').trim();
  const pieces = [];
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) pieces.push(cleaned.slice(firstBrace, lastBrace + 1));
  const firstBracket = cleaned.indexOf('[');
  const lastBracket = cleaned.lastIndexOf(']');
  if (firstBracket >= 0 && lastBracket > firstBracket) pieces.push(cleaned.slice(firstBracket, lastBracket + 1));
  pieces.push(cleaned);

  for (const piece of pieces) {
    const variants = [piece, piece.replace(/,\s*([}\]])/g, '$1').replace(/[\u201c\u201d]/g, '"').replace(/[\u2018\u2019]/g, "'")];
    for (const variant of variants) {
      try {
        const data = JSON.parse(variant);
        const list = Array.isArray(data)
          ? data
          : Array.isArray(data?.concepts)
            ? data.concepts
            : Array.isArray(data?.data?.concepts)
              ? data.data.concepts
              : Array.isArray(data?.items)
                ? data.items
                : Array.isArray(data?.data?.items)
                  ? data.data.items
                  : // 兜底：对象里只有一个数组字段时，那多半就是概念清单（例如 {"核心概念":[...]}）
                    data && typeof data === 'object'
                    ? Object.values(data).find((v) => Array.isArray(v) && v.length)
                    : null;
        if (list && list.length) return list;
      } catch {
        // 换下一种切法
      }
    }
  }
  return null;
}

/** 把模型给的行收拾成 { name, aliases, why }，名称去重、限长、限条数。 */
function toConcepts(rows) {
  const seen = new Set();
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row) continue;
    const rawName = row.name ?? row.concept ?? row.term ?? row.title ?? (typeof row === 'string' ? row : '');
    const name = String(rawName || '').trim().slice(0, 24);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const aliases = Array.isArray(row.aliases) ? row.aliases.map((x) => String(x).trim()).filter(Boolean).slice(0, 4) : [];
    out.push({ name, aliases, why: String(row.why ?? '').trim().slice(0, 120) });
    if (out.length >= 8) break;
  }
  return out;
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
    if (op === 'update') {
      sendJson(res, 200, await runUpdate());
      return;
    }
    if (op === 'extract') {
      sendJson(res, 200, await runExtract(body?.text));
      return;
    }
    if (op === 'settings') {
      sendJson(res, 200, { ok: true, settings: writeSettings(fallbackCwd(), body?.settings) });
      return;
    }
    const handler = OPS[op];
    if (!handler) throw new Error(`未知操作：${op}`);
    const cwd = fallbackCwd();
    const result = handler(cwd, body) ?? {};
    sendJson(res, 200, { ...result, root: notesRoot(cwd), file: notesFile(cwd), pid: process.pid });
  } catch (error) {
    sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * 点击「更新」时真正调用宿主的包管理器（和官方 updater 插件走同一条路：
 * pluginManager.installBundle(spec, { enabled, saveExact })）。
 * spec 钉到具体 commit，pnpm 才会重新取包；同 spec 重装会被判成"已安装"而不动。
 */
async function runUpdate() {
  const manager = pluginManager;
  // 先看有没有安装接口，没有就别浪费一次网络请求。
  if (!manager || typeof manager.installBundle !== 'function') {
    return {
      ok: false,
      application: 'unsupported',
      current: ownVersion(),
      error:
        '当前运行环境没有开放安装接口，请在终端执行 dsh plugin --profile desktop add github:' + REPO,
    };
  }
  const info = await checkUpdate(true);
  if (!info.ok) return { ok: false, error: `检查更新失败：${info.error}` };
  if (!info.hasUpdate) {
    const onDisk = ownVersion();
    return {
      ok: true,
      application: 'none',
      version: onDisk,
      current: LOADED_VERSION,
      installed: onDisk,
      restart: versionNewer(onDisk, LOADED_VERSION),
      note: versionNewer(onDisk, LOADED_VERSION) ? '已下载，重启后生效' : '已是最新版本',
    };
  }
  const spec = info.shaFull ? `github:${REPO}#${info.shaFull}` : `github:${REPO}`;
  try {
    const result = await manager.installBundle(spec, { enabled: true, saveExact: true });
    const application = String(result?.application ?? (result?.error ? 'failed' : 'unknown'));
    const onDisk = ownVersion();
    return {
      ok: !result?.error && application !== 'failed',
      application,
      version: onDisk,
      current: LOADED_VERSION,
      installed: onDisk,
      spec,
      target: String(result?.target ?? ''),
      error: result?.error ? String(result.error.code ?? result.error.message ?? result.error) : '',
      restart: versionNewer(onDisk, LOADED_VERSION) || application === 'restart-required' || application === 'applied',
    };
  } catch (error) {
    return {
      ok: false,
      application: 'failed',
      version: info.latest,
      current: info.current,
      spec,
      error: error instanceof Error ? error.message : String(error),
    };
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
// 只把 webServer 列为必需依赖：面板绝不能因为模型服务没就绪而整个不出现。
// llm 在 apply() 里用 ctx.inject(['llm'], ...) 动态捕获，拿到就缓存，拿不到就让
// 「AI 提概念」给出可操作的提示。
export const inject = ['webServer'];

export function apply(ctx) {
  bootMark('apply-enter');
  hostCtx = ctx;
  ctx.inject(['webServer'], (child) => {
    child.effect(() => {
      const disposeData = child.webServer.register({ kind: 'exact', path: DATA_ROUTE, handler: handleData });
      const disposeApi = child.webServer.register({ kind: 'exact', path: API_ROUTE, handler: handleApi });
      const disposeUpdate = child.webServer.register({
        kind: 'exact',
        path: UPDATE_ROUTE,
        handler: async (req, res) => {
          try {
            const forced = String(req.url ?? '').includes('force');
            sendJson(res, 200, await checkUpdate(forced));
          } catch (error) {
            sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
          }
        },
      });
      bootMark('routes-registered');
      const disposeCalls = child.webServer.register({
        kind: 'exact',
        path: CALLS_ROUTE,
        handler: (req, res) => {
          try {
            const cwd = fallbackCwd();
            sendJson(res, 200, { ok: true, file: callsFile(cwd), calls: readCalls(cwd) });
          } catch (error) {
            sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
          }
        },
      });
      return () => {
        disposeData();
        disposeApi();
        disposeUpdate();
        disposeCalls();
      };
    });
  });
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['pluginManager'], (host) => {
        pluginManager = host.pluginManager ?? (typeof host.get === 'function' ? host.get('pluginManager') : null) ?? null;
        if (typeof host.effect === 'function') {
          host.effect(() => () => {
            pluginManager = null;
          });
        }
      });
    } catch {
      pluginManager = null;
    }
    // 刻意不把 llm 列进 export const inject：那样模型服务一缺席整块面板就不出现。
    // 这里动态等它就绪，拿到就缓存。
    try {
      ctx.inject(['llm'], (host) => {
        capturedLlm = host.llm ?? (typeof host.get === 'function' ? host.get('llm') : null) ?? null;
        if (typeof host.effect === 'function') {
          host.effect(() => () => {
            capturedLlm = null;
          });
        }
      });
    } catch {
      capturedLlm = null;
    }
  }
  bootMark('apply-done');
}
