/**
 * dsh-reading-notes -- client panel (WebUI).
 *
 * Registered into two slots: the main workbench (`main` / key) and the sidebar
 * entry (`sidebar.panellist`). All data comes from the host entry through two
 * same-origin routes:
 *
 *   GET  /dsh-reading-notes/state.json   -> { ok, root, file, db }
 *   POST /dsh-reading-notes/api          -> { op: 'save' | 'sample' | 'clear', ... }
 *
 * The panel is the manual entry surface: create books / topics, paste a
 * fragment, tick the concepts it mentions. The mind map and the concept index
 * are both derived from the same four arrays, so nothing is duplicated.
 */

window.__ModuleLoader__.load({
  id: 'dsh-reading-notes',
  factory: (require) => {
    const React = require('react');
    const module = { exports: {} };
    const exports = module.exports;

    const h = React.createElement;
    const { useState, useEffect, useMemo, useCallback, useRef } = React;

    const API = '/dsh-reading-notes/api';
    const DATA = '/dsh-reading-notes/state.json';
    const UPDATE = '/dsh-reading-notes/update.json';
    const LLM_CALLS = '/dsh-reading-notes/llm-calls.json';

    /* ------------------------------------------------------------ 数据小工具 */

    const emptyDb = () => ({ version: 1, books: [], topics: [], concepts: [], fragments: [] });

    const uid = (p) => `${p}-${Math.random().toString(36).slice(2, 8)}`;

    const byId = (arr, id) => (arr || []).find((x) => x.id === id) || null;

    const conceptById = (db, id) => byId(db.concepts, id);
    const conceptName = (db, id) => (conceptById(db, id) || {}).name || '(已删除概念)';

    const countFragments = (db, conceptId) =>
      db.fragments.filter((f) => (f.conceptIds || []).includes(conceptId)).length;

    const splitNames = (value) =>
      String(value || '')
        .split(/[,，、;；\n]/)
        .map((s) => s.trim())
        .filter(Boolean);

    /** 按名字找概念，找不到就建一个，返回 id。 */
    function ensureConcept(db, name) {
      const clean = String(name || '').trim();
      if (!clean) return '';
      const hit = db.concepts.find((c) => c.name === clean || (c.aliases || []).includes(clean));
      if (hit) return hit.id;
      const created = { id: uid('c'), name: clean, aliases: [], parentIds: [] };
      db.concepts.push(created);
      return created.id;
    }

    /** 片段录入：把逗号分隔的概念名落成 id，顺带补齐书籍名。 */
    function applyDraftToBook(db, draft) {
      const book = byId(db.books, draft.bookId);
      if (!book) throw new Error('先选一本书');
      const body = String(draft.text || '').trim();
      if (!body) throw new Error('原文不能为空，逐字照抄一段完整观点');
      const ids = splitNames(draft.concepts).map((n) => ensureConcept(db, n)).filter(Boolean);
      db.fragments.unshift({
        id: uid('fg'),
        bookId: book.id,
        bookName: book.name,
        chapter: String(draft.chapter || '').trim(),
        note: String(draft.note || '').trim(),
        text: body,
        conceptIds: Array.from(new Set(ids)),
        addedAt: new Date().toISOString(),
      });
    }

    function removeConcept(db, conceptId) {
      db.concepts = db.concepts.filter((c) => c.id !== conceptId);
      for (const c of db.concepts) c.parentIds = (c.parentIds || []).filter((x) => x !== conceptId);
      for (const f of db.fragments) f.conceptIds = (f.conceptIds || []).filter((x) => x !== conceptId);
      for (const t of db.topics) t.conceptIds = (t.conceptIds || []).filter((x) => x !== conceptId);
    }

    function removeBook(db, bookId) {
      db.books = db.books.filter((b) => b.id !== bookId);
      for (const t of db.topics) t.bookIds = (t.bookIds || []).filter((x) => x !== bookId);
      db.fragments = db.fragments.filter((f) => f.bookId !== bookId);
    }

    function removeTopic(db, topicId) {
      db.topics = db.topics.filter((t) => t.id !== topicId);
      for (const b of db.books) b.topicIds = (b.topicIds || []).filter((x) => x !== topicId);
    }

    /** 主题 <-> 书籍 两个方向保持一致。 */
    function syncTopicBooks(db) {
      for (const t of db.topics) t.bookIds = [];
      for (const b of db.books) {
        for (const tid of b.topicIds || []) {
          const t = byId(db.topics, tid);
          if (t && !t.bookIds.includes(b.id)) t.bookIds.push(b.id);
        }
      }
    }

    function toggle(list, value) {
      const out = Array.isArray(list) ? list.slice() : [];
      const i = out.indexOf(value);
      if (i >= 0) out.splice(i, 1);
      else out.push(value);
      return out;
    }

    /** 脑图：书 -> 主题 -> 概念（概念再挂它自己的下位概念）。 */
    function buildTree(db, bookId) {
      const book = byId(db.books, bookId) || db.books[0];
      if (!book) return null;
      return {
        id: `book:${book.id}`,
        label: book.name,
        note: book.author || '',
        children: (book.topicIds && book.topicIds.length > 0 ? book.topicIds : db.topics.map((t) => t.id))
          .map((tid) => byId(db.topics, tid))
          .filter(Boolean)
          .map((topic) => ({
            id: `topic:${topic.id}`,
            label: topic.name,
            note: topic.note || '',
            children: (topic.conceptIds || [])
              .map((cid) => conceptById(db, cid))
              .filter(Boolean)
              .map((concept) => ({
                id: `concept:${concept.id}`,
                label: concept.name,
                note: `${countFragments(db, concept.id)} 段`,
                children: db.concepts
                  .filter((c) => (c.parentIds || []).includes(concept.id))
                  .map((child) => ({
                    id: `concept:${child.id}`,
                    label: child.name,
                    note: `${countFragments(db, child.id)} 段`,
                    children: [],
                  })),
              })),
          })),
      };
    }

    function flattenTree(node, depth, out, collapsed) {
      out.push({ node, depth });
      if (collapsed && collapsed[node.id]) return out;
      for (const child of node.children || []) flattenTree(child, depth + 1, out, collapsed);
      return out;
    }

    /* ------------------------------------------------------------ 网络 */

    async function loadState() {
      const res = await fetch(DATA, { headers: { accept: 'application/json' }, cache: 'no-store' });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.ok) throw new Error(json.error || `读取失败（HTTP ${res.status}）`);
      return json;
    }

    async function call(op, args) {
      const res = await fetch(API, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-psyn': '1' },
        body: JSON.stringify({ op, ...(args || {}) }),
      });
      const json = await res.json().catch(() => ({}));
      if (!json.ok) throw new Error(json.error || `保存失败（HTTP ${res.status}）`);
      return json;
    }

    async function copyText(text) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        return false;
      }
    }

    /* ------------------------------------------------------------ 样式 */

    const CSS = `
.psyn{--p-bg:var(--dsw-alias-bg-layer-1,#fff);--p-soft:var(--dsw-alias-bg-layer-2,#f6f8f7);--p-line:var(--dsw-alias-border-l3,#e5e9e6);--p-text:var(--dsw-alias-label-primary,#1d2421);--p-muted:var(--dsw-alias-label-secondary,#6b7570);--p-accent:#3f6b57;--p-accent-soft:rgba(63,107,87,.09);
display:flex;flex-direction:column;height:100%;min-height:0;background:var(--p-soft);color:var(--p-text);font-size:13px;line-height:1.6}
.psyn *{box-sizing:border-box}
.psyn-head{display:flex;align-items:center;gap:8px;padding:10px 14px;background:var(--p-bg);border-bottom:1px solid var(--p-line);flex:none}
.psyn-title{font-weight:600;font-size:14px;display:flex;align-items:center;gap:6px}
.psyn-dot{width:7px;height:7px;border-radius:50%;background:var(--p-accent)}
.psyn-sub{color:var(--p-muted);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.psyn-spacer{flex:1}
.psyn-tabs{display:flex;gap:6px;padding:8px 14px 0;background:var(--p-bg);flex:none;border-bottom:1px solid var(--p-line)}
.psyn-tab{border:1px solid transparent;background:transparent;color:var(--p-muted);border-radius:8px 8px 0 0;padding:5px 12px;cursor:pointer;font:inherit}
.psyn-tab[data-on="1"]{background:var(--p-accent-soft);color:var(--p-accent);border-color:var(--p-line);border-bottom-color:transparent;font-weight:600}
.psyn-tab .n{opacity:.6;margin-left:5px;font-size:11px}
.psyn-body{flex:1;min-height:0;overflow:auto;padding:14px}
.psyn-col{display:grid;grid-template-columns:230px 1fr;gap:14px;align-items:start}
.psyn-card{background:var(--p-bg);border:1px solid var(--p-line);border-radius:12px;padding:12px 14px;margin-bottom:12px}
.psyn-card h4{margin:0 0 8px;font-size:12px;font-weight:600;color:var(--p-muted);letter-spacing:.04em}
.psyn-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.psyn-grid2{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.psyn-grid3{display:grid;grid-template-columns:1fr 1fr auto;gap:8px}
input.psyn-in,textarea.psyn-in,select.psyn-in{font:inherit;color:inherit;background:var(--p-bg);border:1px solid var(--p-line);border-radius:8px;padding:5px 9px;width:100%;outline:none}
input.psyn-in:focus,textarea.psyn-in:focus{border-color:var(--p-accent)}
textarea.psyn-in{resize:vertical;min-height:78px;line-height:1.65}
button.psyn-b{font:inherit;color:inherit;background:var(--p-bg);border:1px solid var(--p-line);border-radius:8px;padding:4px 10px;cursor:pointer;white-space:nowrap}
button.psyn-b:hover{border-color:var(--p-accent);color:var(--p-accent)}
button.psyn-b:disabled{opacity:.5;cursor:default}
button.psyn-primary{background:var(--p-accent);border-color:var(--p-accent);color:#fff;font-weight:600}
button.psyn-primary:hover{color:#fff;filter:brightness(1.06)}
button.psyn-danger{color:#a1332b}
.psyn-chip{display:inline-flex;align-items:center;gap:4px;border:1px solid var(--p-line);background:var(--p-bg);color:var(--p-muted);border-radius:999px;padding:1px 9px;font-size:12px;cursor:pointer;white-space:nowrap}
.psyn-chip[data-on="1"]{background:var(--p-accent-soft);border-color:var(--p-accent);color:var(--p-accent);font-weight:600}
.psyn-chip small{opacity:.55}
.psyn-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:2px}
.psyn-list button{display:flex;width:100%;align-items:center;gap:6px;text-align:left;border:0;background:transparent;border-radius:8px;padding:5px 8px;cursor:pointer;font:inherit;color:inherit}
.psyn-list button:hover{background:var(--p-soft)}
.psyn-list button[data-on="1"]{background:var(--p-accent-soft);color:var(--p-accent);font-weight:600}
.psyn-list .n{margin-left:auto;font-size:11px;color:var(--p-muted)}
.psyn-frag{border:1px solid var(--p-line);border-radius:12px;padding:10px 12px;margin-bottom:10px;background:var(--p-bg)}
.psyn-frag .t{white-space:pre-wrap;line-height:1.75}
.psyn-meta{color:var(--p-muted);font-size:11.5px;margin-top:6px;display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.psyn-quote{border-left:3px solid var(--p-line);padding:4px 0 4px 10px;color:var(--p-muted);margin-top:8px;white-space:pre-wrap}
.psyn-map{padding:4px 0}
.psyn-node{display:flex;align-items:center;gap:6px;padding:2px 0}
.psyn-node .caret{width:14px;text-align:center;color:var(--p-muted);cursor:pointer;user-select:none;font-size:10px}
.psyn-node .lbl{border:1px solid var(--p-line);background:var(--p-bg);border-radius:8px;padding:2px 10px;cursor:pointer}
.psyn-node .lbl:hover{border-color:var(--p-accent)}
.psyn-node[data-d="0"] .lbl{background:var(--p-accent);color:#fff;border-color:var(--p-accent);font-weight:600}
.psyn-node .note{color:var(--p-muted);font-size:11px}
.psyn-empty{color:var(--p-muted);padding:18px 4px;text-align:center}
.psyn-err{background:#fdeceb;color:#902820;border:1px solid #f3cdc9;border-radius:8px;padding:6px 10px;margin-bottom:10px;font-size:12px}
.psyn-ok{color:var(--p-accent);font-size:12px}
.psyn-hint{color:var(--p-muted);font-size:11.5px}
`;

    function ensureStyle() {
      try {
        if (document.getElementById('psyn-style')) return;
        const el = document.createElement('style');
        el.id = 'psyn-style';
        el.textContent = CSS;
        document.head.appendChild(el);
      } catch {}
    }

    /* ------------------------------------------------------------ 组件 */

    function Chip({ label, on, count, onClick, title }) {
      return h(
        'button',
        { className: 'psyn-chip', 'data-on': on ? '1' : '0', onClick, title: title || label },
        label,
        typeof count === 'number' ? h('small', null, String(count)) : null,
      );
    }

    function buildExtractPrompt(db, draft) {
  const book = db.books.find((b) => b.id === draft.bookId);
  const bookName = book ? book.name : '（未选书）';
  const known = db.concepts
    .map((c) => c.name)
    .filter(Boolean)
    .sort();
  const list = known.length > 0 ? known.join('、') : '（还没有）';
  return [
    '你是我的心理学读书助手。请从下面这段原文里提取"核心概念"，我要用来建知识图谱。',
    '',
    '规则：',
    '1. 只提原文真正在论述的概念（术语、机制、效应、理论名），不要提泛泛的词；',
    '2. 每个概念给四个字段：name（中文标准名）、aka（英文或别名，没有就留空）、parent（上级概念，从"现有概念"里选，没有就留空）、why（不超过 20 字，说明这段原文为什么提到它）；',
    '3. 优先复用"现有概念"里已有的名字；能挂到已有概念下面就直接挂，不要造同义的新名；',
    '4. 最多 5 个，宁少勿多；',
    '5. 只输出 JSON 数组，不要任何解释文字。',
    '',
    '现有概念：' + list,
    '',
    '原文（《' + bookName + '》' + (draft.chapter ? ' ' + draft.chapter : '') + '）：',
    String(draft.text || '').trim(),
  ].join('\n');
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }
}

function Panel() {
      const [state, setState] = useState({ loading: true, error: '', root: '', file: '', exists: false });
      const [db, setDb] = useState(emptyDb);
      const [view, setView] = useState('map');
      const [busy, setBusy] = useState(false);
      const [flash, setFlash] = useState('');
      const [selBook, setSelBook] = useState('');
      const [selTopic, setSelTopic] = useState('');
      const [selConcept, setSelConcept] = useState('');
      const [query, setQuery] = useState('');
      const [draft, setDraft] = useState({ bookId: '', text: '', chapter: '', note: '', concepts: '' });
      const [editingFragment, setEditingFragment] = useState(null);
      const [bookDraft, setBookDraft] = useState({ name: '', author: '' });
      const [topicDraft, setTopicDraft] = useState({ name: '' });
      const [bookNameEdit, setBookNameEdit] = useState({});
      const [updateInfo, setUpdateInfo] = useState(null);
      // 两个按钮各管各的忙碌状态：检查是问一下 GitHub，安装是让 pnpm 干活，耗时不在一档。
      const [checkBusy, setCheckBusy] = useState(false);
      const [installBusy, setInstallBusy] = useState(false);
      // 模型调用留痕（设置页展示）
      const [calls, setCalls] = useState([]);
      const [callsBusy, setCallsBusy] = useState(false);
      const [callsLoaded, setCallsLoaded] = useState(false);
      async function loadCalls() {
        setCallsBusy(true);
        try {
          const res = await fetch(`${LLM_CALLS}?t=${Date.now()}`, { headers: { accept: 'application/json' }, cache: 'no-store' });
          const json = await res.json().catch(() => ({}));
          setCalls(Array.isArray(json.calls) ? json.calls : []);
        } catch {
          // 读不到就保持原样
        } finally {
          setCallsBusy(false);
        }
      }
      const [topicNameEdit, setTopicNameEdit] = useState({});
      const [conceptEdit, setConceptEdit] = useState({ name: '', aliases: '', parents: '' });
      const [collapsed, setCollapsed] = useState({});
      const [settings, setSettings] = useState(null);
      const [promptDraft, setPromptDraft] = useState('');
      const [providerDraft, setProviderDraft] = useState('');
      const [modelDraft, setModelDraft] = useState('');
      const [maxTokensDraft, setMaxTokensDraft] = useState('600');
      const [extractBusy, setExtractBusy] = useState(false);
      const [candidates, setCandidates] = useState([]);
      const timer = useRef(null);

      const setError = (msg) => setState((s) => ({ ...s, error: msg ? String(msg) : '' }));

      const refresh = useCallback(async () => {
        setState((s) => ({ ...s, loading: true, error: '' }));
        try {
          const json = await loadState();
          const next = json.db || emptyDb();
          setDb(next);
          applySettings(json.settings || null);
          setState({ loading: false, error: '', root: json.root || '', file: json.file || '', exists: !!json.exists });
          setSelBook((cur) => (byId(next.books, cur) ? cur : (next.books[0] || {}).id || ''));
          setSelTopic((cur) => (byId(next.topics, cur) ? cur : (next.topics[0] || {}).id || ''));
          setSelConcept((cur) => (byId(next.concepts, cur) ? cur : (next.concepts[0] || {}).id || ''));
        } catch (error) {
          setState((s) => ({ ...s, loading: false, error: error instanceof Error ? error.message : String(error) }));
        }
      }, []);

      useEffect(() => {
        refresh();
        return () => {
          if (timer.current) clearTimeout(timer.current);
        };
      }, [refresh]);

      // 进「设置」时顺手拉一次调用留痕，之后靠卡片上的「刷新」。
      useEffect(() => {
        if (view === 'settings' && !callsLoaded) {
          setCallsLoaded(true);
          loadCalls();
        }
      }, [view, callsLoaded]);

      const persist = useCallback(async (next) => {
        setBusy(true);
        try {
          const json = await call('save', { db: next });
          if (json.db) setDb(json.db);
          if (json.file) setState((s) => ({ ...s, file: json.file, exists: true }));
          setState((s) => (s.error ? { ...s, error: '' } : s));
          setFlash(`已保存 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`);
          if (timer.current) clearTimeout(timer.current);
          timer.current = setTimeout(() => setFlash(''), 2500);
        } catch (error) {
          setError(error instanceof Error ? error.message : String(error));
        } finally {
          setBusy(false);
        }
      }, []);

      /** 所有修改都走这里：改副本 -> 立刻落盘。 */
      const mutate = useCallback(
        (fn) => {
          const next = JSON.parse(JSON.stringify(db));
          try {
            fn(next);
          } catch (error) {
            setError(error instanceof Error ? error.message : String(error));
            return;
          }
          setDb(next);
          persist(next);
        },
        [db, persist],
      );

      function applySettings(next) {
        setSettings(next);
        setPromptDraft((next && next.extractPrompt) || '');
        setProviderDraft((next && next.provider) || '');
        setModelDraft((next && next.model) || '');
        setMaxTokensDraft(String((next && next.maxTokens) || 600));
      }

      const saveSettings = async (override) => {
        setBusy(true);
        try {
          const patch = override || {
            extractPrompt: promptDraft,
            provider: providerDraft,
            model: modelDraft,
            maxTokens: Number(maxTokensDraft) || 600,
          };
          const json = await call('settings', { settings: patch });
          if (json.settings) applySettings(json.settings);
          setFlash(override && override.extractPrompt === '' ? '已恢复默认提示词' : '设置已保存');
        } catch (error) {
          setError(error instanceof Error ? error.message : String(error));
        } finally {
          setBusy(false);
        }
      };

      const addConceptName = (name) => {
        const clean = String(name || '').trim();
        if (!clean) return;
        setDraft((d) => {
          const list = String(d.concepts || '')
            .split(/[，,;；\s]+/)
            .map((x) => x.trim())
            .filter(Boolean);
          if (list.includes(clean)) return d;
          list.push(clean);
          return { ...d, concepts: list.join('，') };
        });
      };

      const doExtract = async () => {
        const text = String(draft.text || '').trim();
        if (!text) return setError('先贴原文，再让模型抽概念');
        setExtractBusy(true);
        setCandidates([]);
        setError('');
        try {
          const json = await call('extract', { text });
          if (json.application === 'unsupported') {
            setError(json.error || '当前环境不支持直接调模型');
            return;
          }
          const list = Array.isArray(json.concepts) ? json.concepts : [];
          setCandidates(list);
          if (list.length) setFlash('抽出 ' + list.length + ' 个候选概念，点一下加进去');
          else setFlash('模型没给出概念，可以在「设置」里改提示词');
        } catch (error) {
          setError(error instanceof Error ? error.message : String(error));
        } finally {
          setExtractBusy(false);
        }
      };

      const conceptCount = useMemo(() => {
        const map = {};
        for (const f of db.fragments) for (const cid of f.conceptIds || []) map[cid] = (map[cid] || 0) + 1;
        return map;
      }, [db]);

      const activeBook = byId(db.books, selBook) || db.books[0] || null;
      const activeTopic = byId(db.topics, selTopic) || db.topics[0] || null;
      const activeConcept = byId(db.concepts, selConcept) || db.concepts[0] || null;

      useEffect(() => {
        if (activeConcept) {
          setConceptEdit({
            name: activeConcept.name || '',
            aliases: (activeConcept.aliases || []).join('，'),
            parents: (activeConcept.parentIds || []).map((id) => conceptName(db, id)).join('，'),
          });
        } else {
          setConceptEdit({ name: '', aliases: '', parents: '' });
        }
      }, [activeConcept && activeConcept.id, db]);

      useEffect(() => {
        if (activeBook && !draft.bookId) setDraft((d) => ({ ...d, bookId: activeBook.id }));
      }, [activeBook && activeBook.id, draft.bookId]);

      const showError = state.error ? h('div', { className: 'psyn-err' }, state.error) : null;

      /* ---------------------------------------------------------- 脑图 */

      function renderMap() {
        const tree = buildTree(db, activeBook ? activeBook.id : '');
        if (!tree) return h('div', { className: 'psyn-empty' }, '还没有书。先去「书籍」页建一本，或在右上角载入示例数据。');
        const rows = flattenTree(tree, 0, [], collapsed);
        return h(
          'div',
          { className: 'psyn-card' },
          h('h4', null, '整体知识脉络：书 → 主题 → 概念（点子节点可跳到对应页面）'),
          h(
            'div',
            { className: 'psyn-map' },
            rows.map(({ node, depth }) => {
              const isCollapsed = !!collapsed[node.id];
              const hasKids = (node.children || []).length > 0;
              return h(
                'div',
                { key: node.id, className: 'psyn-node', 'data-d': String(Math.min(depth, 3)), style: { paddingLeft: depth * 16 } },
                h(
                  'span',
                  {
                    className: 'caret',
                    onClick: () => hasKids && setCollapsed((c) => ({ ...c, [node.id]: !isCollapsed })),
                  },
                  hasKids ? (isCollapsed ? '▶' : '▼') : '',
                ),
                h(
                  'span',
                  {
                    className: 'lbl',
                    onClick: () => {
                      if (node.id.startsWith('topic:')) {
                        setSelTopic(node.id.slice(6));
                        setView('topic');
                      } else if (node.id.startsWith('concept:')) {
                        setSelConcept(node.id.slice(8));
                        setView('concept');
                      } else if (node.id.startsWith('book:')) {
                        setSelBook(node.id.slice(5));
                        setView('book');
                      }
                    },
                  },
                  node.label,
                ),
                node.note ? h('span', { className: 'note' }, node.note) : null,
              );
            }),
          ),
          h('div', { className: 'psyn-hint', style: { marginTop: 8 } }, `共 ${db.fragments.length} 段原文 · ${db.concepts.length} 个概念 · ${db.topics.length} 个主题 · ${db.books.length} 本书`),
        );
      }

      /* ---------------------------------------------------------- 原文片段 */

      function renderFragments() {
        const list = db.fragments
          .filter((f) => {
            if (!query.trim()) return true;
            const q = query.trim();
            return f.text.includes(q) || (f.conceptIds || []).some((id) => (conceptById(db, id) || {}).name?.includes(q)) || String(f.note || '').includes(q);
          })
          .slice(0, 200);

        const conceptChips = db.concepts.slice(0, 60).map((c) =>
          h(Chip, {
            key: c.id,
            label: c.name,
            count: conceptCount[c.id] || 0,
            on: splitNames(draft.concepts).includes(c.name),
            onClick: () =>
              setDraft((d) => {
                const names = splitNames(d.concepts);
                const next = names.includes(c.name) ? names.filter((x) => x !== c.name) : [...names, c.name];
                return { ...d, concepts: next.join('，') };
              }),
          }),
        );

        return h(
          'div',
          null,
          h(
            'div',
            { className: 'psyn-card' },
            h('h4', null, '录入原文片段（逐字照抄一段完整观点，不要拆句）'),
            h(
              'div',
              { className: 'psyn-grid2', style: { marginBottom: 8 } },
              h(
                'select',
                {
                  className: 'psyn-in',
                  value: draft.bookId,
                  onChange: (e) => setDraft((d) => ({ ...d, bookId: e.target.value })),
                },
                db.books.length === 0 ? h('option', { value: '' }, '先建一本书') : null,
                db.books.map((b) => h('option', { key: b.id, value: b.id }, b.name)),
              ),
              h('input', {
                className: 'psyn-in',
                placeholder: '出处（可选）第3章 / p.87',
                value: draft.chapter,
                onChange: (e) => setDraft((d) => ({ ...d, chapter: e.target.value })),
              }),
            ),
            h('textarea', {
              className: 'psyn-in',
              placeholder: '把书里那一整段贴到这里……',
              value: draft.text,
              onChange: (e) => setDraft((d) => ({ ...d, text: e.target.value })),
            }),
            h('div', { className: 'psyn-grid2', style: { margin: '8px 0' } },
              h('input', {
                className: 'psyn-in',
                placeholder: '批注（可选）一句话：这段在说什么',
                value: draft.note,
                onChange: (e) => setDraft((d) => ({ ...d, note: e.target.value })),
              }),
              h('input', {
                className: 'psyn-in',
                placeholder: '核心概念（逗号分隔，可多选，点下面的 chip 即可加入）',
                value: draft.concepts,
                onChange: (e) => setDraft((d) => ({ ...d, concepts: e.target.value })),
              }),
            ),
            conceptChips.length > 0 ? h('div', { className: 'psyn-row', style: { marginBottom: 8 } }, conceptChips) : null,
            candidates.length > 0
              ? h(
                  'div',
                  { className: 'psyn-row', style: { marginBottom: 10, alignItems: 'center' } },
                  h('span', { className: 'psyn-hint' }, '模型给的候选：'),
                  candidates.map((c, i) =>
                    h(
                      'button',
                      { key: i, className: 'psyn-chip', title: c.why || '', onClick: () => addConceptName(c.name) },
                      '+ ' + c.name,
                    ),
                  ),
                  h('button', { className: 'psyn-b', style: { padding: '3px 8px' }, onClick: () => setCandidates([]) }, '清掉'),
                )
              : null,

            h(
              'div',
              { className: 'psyn-row' },
              h(
                'button',
                {
                  className: 'psyn-b psyn-primary',
                  disabled: busy,
                  onClick: () => {
                    if (!draft.bookId) return setError('先在「书籍」页建一本书，再来贴原文');
                    if (!String(draft.text || '').trim()) return setError('原文不能为空：逐字照抄一段完整观点');
                    mutate((next) => applyDraftToBook(next, draft));
                    setDraft({ bookId: draft.bookId, text: '', chapter: '', note: '', concepts: '' });
                  },
                },
                '存入片段',
              ),
              h(
                'button',
                {
                  className: 'psyn-b',
                  disabled: !String(draft.text || '').trim(),
                  title: '把这段原文和现有概念组织成给大模型用的提示词，复制到任何对话里都能得到严格格式的概念清单',
                  onClick: async () => {
                    const ok = await copyText(buildExtractPrompt(db, draft));
                    setFlash(ok ? '提示词已复制，粘到对话里即可' : '复制失败，请手动选择');
                  },
                },
                '复制提取提示词',
              ),
              h(
                'button',
                {
                  className: 'psyn-b',
                  disabled: extractBusy || !String(draft.text || '').trim(),
                  title: '直接调宿主 ctx.llm 抽概念（提示词可以在「设置」里改）',
                  onClick: doExtract,
                },
                extractBusy ? '提问中…' : 'AI 提概念',
              ),

              h('span', { className: 'psyn-hint' }, `本书已有 ${db.fragments.filter((f) => f.bookId === draft.bookId).length} 段`),
            ),
          ),
          h(
            'div',
            { className: 'psyn-card' },
            h(
              'div',
              { className: 'psyn-row', style: { marginBottom: 10 } },
              h('input', {
                className: 'psyn-in',
                style: { flex: 1 },
                placeholder: '在片段里搜索（正文 / 概念 / 批注）',
                value: query,
                onChange: (e) => setQuery(e.target.value),
              }),
              h('span', { className: 'psyn-hint' }, `${list.length} 段`),
            ),
            list.length === 0 ? h('div', { className: 'psyn-empty' }, '还没有片段。上面贴第一段试试。') : null,
            list.map((f) => {
              const isEditing = editingFragment && editingFragment.id === f.id;
              if (isEditing) {
                return h(
                  'div',
                  { className: 'psyn-frag', key: f.id },
                  h('textarea', {
                    className: 'psyn-in',
                    value: editingFragment.text,
                    onChange: (e) => setEditingFragment({ ...editingFragment, text: e.target.value }),
                  }),
                  h('div', { className: 'psyn-grid3', style: { marginTop: 8 } },
                    h('input', {
                      className: 'psyn-in',
                      value: editingFragment.chapter,
                      placeholder: '出处',
                      onChange: (e) => setEditingFragment({ ...editingFragment, chapter: e.target.value }),
                    }),
                    h('input', {
                      className: 'psyn-in',
                      value: editingFragment.concepts,
                      placeholder: '核心概念（逗号分隔）',
                      onChange: (e) => setEditingFragment({ ...editingFragment, concepts: e.target.value }),
                    }),
                    h('button', { className: 'psyn-b psyn-primary', onClick: () => {
                        const patch = editingFragment;
                        mutate((next) => {
                          const target = next.fragments.find((x) => x.id === patch.id);
                          if (!target) throw new Error('片段已不存在');
                          target.text = String(patch.text || '').trim();
                          if (!target.text) throw new Error('原文不能为空');
                          target.chapter = String(patch.chapter || '').trim();
                          target.conceptIds = Array.from(new Set(splitNames(patch.concepts).map((n) => ensureConcept(next, n)).filter(Boolean)));
                        });
                        setEditingFragment(null);
                      } }, '保存'),
                  ),
                  h('div', { className: 'psyn-row', style: { marginTop: 8 } },
                    h('button', { className: 'psyn-b', onClick: () => setEditingFragment(null) }, '取消'),
                  ),
                );
              }
              const book = byId(db.books, f.bookId);
              return h(
                'div',
                { className: 'psyn-frag', key: f.id },
                h('div', { className: 't' }, f.text),
                h(
                  'div',
                  { className: 'psyn-meta' },
                  h('span', null, `${book ? book.name : f.bookName || '未标书籍'}${f.chapter ? ` · ${f.chapter}` : ''}`),
                  h('span', null, f.id),
                  f.addedAt ? h('span', null, String(f.addedAt).slice(0, 10)) : null,
                ),
                (f.conceptIds || []).length > 0
                  ? h(
                      'div',
                      { className: 'psyn-row', style: { marginTop: 8 } },
                      (f.conceptIds || []).map((cid) =>
                        h(Chip, {
                          key: cid,
                          label: conceptName(db, cid),
                          onClick: () => {
                            setSelConcept(cid);
                            setView('concept');
                          },
                        }),
                      ),
                    )
                  : null,
                f.note ? h('div', { className: 'psyn-quote' }, f.note) : null,
                h(
                  'div',
                  { className: 'psyn-row', style: { marginTop: 8 } },
                  h('button', {
                    className: 'psyn-b',
                    onClick: () =>
                      setEditingFragment({
                        id: f.id,
                        text: f.text,
                        chapter: f.chapter || '',
                        concepts: (f.conceptIds || []).map((id) => conceptName(db, id)).join('，'),
                      }),
                  }, '编辑'),
                  h('button', {
                    className: 'psyn-b psyn-danger',
                    onClick: () => {
                      if (!window.confirm('删除这一段？')) return;
                      mutate((next) => {
                        next.fragments = next.fragments.filter((x) => x.id !== f.id);
                      });
                    },
                  }, '删除'),
                ),
              );
            }),
          ),
        );
      }

      /* ---------------------------------------------------------- 概念 */

      function renderConcepts() {
        const concepts = db.concepts.slice().sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh'));
        const detail = activeConcept
          ? db.fragments.filter((f) => (f.conceptIds || []).includes(activeConcept.id))
          : [];
        return h(
          'div',
          { className: 'psyn-col' },
          h(
            'div',
            { className: 'psyn-card' },
            h('h4', null, `概念 ${db.concepts.length}`),
            concepts.length === 0 ? h('div', { className: 'psyn-empty' }, '还没有概念。') : null,
            h(
              'ul',
              { className: 'psyn-list' },
              concepts.map((c) =>
                h(
                  'li',
                  { key: c.id },
                  h(
                    'button',
                    {
                      'data-on': activeConcept && activeConcept.id === c.id ? '1' : '0',
                      onClick: () => setSelConcept(c.id),
                    },
                    h('span', null, c.name),
                    h('span', { className: 'n' }, String(conceptCount[c.id] || 0)),
                  ),
                ),
              ),
            ),
          ),
          h(
            'div',
            null,
            !activeConcept
              ? h('div', { className: 'psyn-empty' }, '左边点一个概念，看它在哪些原文里被提到。')
              : h(
                  'div',
                  { className: 'psyn-card' },
                  h('h4', null, `概念 ${activeConcept.id}`),
                  h('div', { className: 'psyn-row', style: { marginBottom: 8 } },
                    h('input', {
                      className: 'psyn-in',
                      style: { flex: '1 1 160px' },
                      value: conceptEdit.name,
                      onChange: (e) => setConceptEdit({ ...conceptEdit, name: e.target.value }),
                    }),
                    h('input', {
                      className: 'psyn-in',
                      style: { flex: '1 1 140px' },
                      placeholder: '别名（逗号分隔）',
                      value: conceptEdit.aliases,
                      onChange: (e) => setConceptEdit({ ...conceptEdit, aliases: e.target.value }),
                    }),
                  ),
                  h('div', { className: 'psyn-row' },
                    h('input', {
                      className: 'psyn-in',
                      style: { flex: '1 1 200px' },
                      placeholder: '上位概念（逗号分隔名字）',
                      value: conceptEdit.parents,
                      onChange: (e) => setConceptEdit({ ...conceptEdit, parents: e.target.value }),
                    }),
                    h('button', {
                      className: 'psyn-b psyn-primary',
                      onClick: () =>
                        mutate((next) => {
                          const target = next.concepts.find((c) => c.id === activeConcept.id);
                          if (!target) throw new Error('概念已不存在');
                          const name = String(conceptEdit.name || '').trim();
                          if (!name) throw new Error('概念名不能为空');
                          target.name = name;
                          target.aliases = splitNames(conceptEdit.aliases);
                          target.parentIds = splitNames(conceptEdit.parents)
                            .map((n) => ensureConcept(next, n))
                            .filter((id) => id && id !== target.id);
                        }),
                    }, '保存'),
                    h('button', {
                      className: 'psyn-b psyn-danger',
                      onClick: () => {
                        if (!window.confirm(`删除概念「${activeConcept.name}」？片段不会删，只解除引用。`)) return;
                        mutate((next) => removeConcept(next, activeConcept.id));
                        setSelConcept('');
                      },
                    }, '删除概念'),
                  ),
                  h('div', { className: 'psyn-hint', style: { marginTop: 8 } },
                    `${detail.length} 段原文提到它` +
                      (conceptEdit.parents ? ` · 上位：${conceptEdit.parents}` : ''),
                  ),
                  detail.map((f) =>
                    h(
                      'div',
                      { className: 'psyn-frag', key: f.id, style: { marginTop: 10 } },
                      h('div', { className: 't' }, f.text),
                      h('div', { className: 'psyn-meta' },
                        h('span', null, `${byId(db.books, f.bookId)?.name || f.bookName || '未标书籍'}${f.chapter ? ` · ${f.chapter}` : ''}`),
                        h('button', {
                          className: 'psyn-b',
                          style: { padding: '0 6px', fontSize: 11 },
                          onClick: () => setView('fragment'),
                        }, '在片段里看看 →'),
                      ),
                      (f.conceptIds || []).filter((id) => id !== activeConcept.id).length > 0
                        ? h('div', { className: 'psyn-row', style: { marginTop: 8 } },
                            (f.conceptIds || []).filter((id) => id !== activeConcept.id).map((cid) =>
                              h(Chip, { key: cid, label: conceptName(db, cid), onClick: () => setSelConcept(cid) }),
                            ),
                          )
                        : null,
                    ),
                  ),
                ),
          ),
        );
      }

      /* ---------------------------------------------------------- 书籍 */

      function renderBooks() {
        const book = activeBook;
        const allTopics = db.topics;
        return h(
          'div',
          null,
          h(
            'div',
            { className: 'psyn-card' },
            h('h4', null, '新建一本书'),
            h(
              'div',
              { className: 'psyn-grid3' },
              h('input', { className: 'psyn-in', placeholder: '书名，如《社会心理学》', value: bookDraft.name, onChange: (e) => setBookDraft({ ...bookDraft, name: e.target.value }) }),
              h('input', { className: 'psyn-in', placeholder: '作者（可选）', value: bookDraft.author, onChange: (e) => setBookDraft({ ...bookDraft, author: e.target.value }) }),
              h(
                'button',
                {
                  className: 'psyn-b psyn-primary',
                  disabled: busy,
                  onClick: () => {
                    const name = bookDraft.name.trim();
                    if (!name) return setError('书名不能为空');
                    const id = uid('bk');
                    mutate((next) => {
                      next.books.push({
                        id,
                        name,
                        author: bookDraft.author.trim(),
                        topicIds: [],
                      });
                    });
                    setSelBook(id);
                    setBookDraft({ name: '', author: '' });
                  },
                },
                '创建',
              ),
            ),
          ),
          !book
            ? h('div', { className: 'psyn-empty' }, '还没有书。上面建一本，然后去「原文片段」贴原文。')
            : h(
                'div',
                { className: 'psyn-col' },
                h(
                  'div',
                  { className: 'psyn-card' },
                  h('h4', null, `书籍 ${db.books.length}`),
                  h(
                    'ul',
                    { className: 'psyn-list' },
                    db.books.map((b) =>
                      h(
                        'li',
                        { key: b.id },
                        h(
                          'button',
                          { 'data-on': b.id === book.id ? '1' : '0', onClick: () => setSelBook(b.id) },
                          h('span', null, b.name),
                          h('span', { className: 'n' }, `${db.fragments.filter((f) => f.bookId === b.id).length} 段`),
                        ),
                      ),
                    ),
                  ),
                ),
                h(
                  'div',
                  null,
                  h(
                    'div',
                    { className: 'psyn-card' },
                    h('h4', null, `当前：${book.name}`),
                    h(
                      'div',
                      { className: 'psyn-grid3' },
                      h('input', {
                        className: 'psyn-in',
                        value: bookNameEdit[book.id]?.name ?? book.name,
                        onChange: (e) => setBookNameEdit({ ...bookNameEdit, [book.id]: { ...(bookNameEdit[book.id] || {}), name: e.target.value } }),
                      }),
                      h('input', {
                        className: 'psyn-in',
                        placeholder: '作者',
                        value: bookNameEdit[book.id]?.author ?? book.author ?? '',
                        onChange: (e) => setBookNameEdit({ ...bookNameEdit, [book.id]: { ...(bookNameEdit[book.id] || {}), author: e.target.value } }),
                      }),
                      h('button', {
                        className: 'psyn-b',
                        onClick: () => {
                          const patch = bookNameEdit[book.id];
                          if (!patch) return;
                          mutate((next) => {
                            const target = next.books.find((b) => b.id === book.id);
                            if (!target) throw new Error('书已不存在');
                            if (patch.name !== undefined && String(patch.name).trim()) {
                              target.name = String(patch.name).trim();
                              for (const f of next.fragments) if (f.bookId === target.id) f.bookName = target.name;
                            }
                            if (patch.author !== undefined) target.author = String(patch.author).trim();
                          });
                          setBookNameEdit({ ...bookNameEdit, [book.id]: {} });
                        },
                      }, '保存书名/作者'),
                    ),
                    h('div', { className: 'psyn-hint', style: { marginTop: 8 } }, '主题（一本书可挂多个主题：点一下切换）'),
                    h(
                      'div',
                      { className: 'psyn-row', style: { marginTop: 4 } },
                      allTopics.length === 0 ? h('span', { className: 'psyn-hint' }, '还没建主题，去「主题」页新建。') : null,
                      allTopics.map((t) => {
                        const on = (book.topicIds || []).includes(t.id);
                        return h(Chip, {
                          key: t.id,
                          label: t.name,
                          on,
                          onClick: () =>
                            mutate((next) => {
                              const b = next.books.find((x) => x.id === book.id);
                              if (!b) throw new Error('书已不存在');
                              b.topicIds = toggle(b.topicIds, t.id);
                              syncTopicBooks(next);
                            }),
                        });
                      }),
                    ),
                    h(
                      'div',
                      { className: 'psyn-row', style: { marginTop: 10 } },
                      h('button', { className: 'psyn-b', onClick: () => { setDraft((d) => ({ ...d, bookId: book.id })); setView('fragment'); } }, '贴原文片段 →'),
                      h('span', { className: 'psyn-hint' }, `${db.fragments.filter((f) => f.bookId === book.id).length} 段 · ${db.concepts.length} 个概念`),
                      h('span', { className: 'psyn-spacer' }),
                      h('button', {
                        className: 'psyn-b psyn-danger',
                        onClick: () => {
                          if (!window.confirm(`删除《${book.name}》以及它的 ${db.fragments.filter((f) => f.bookId === book.id).length} 段原文？`)) return;
                          mutate((next) => removeBook(next, book.id));
                          setSelBook('');
                        },
                      }, '删除这本书'),
                    ),
                  ),
                ),
              ),
        );
      }

      /* ---------------------------------------------------------- 主题 */

      function renderTopics() {
        const topic = activeTopic;
        const bookChips = db.books.map((b) =>
          h(Chip, {
            key: b.id,
            label: b.name,
            on: !!(topic && (topic.bookIds || []).includes(b.id)),
            onClick: () =>
              topic &&
              mutate((next) => {
                const t = next.topics.find((x) => x.id === topic.id);
                if (!t) throw new Error('主题已不存在');
                t.bookIds = toggle(t.bookIds, b.id);
                const book = next.books.find((x) => x.id === b.id);
                if (!book) return;
                book.topicIds = toggle(book.topicIds || [], t.id);
              }),
          }),
        );

        const conceptChips = db.concepts.map((c) =>
          h(Chip, {
            key: c.id,
            label: c.name,
            count: conceptCount[c.id] || 0,
            on: !!(topic && (topic.conceptIds || []).includes(c.id)),
            onClick: () =>
              topic &&
              mutate((next) => {
                const t = next.topics.find((x) => x.id === topic.id);
                if (!t) throw new Error('主题已不存在');
                t.conceptIds = toggle(t.conceptIds || [], c.id);
              }),
          }),
        );

        return h(
          'div',
          null,
          h(
            'div',
            { className: 'psyn-card' },
            h('h4', null, '新建主题'),
            h(
              'div',
              { className: 'psyn-row' },
              h('input', {
                className: 'psyn-in',
                style: { flex: 1 },
                placeholder: '主题，如「自我」「归因」',
                value: topicDraft.name,
                onChange: (e) => setTopicDraft({ name: e.target.value }),
              }),
              h(
                'button',
                {
                  className: 'psyn-b psyn-primary',
                  disabled: busy,
                  onClick: () => {
                    const name = topicDraft.name.trim();
                    if (!name) return setError('主题名不能为空');
                    const id = uid('tp');
                    mutate((next) => {
                      next.topics.push({ id, name, note: '', bookIds: [], conceptIds: [] });
                    });
                    setSelTopic(id);
                    setTopicDraft({ name: '' });
                  },
                },
                '创建',
              ),
            ),
          ),
          !topic
            ? h('div', { className: 'psyn-empty' }, '还没有主题。上面新建一个。')
            : h(
                'div',
                { className: 'psyn-col' },
                h(
                  'div',
                  { className: 'psyn-card' },
                  h('h4', null, `主题 ${db.topics.length}`),
                  h(
                    'ul',
                    { className: 'psyn-list' },
                    db.topics.map((t) =>
                      h(
                        'li',
                        { key: t.id },
                        h(
                          'button',
                          { 'data-on': t.id === topic.id ? '1' : '0', onClick: () => setSelTopic(t.id) },
                          h('span', null, t.name),
                          h('span', { className: 'n' }, String((t.bookIds || []).length)),
                        ),
                      ),
                    ),
                  ),
                ),
                h(
                  'div',
                  { className: 'psyn-card' },
                  h('div', { className: 'psyn-hint' }, '主题名'),
                  h(
                    'div',
                    { className: 'psyn-grid3' },
                    h('input', {
                      className: 'psyn-in',
                      value: topicNameEdit[topic.id]?.name ?? topic.name,
                      onChange: (e) => setTopicNameEdit({ ...topicNameEdit, [topic.id]: { ...(topicNameEdit[topic.id] || {}), name: e.target.value } }),
                    }),
                    h('input', {
                      className: 'psyn-in',
                      placeholder: '备注',
                      value: topicNameEdit[topic.id]?.note ?? topic.note ?? '',
                      onChange: (e) => setTopicNameEdit({ ...topicNameEdit, [topic.id]: { ...(topicNameEdit[topic.id] || {}), note: e.target.value } }),
                    }),
                    h('button', {
                      className: 'psyn-b',
                      onClick: () => {
                        const patch = topicNameEdit[topic.id];
                        if (!patch) return;
                        mutate((next) => {
                          const t = next.topics.find((x) => x.id === topic.id);
                          if (!t) throw new Error('主题已不存在');
                          if (patch.name !== undefined && String(patch.name).trim()) t.name = String(patch.name).trim();
                          if (patch.note !== undefined) t.note = String(patch.note).trim();
                        });
                        setTopicNameEdit({ ...topicNameEdit, [topic.id]: {} });
                      },
                    }, '保存'),
                  ),
                  h('div', { className: 'psyn-hint', style: { marginTop: 10 } }, '包含的书籍（N:N，点一下切换）'),
                  h('div', { className: 'psyn-row', style: { marginTop: 4 } }, bookChips.length ? bookChips : h('span', { className: 'psyn-hint' }, '还没建书。')),
                  h('div', { className: 'psyn-hint', style: { marginTop: 10 } }, '包含的概念（脑图里挂在这个主题下面）'),
                  h('div', { className: 'psyn-row', style: { marginTop: 4 } }, conceptChips.length ? conceptChips : h('span', { className: 'psyn-hint' }, '还没建概念。')),
                  h(
                    'div',
                    { className: 'psyn-row', style: { marginTop: 12 } },
                    h('span', { className: 'psyn-spacer' }),
                    h('button', {
                      className: 'psyn-b psyn-danger',
                      onClick: () => {
                        if (!window.confirm(`删除主题「${topic.name}」？`)) return;
                        mutate((next) => removeTopic(next, topic.id));
                        setSelTopic('');
                      },
                    }, '删除主题'),
                  ),
                ),
              ),
        );
      }

      /* ---------------------------------------------------------- 框架 */

      function renderCalls() {
        return h(
          'div',
          { className: 'psyn-card' },
          h(
            'div',
            { className: 'psyn-row', style: { justifyContent: 'space-between', alignItems: 'center' } },
            h('h4', null, '最近的模型调用'),
            h(
              'div',
              { className: 'psyn-row', style: { gap: 8 } },
              h('button', { className: 'psyn-b', disabled: callsBusy, onClick: loadCalls }, callsBusy ? '读取中…' : '刷新'),
              h(
                'button',
                {
                  className: 'psyn-b',
                  disabled: !calls.length,
                  onClick: async () =>
                    setFlash((await copyText(JSON.stringify(calls[0], null, 2))) ? '已复制最近一次调用' : '复制失败'),
                },
                '复制最近一次',
              ),
            ),
          ),
          h(
            'div',
            { className: 'psyn-hint', style: { marginBottom: 8, lineHeight: 1.7 } },
            '每点一次「AI 提概念」就记一条：用的哪个模型、提示词多长、拿到多少字、结束原因、错误原文。',
            h('br'),
            '不含原文和完整回复，存在 读书笔记/llm-calls.json，只留最近 20 条。',
          ),
          calls.length
            ? h(
                'div',
                { className: 'psyn-list' },
                calls.map((entry, index) =>
                  h(
                    'div',
                    { key: 'call-' + index, className: 'psyn-frag', style: { padding: '8px 0' } },
                    h(
                      'div',
                      { className: 'psyn-row', style: { gap: 8, flexWrap: 'wrap' } },
                      h('span', { className: 'psyn-chip', 'data-on': entry.ok ? '1' : '0' }, entry.ok ? '成功' : '失败'),
                      h('span', { className: 'psyn-sub' }, new Date(entry.at).toLocaleString('zh-CN', { hour12: false })),
                      h('span', { className: 'psyn-sub' }, `${entry.ms} ms`),
                      h('span', { className: 'psyn-sub' }, `${entry.provider || '默认'} / ${entry.model || '默认'}`),
                      h('span', { className: 'psyn-sub' }, `maxTokens ${entry.maxTokens}`),
                    ),
                    h(
                      'div',
                      { className: 'psyn-sub', style: { marginTop: 4 } },
                      `提示词 ${entry.promptChars} 字 → 正文 ${entry.outputChars} 字` +
                        (entry.reasoningChars ? `，思考 ${entry.reasoningChars} 字` : '') +
                        `，finish=${entry.finish || '无'}`,
                    ),
                    entry.error
                      ? h('div', { className: 'psyn-sub', style: { marginTop: 4, color: '#b3261e' } }, entry.error)
                      : null,
                    entry.finishChunk
                      ? h(
                          'details',
                          { style: { marginTop: 4 } },
                          h('summary', { className: 'psyn-hint' }, '结束分片原文'),
                          h(
                            'pre',
                            {
                              className: 'psyn-sub',
                              style: { whiteSpace: 'pre-wrap', wordBreak: 'break-all', margin: '6px 0 0', fontSize: 11 },
                            },
                            entry.finishChunk,
                          ),
                        )
                      : null,
                  ),
                ),
              )
            : h('div', { className: 'psyn-empty' }, '还没有调用记录。点一次「AI 提概念」就会有了。'),
        );
      }

      function renderSettings() {
        const file = state.root ? state.root + '/插件设置.json' : '插件设置.json';
        return h(
          'div',
          { className: 'psyn-card' },
          h('h4', null, '「AI 提概念」的提示词与模型'),
          h(
            'div',
            { className: 'psyn-hint', style: { marginBottom: 8, lineHeight: 1.7 } },
            '面板里的「AI 提概念」调用宿主提供的 ctx.llm（你自己 profile 里配的那个模型），不会额外请求别处。',
            h('br'),
            '可用变量：{{CONCEPTS}} 是现有概念清单，{{TEXT}} 是这次贴的原文。',
            h('br'),
            '提示词要求模型只输出 JSON（concepts 数组），返回的 name 会变成候选 chip，点一下才写进片段。',
          ),
          h('div', { className: 'psyn-hint', style: { marginBottom: 4 } }, '提示词'),
          h('textarea', {
            className: 'psyn-in',
            style: { minHeight: 280, fontFamily: 'ui-monospace, Consolas, monospace', lineHeight: 1.6 },
            value: promptDraft,
            onChange: (e) => setPromptDraft(e.target.value),
          }),
          h(
            'div',
            { className: 'psyn-row', style: { marginTop: 10 } },
            h('span', { className: 'psyn-hint', style: { minWidth: 74 } }, 'provider'),
            h('input', {
              className: 'psyn-in',
              style: { flex: 1 },
              placeholder: '留空 = 用 profile 的默认 route（一般是 deepseek-official）',
              value: providerDraft,
              onChange: (e) => setProviderDraft(e.target.value),
            }),
          ),
          h(
            'div',
            { className: 'psyn-row', style: { marginTop: 8 } },
            h('span', { className: 'psyn-hint', style: { minWidth: 74 } }, 'model'),
            h('input', {
              className: 'psyn-in',
              style: { flex: 1 },
              placeholder: '留空 = 用该 provider 的默认模型',
              value: modelDraft,
              onChange: (e) => setModelDraft(e.target.value),
            }),
            h('span', { className: 'psyn-hint', style: { minWidth: 60 } }, 'maxTokens'),
            h('input', {
              className: 'psyn-in',
              style: { width: 90 },
              value: maxTokensDraft,
              onChange: (e) => setMaxTokensDraft(e.target.value),
            }),
          ),
          h(
            'div',
            { className: 'psyn-row', style: { marginTop: 12 } },
            h('button', { className: 'psyn-b psyn-primary', disabled: busy, onClick: () => saveSettings() }, '保存设置'),
            h('button', { className: 'psyn-b', onClick: () => saveSettings({ extractPrompt: '' }) }, '恢复默认提示词'),
            h('span', { className: 'psyn-hint' }, '设置文件：' + file),
          ),
        );
      }

      const counts = {
        map: db.books.length ? 1 : 0,
        settings: 0,
        concept: db.concepts.length,
        fragment: db.fragments.length,
        book: db.books.length,
        topic: db.topics.length,
      };
      const tabs = [
        ['map', '脑图'],
        ['concept', '概念'],
        ['fragment', '原文片段'],
        ['book', '书籍'],
        ['topic', '主题'],
        ['settings', '设置'],
      ];

      const body = state.loading
        ? h('div', { className: 'psyn-empty' }, '读取中……')
        : view === 'map'
          ? renderMap()
          : view === 'fragment'
            ? renderFragments()
            : view === 'concept'
              ? renderConcepts()
              : view === 'book'
                ? renderBooks()
                : view === 'settings'
                  ? h('div', { style: { display: 'grid', gap: 12 } }, renderSettings(), renderCalls())
                  : renderTopics();

      return h(
        'div',
        { className: 'psyn' },
        h(
          'div',
          { className: 'psyn-head' },
          h('span', { className: 'psyn-dot' }),
          h('span', { className: 'psyn-title' }, '读书笔记'),
          activeBook ? h('span', { className: 'psyn-sub' }, `《${activeBook.name}》`) : null,
          h('span', { className: 'psyn-spacer' }),
          flash ? h('span', { className: 'psyn-ok' }, flash) : null,
          busy ? h('span', { className: 'psyn-hint' }, '保存中…') : null,
          h(
            'button',
            {
              className: 'psyn-b',
              disabled: checkBusy || installBusy,
              title: '问一次 GitHub：main 的最新提交与版本',
              onClick: async () => {
                setCheckBusy(true);
                try {
                  const res = await fetch(`${UPDATE}?force=1&t=${Date.now()}`, { headers: { accept: 'application/json' }, cache: 'no-store' });
                  const json = await res.json().catch(() => ({}));
                  setUpdateInfo(json);
                  if (!json.ok) setError(`检查更新失败：${json.error || res.status}`);
                } catch (error) {
                  setError(`检查更新失败：${error instanceof Error ? error.message : error}`);
                } finally {
                  setCheckBusy(false);
                }
              },
            },
            checkBusy ? '检查中…' : '检查更新',
          ),
          updateInfo && updateInfo.ok
            ? h(
                'span',
                {
                  className: 'psyn-hint',
                  style: { display: 'inline-flex', alignItems: 'center', gap: 6 },
                  title: updateInfo.hasUpdate
                    ? `远端 ${updateInfo.latest}｜${updateInfo.sha} ${updateInfo.message}`
                    : `远端 main ${updateInfo.sha}（${String(updateInfo.date).slice(0, 10)}）`,
                },
                updateInfo.pending
                  ? `已下载 v${updateInfo.installed}，重启后生效`
                  : updateInfo.hasUpdate
                  ? `有新版 v${updateInfo.latest}`
                  : `已是最新 v${updateInfo.current}`,
                updateInfo.hasUpdate && !updateInfo.pending
                  ? h(
                      'span',
                      { className: 'psyn-hint', style: { fontSize: 11 }, title: String(updateInfo.message || '') },
                      `${updateInfo.sha} · ${String(updateInfo.message || '').slice(0, 34)}`,
                    )
                  : h(
                      'span',
                      { className: 'psyn-hint', style: { fontSize: 11 } },
                      '检查于 ' +
                        new Date(updateInfo.checkedAt).toLocaleTimeString('zh-CN', {
                          hour12: false,
                          hour: '2-digit',
                          minute: '2-digit',
                        }),
                    ),
                updateInfo.hasUpdate && !updateInfo.pending
                  ? h(
                      'button',
                      {
                        className: 'psyn-b',
                        disabled: installBusy || checkBusy,
                        title: '调用宿主的包管理器，把包更新到远端 main 的最新提交（可能要一两分钟）',
                        onClick: async () => {
                          setInstallBusy(true);
                          setFlash('正在安装，可能要一两分钟…');
                          try {
                            const json = await call('update');
                            if (!json.ok || json.application === 'failed') {
                              setError(`更新失败：${json.error || json.application || '未知原因'}`);
                              setUpdateInfo((prev) => (prev ? { ...prev, hasUpdate: true } : prev));
                            } else if (json.application === 'none') {
                              setUpdateInfo((prev) => (prev ? { ...prev, hasUpdate: false } : prev));
                              setFlash('已是最新版本');
                            } else {
                              setUpdateInfo((prev) =>
                                prev ? { ...prev, hasUpdate: false, pending: true, installed: json.installed || json.version } : prev,
                              );
                              setFlash(
                                json.restart
                                  ? `已下载 v${json.installed || json.version}，重启应用后生效`
                                  : `已更新到 v${json.version}`,
                              );
                            }
                          } catch (error) {
                            setError(`更新失败：${error instanceof Error ? error.message : error}`);
                          } finally {
                            setInstallBusy(false);
                          }
                        },
                      },
                      installBusy ? '更新中…' : `更新到 v${updateInfo.latest}`,
                    )
                  : null,
              )
            : null,
          h('button', { className: 'psyn-b', onClick: refresh, disabled: busy }, '刷新'),
          db.books.length === 0
            ? h('button', {
                className: 'psyn-b',
                disabled: busy,
                onClick: async () => {
                  setBusy(true);
                  try {
                    const json = await call('sample', { persist: true });
                    if (json.db) setDb(json.db);
                    setFlash('已载入示例数据');
                  } catch (error) {
                    setError(error instanceof Error ? error.message : String(error));
                  } finally {
                    setBusy(false);
                  }
                },
              }, '载入示例')
            : null,
        ),
        h(
          'div',
          { className: 'psyn-tabs' },
          tabs.map(([id, label]) =>
            h(
              'button',
              { key: id, className: 'psyn-tab', 'data-on': view === id ? '1' : '0', onClick: () => setView(id) },
              label,
              h('span', { className: 'n' }, String(counts[id] || 0)),
            ),
          ),
        ),
        h(
          'div',
          { className: 'psyn-body' },
          showError,
          body,
          state.file
            ? h('div', { className: 'psyn-hint', style: { marginTop: 14, opacity: 0.75 } }, `数据文件：${state.file}`)
            : null,
        ),
      );
    }

    /* ------------------------------------------------------------ 图标 */

    function PanelIcon({ size }) {
      const s = Number.isFinite(size) && size > 0 ? Math.min(size, 18) : 15;
      return h(
        'svg',
        { width: s, height: s, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', { d: 'M3 2.6h7.2a2.8 2.8 0 0 1 2.8 2.8v8H5.8A2.8 2.8 0 0 1 3 10.6z', stroke: 'currentColor', strokeWidth: 1.2, strokeLinejoin: 'round' }),
        h('path', { d: 'M6 6.2h4M6 8.8h4', stroke: 'currentColor', strokeWidth: 1.1, strokeLinecap: 'round' }),
      );
    }

    /* ------------------------------------------------------------ 装配 */

    exports.inject = ['slots'];
    exports.apply = (ctx) => {
      ensureStyle();
      ctx.slots.register({ name: 'sidebar.panellist', id: 'reading-notes', order: 23, label: '读书笔记' }, PanelIcon);
      ctx.slots.register({ name: 'main', key: 'reading-notes' }, Panel);
    };

    return module.exports;
  },
});
