# dsh-reading-notes

给 [DSH（DeepSeek Harness）](https://github.com/deepseek-ai) 的读书笔记插件。不按书的章节做笔记，而是按你要的两种形态组织：

1. **整体知识脉络**（脑图）：书 → 主题 → 概念；
2. **原文片段 + 核心概念 的二元索引**：从任意一个核心概念出发，能看到它在哪些原文片段里被提到过。

面板里可以直接建书、建主题、贴原文、勾概念，不需要编辑任何文件。

## 关系模型

| 关系 | 基数 | 存在哪里 |
| --- | --- | --- |
| 主题 ↔ 书籍 | N : N | `topics[].bookIds` ⇄ `books[].topicIds`（自动镜像） |
| 书籍 → 原文片段 | 1 : N | `fragments[].bookId` |
| 原文片段 ↔ 核心概念 | N : N | `fragments[].conceptIds` |
| 概念 → 上位概念 | N : N | `concepts[].parentIds`（只影响脑图分层） |

一个「原文片段」= 表达同一个主题 / 观点的一整段话，由你整段贴进来，插件不替你拆句。

## 安装

DSH 里通过 bundle 安装，spec 用 GitHub 仓库：

```
github:HarmonicOdyssey/dsh-reading-notes
```

装完在插件列表里启用 `dsh-reading-notes`，侧边栏会出现「读书笔记」入口（一个书页图标），点它打开主工作区的面板。

命令行安装（`$DSH_HOME/profiles/<name>` 下）：

```bash
dsh plugin --profile <name> add github:HarmonicOdyssey/dsh-reading-notes
```

> **手工拷贝目录不算安装。** DSH 桌面版按 pnpm 装出来的布局解析 bundle 条目：只把包拷进 `node_modules` 再手改 `package.json`，条目在 import 阶段就会失败，而宿主只报一句笼统的 `SyntaxError: Invalid or unexpected token`。真装不上时，在 profile 目录里跑一次自带 pnpm 让布局重建：
>
> ```bash
> node <DSH>/resources/runtime/primary-runtime/dependencies/pnpm/bin/pnpm.cjs install --force --no-frozen-lockfile
> ```

## 数据放在哪

每个工作目录一份 JSON，明文、可 diff、可以直接用别的工具打开：

```
<工作目录>/读书笔记/读书笔记.json
```

面板显示的文件路径就是实际写入的位置。首次打开时如果文件不存在，会得到一份空库；右上角「载入示例」可以灌入一份示例数据（《社会心理学》的 4 段原文）看效果。

结构：

```jsonc
{
  "version": 1,
  "updatedAt": "2026-12-09T09:00:00.000Z",
  "books":     [{ "id": "bk-...", "name": "", "author": "", "parts": [{ "id": "pt-...", "title": "", "topicIds": [] }] }],
  "topics":    [{ "id": "tp-...", "name": "", "note": "", "bookIds": [], "conceptIds": [] }],
  "concepts":  [{ "id": "c-...",  "name": "", "aliases": [], "parentIds": [] }],
  "fragments": [{ "id": "fg-...", "bookId": "", "bookName": "", "chapter": "", "note": "", "text": "", "conceptIds": [], "addedAt": "" }]
}
```

写入是「临时文件 + rename」的原子替换；落盘前会把悬空引用（指向已删除的书 / 概念 / 主题）清掉。

## 六个页签

- **脑图**：书 → 主题 → 概念，节点可折叠，点概念 / 主题 / 书可以跳过去。
- **概念**：左边概念列表带「被提到几次」，右边是它的定义、别名、上位概念，以及**所有提到它的原文片段**——这就是第二种笔记形态的入口。
- **原文片段**：贴原文（逐字），可写出处 / 批注，概念用逗号分隔或点 chip 加入；列表可搜索、可编辑、可删。
  录入框旁的「复制提取提示词」把原文、现有概念清单、输出格式拼成一段提示词，粘到任何大模型里，回来就是一份 JSON 概念清单（name / aka / parent / why），照着点 chip 即可。
- **书籍**：建书、改书名 / 作者、点 chip 挂主题（主题↔书 N:N）、跳去贴片段。
- **主题**：建主题、写备注、勾选它包含哪些书、哪些概念。
- **设置**：「AI 提概念」用的提示词、provider、model、maxTokens。

## 接口（面板用的两个同源路由）

```
GET  /dsh-reading-notes/state.json   -> { ok, root, file, exists, db, pid }
GET  /dsh-reading-notes/update.json  -> { ok, current, latest, sha, date, message, hasUpdate }
GET  /dsh-reading-notes/llm-calls.json -> { ok, file, calls: [...] }（最近 20 次模型调用，只读）
POST /dsh-reading-notes/api          -> { op: "save" | "sample" | "clear" | "update" | "settings" | "extract", ... }
```

`POST` 必须带 `x-psyn: 1` 头，且 `Origin` 与 `Host` 同源，否则 403（挡 CSRF）。`op: "save"` 收整库：`{ op: "save", db }`。

## AI 提概念（走宿主 ctx.llm）

贴完原文，点录入框下面的「AI 提概念」：host 侧调用 `ctx.llm.stream(...)`，把提示词（含现有概念清单）发给当前 profile 配的模型，要求它只回 JSON：

```json
{"concepts":[{"name":"认知失调","aliases":["cognitive dissonance"],"why":"这句话里它指什么"}]}
```

返回的每个 `name` 变成一枚候选 chip，**点一下才写进片段的输入框**，再点「存入片段」才算落盘。模型只给建议，不直接改你的库。

为什么不自己发 HTTP：`@deepseek-ai/dsh-llm` 是官方文档里「进入提供方适配器的唯一受支持路径」，凭据、路由、重试、配额错误码都由它统一处理；插件绕过它直连 API 等于把账号和限流逻辑复制一份。

提示词在「设置」页改，存到数据目录的 `插件设置.json`。两个变量：

- `{{CONCEPTS}}` → 现有概念名（逗号顿号连成的清单），让模型优先复用你已有的写法；
- `{{TEXT}}` → 这次贴的原文。

模型没返回合法 JSON、超时（90 秒）、只输出思考、或当前环境没暴露 `ctx.llm`，面板会直接说原因，不会静默失败。

### 调用留痕

每次调用都会往 `读书笔记/llm-calls.json` 写一条记录（最多 20 条），「设置」页的「最近的模型调用」卡片就是它的可视化：时间、耗时、provider/model、maxTokens、提示词与正文字数、思考字数、`finish` 原因、错误原文、以及完整的结束分片。

记的是"这次调用长什么样"，不存原文和完整回复，所以可以放心把这条记录整段发给别人排查。
## 检查更新与一键更新

面板头部有两个动作：

- **检查更新**：问一次 GitHub 的 `commits/main` 与 `raw/main/package.json`，跟本地版本比，结果缓存 10 分钟。只读，不改任何东西。
- **更新到 vX**：有新版时才出现。它调用**宿主自己的包管理器**（`pluginManager.installBundle`，和官方 updater 插件同一条路），spec 钉到远端具体 commit：

  ```
  github:HarmonicOdyssey/dsh-reading-notes#<commit-sha>
  ```

  钉 commit 是有意的：同一个 spec 重装会被 pnpm 判成"已安装"而什么都不做，只有 spec 变了才会真去取包。

安装结果会就地显示：

| `application` | 面板显示 | 你要做的事 |
| --- | --- | --- |
| `applied` / `restart-required` | 已更新到 vX，重启应用后生效 | 重启一次 |
| `none` | 已是最新版本 | 无 |
| `failed` / `unsupported` | 更新失败：… | 看提示，或走下面的终端命令 |

宿主没有开放 `pluginManager`（比如某些精简运行环境）时，按钮会直接告诉你用终端装，不会假装成功：

```bash
dsh plugin --profile desktop add github:HarmonicOdyssey/dsh-reading-notes
```

  更新只替换这个插件自己的包，不动 DSH 本体，也不会自动重启应用。

## 开发

```bash
node test/host.test.mjs       # host 入口：路由、示例、整库保存、悬空引用、双向镜像、CSRF
node test/update.test.mjs     # 一键更新：无安装器时给命令、有新版时真调 installBundle 且 spec 钉 commit
npm i --no-save react@18 react-dom@18 jsdom
node test/client.smoke.mjs    # 客户端：jsdom 里挂面板，点五个页签，点 chip 触发保存
```

`host.test.mjs` 不需要 DSH 运行时：它把 `index.js` 当普通 ESM 加载，用假的 `ctx` 抓住 `webServer.register` 的 handler，再按面板的真实请求顺序打一遍。`client.smoke.mjs` 用假的 `window.__ModuleLoader__` 拿到模块导出，再把面板挂到 jsdom 上（需要 react / react-dom / jsdom）。

## 显示名与图标

插件清单里显示的名字不来自 `package.json` 的 `name`，而是 `locale/*.json` 里的 `meta.title`：

```json
{ "meta": { "title": "读书笔记", "description": "……" } }
```

中英文各一份（`locale/zh.json`、`locale/en.json`），并通过 `exports["./locale/*.json"]` 暴露；缺了这两样，插件清单会退回显示包名（`dsh-reading-notes`）。图标同理走 `exports["./icon"]` → `icon.svg`。

## 已知边界

- 数据是「每个工作目录一份」，跨工作区不共享；面板按「上次保存过的目录 → 进程 cwd」定位，换目录后第一次保存会把新目录记下来。
- 面板只做手工录入与整理；批量导入 / 导出没有做，直接读写 JSON 即可。
- 概念合并（两个概念其实是同一个）目前靠手动改别名 + 删除，没有自动去重。
- 「更新到 vX」装完必须重启应用才生效：bundle 在启动时装载，中途换文件不会热替换。

## License

MIT
