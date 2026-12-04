# dsh-memory-atlas

[![npm version](https://img.shields.io/npm/v/dsh-memory-atlas.svg)](https://www.npmjs.com/package/dsh-memory-atlas)
[![license](https://img.shields.io/npm/l/dsh-memory-atlas.svg)](LICENSE)

> 给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的记忆**图册**——一张地图，不是正文仓库。
> 一行一条指针：词 / 一句话 / 出处。它不存正文，只回答「这件事记在哪」。

大多数"记忆插件"的做法是：把记得的东西全塞进系统提示。东西一多，上下文就爆；一旦压缩，理由先丢。
这个包换一种做法——**平时只带一张几十行的地图，需要细节时按指针去取**。

## 它解决什么

| 痛点 | 这里的做法 |
|---|---|
| 上下文一压缩，"上次为什么这么定"就没了 | 判断留在原来的记忆库，这里只留一行指针，压不掉 |
| 记得很多，真要用时一条也想不起来 | 每轮注入最近 30 天的地图；提到关键词就 `index_search` 按词找出处 |
| 翻旧事要重读全部历史 | 先查地图 → 命中后按出处只读那一条，成本从 O(全部) 降到 O(一条) |
| 不知道自己到底记了什么、哪条还准 | 索引是纯文本：能 grep、能 diff、能备份；失效指针会被标出来 |

**它是什么**：目录层、路由层、事件层。
**它不是什么**：不是记忆库本身，不做语义判断、不做向量检索、不替你改写原文。这些留给 chain / mnemon 或你自己的后端。

## 结构

```
你的一句话
   │
   ├─ 记忆库（chain / mnemon / 任意 JSONL）── 完整判断、依据、结论
   │        ▲
   │        │ 按出处取（chain:<id> / mem:<id> / event:<卡> / 文件路径）
   │        │
   └─ 地图（本包）── 每轮注入 ≤ 40 行 / ≤ 2600 字
            │
            └─ index_search：按词找到指针 → 再决定要不要展开原文
```

三件事各归各：**记忆库负责"是什么"，地图负责"在哪"，事件卡负责"这件事从头到尾发生了什么"**。

## 片段怎么变成事件卡

聊天里真正值得留的是"一件事"，不是"今天说了很多话"。装好这个插件就够，不用另装插件，按三步走：

1. **筛**：纯应答（"好的""嗯嗯""哈哈哈"）、寒暄、太短、只有标点的片段直接丢掉；
   **纯情绪**（"晚安""萌的呀""抱抱"这类只表态度、没有动作也没有时间的）也丢掉——那属于人格/情绪系统的原料，不进地图。
   宿主注入的内容（`<system-reminder>`、运行时快照、别的插件的复核提示）一律不算"你说过的话"。
2. **归并**：按 90 分钟断句、按两个以上共同关键词聚团；同一件事散在好几天也能并到一组。
3. **确认**：一组候选不会自动变成卡，而是挂在 `pending.jsonl` 里，由模型读样本、
   起一个具体标题、写一句话，再调 `event_file` 落卡并补一行索引——或者用 `event_discard` 丢掉。

**事件不要求"聊得多"**。一句话只要说清了"什么时候 + 做了什么"（比如"上个月和朋友出去吃饭"）
就能成候选；反过来，"这样子改完""重启好啦"这种过程播报，哪怕带动作词也不收。

每张卡带三样东西，方便以后找回来：

- `类型`：`事件`（已经发生）/ `计划`（将来要做）/ `项目`（跨多个日子的长期事）；
- `时间`：卡上写的"上个月""下周"会按片段自己的日期落成具体日（2026-11-01 / 2026-12-07），
  计划卡在注入里会标 `·计划`，索引日期也用计划日，方便提前看到；
- `标签`：2–4 个词。卡名起歪了不致命，按标签还能找到同一件事。

这样做的原因：自动写卡一旦分类错，污染的是长期地图，修起来比漏记贵得多。
代码只负责"这像不像一件事"，标题和结论留给当场读得懂上下文的那一方。

三种模式（`digestMode`）：

| 值 | 行为 | 适合谁 |
|---|---|---|
| `agent`（默认） | 只产候选，模型/人确认后成卡 | 想保证地图干净的人 |
| `rules` | 直接成卡，标题取高频关键词 | 没人管、也要有卡可看的人 |
| `off` | 完全关闭 | 只手动 `event_log` 的人 |

没有片段源时归档自动不跑，其余功能照常。默认的片段源就是内置的会话档，所以新机器装完就能用。

### 片段从哪来（不依赖别的插件）

默认直接读 **DSH 自己落的会话档**：`$DSH_HOME/sessions/` 下的 `session*.jsonl.zstd`。
这些文件是追加写的——每条记录一个独立的 zstd 帧，插件按块头算出帧边界，
每个文件记一个字节游标，下一轮只解新写进来的帧。10 MB 的长会话第一次全解约几百毫秒，
之后基本为零。不 import 任何第三方代码，也不需要装 chain。

`fragmentSource` 决定用哪个源：

| 值 | 行为 |
|---|---|
| `auto`（默认） | 先用内置会话档；会话档一条都给不出时才退回 `chainFile`（老版 DSH、`DSH_HOME` 被挪走） |
| `session` | 只用内置会话档 |
| `chain` | 只用 `dsh-chain` 的片段库 |
| `off` | 不取片段，只手动 `event_log` |

两个要知道的行为：

- **第一次跑只记基线**：不把过去的聊天翻成一批旧卡，游标从各档末尾开始，从这之后的新对话才产候选。
  想主动回扫就调 `event_digest(source: "session")`。
- **只读最近 `sessionScanDays` 天动过的会话档**；助手的话默认不入片段（`includeAssistant`）——
  计划和经历几乎都在用户这边，助手的长解释只会加噪。

### 同一件事别开第二张卡：`mergePolicy`

聊"索引插件"可能起出"索引插件""索引补覆盖""记忆索引改造"三个名字，分散成三张卡，地图就废了。
落卡前会先拿候选的**标题 + 标签**和已有卡比：

- 同名，或单标签候选命中同名标签 → 算**有把握**，直接并进那张卡（补一行时间线，索引词用旧卡名）；
- 多标签候选必须同一张卡命中 ≥2 个标签才算有把握，避免一句话横跨两件事被硬并；
- 打平（几张卡同分）永远不猜。

有把握时怎么并、拿不准时怎么办，由 `mergePolicy` 决定：

| 值 | 行为 | 适合谁 |
|---|---|---|
| `ask`（默认） | 拿不准就**挂起**，候选上带 `suggestCard`，由模型/人一句 `event_file(title=建议卡名)` 决定并还是新建 | 想让地图一直干净、不怕多问一句 |
| `conservative` | 拿不准也**并进最相近的那张卡** | 宁可有几张卡糊在一起，也不要一地碎卡 |

`conservative` 只影响弱命中 / 打平；连一个标签都没命中时仍按 `digestMode` 走（`rules` 建新卡，`agent` 挂起）。
两种策略都会在追加到已关闭的卡时把它改回 `open`——有新进展就不该继续关着。

## 安装

### 要求

| 项 | 要求 | 为什么 |
|---|---|---|
| DSH | `>= 0.2.1-rc.2`（在 `0.2.2-rc.1` 上实测） | 用了 0.2.x 的 `dsh.client` 浏览器半区与插件页 slot；更老的版本没有这两个接口，装了不会出现配置页，工具也可能挂不上 |
| Node | `>= 22.15` | 会话档逐帧解压和 `node:test` 跑回归都要；`memory_doctor` 第一项会检查 |
| `@deepseek-ai/schemastery` | 可选 | 装了才有图形设置页；不装也能跑，全部走默认值 |
| `dsh-chain` | 可选 | 只是兜底片段源；新装用内置会话档，不需要它 |

### 方式一：从 npm 装（推荐）

```bash
pnpm add dsh-memory-atlas
```

> 如果你的 npm 客户端走的是淘宝镜像、而镜像还没同步到这个包，这次安装临时加 `--registry=https://registry.npmjs.org`。
>
> 包内自带 `cordis.patch.yml`（`package.json` 的 `dsh.bundle.patch`）。装完插件页如果没出现「记忆图册」这一行，说明 profile 里还缺 `memory-index` 条目，按下面方式三的 YAML 补一段就好；profile 里如果**已经**有手写的 `memory-index`，别再加第二份，否则会重复插入。

### 方式二：从 GitHub 装（registry 同步不过去时）

```bash
pnpm add github:jinlingfang-lab/dsh-memory-atlas
```

DSH 同样读包内自带的补丁；缺 `memory-index` 条目时按方式三的 YAML 补一段，已有时别重复加。

### 方式三：本地目录（改代码 / 自己调试）

```bash
cd ~/.dsh/plugins
git clone <你的仓库> dsh-memory-atlas
```

在 profile 的 `package.json` 里加依赖：

```json
"dsh-memory-atlas": "file:C:/Users/<you>/.dsh/plugins/dsh-memory-atlas"
```

在 profile 的 `cordis.patch.yml` 末尾加：

```yaml
- insert:
    - id: memory-index
      name: dsh-memory-atlas
      config:
        autoIndex: true
        digestMode: agent
        digestEvery: 5
        mergePolicy: ask
```

> 注意必须用 `- insert:` 包一层，直接写 `- id:` 会被当成"覆盖已有条目"，启动时报
> `patch: entry "memory-index" not found`。

**升级后请完全退出 DSH 再新开一个会话。** 工具目录是会话级快照：已经在跑的会话还是旧参数表，
`index_remove`、`event_digest(rescan)` 这些新工具不会补进去，容易误以为没装上。

### 装完怎么验证真的生效

按顺序做，每步都有明确的"不对时应看到什么"：

1. **重启并新开会话**。别在旧会话里验收——旧会话的工具表还是安装前的。
2. **看插件页**：侧栏「插件」→ 记忆图册，标题旁应有版本号（`v0.7.x`），组件行显示「运行中」；
   点组件行能打开并卡策略表单，说明浏览器半区也加载了。
3. **在会话里调 `memory_doctor`**：应返回 12 项检查、没有 `fail`。重点看四项——`Node 版本`、`记忆目录可写`、`索引真身`、`JSONL 完整性`；第一次装 `索引真身` 是 `warn`（"还没有索引文件"）属于正常。
4. **在终端跑一遍**：`npx dsh-memory-doctor`（或 `node ~/.dsh/profiles/desktop/node_modules/dsh-memory-atlas/bin/doctor.mjs`），应输出同样的检查，`ok: true`。
5. **看落盘**：让模型调一次 `index_add`（比如"把「开始用记忆图册」记进索引"），然后看 `~/.dsh/memory/index.md` 是否出现、内容里有没有这一行；再问它"现在注入的地图开头是什么"，应能看到「记忆索引」。
6. **看自动归档（可选）**：正常聊几轮后 `~/.dsh/memory/pending.jsonl` 里应出现候选；没有片段源或只闲聊时为空是正常的。

只要第 3、4 步都通过，插件本体就是好的；第 2 步不对通常是没重启或 DSH 版本低于 `0.2.1-rc.2`。

## 配置

所有路径默认都在 `$DSH_HOME/memory`（`DSH_HOME` 缺省为 `~/.dsh`），代码里**没有任何绝对路径**。

| 键 | 默认 | 说明 |
|---|---|---|
| `memoryDir` | `$DSH_HOME/memory` | 数据根；也可用环境变量 `DSH_MEMORY_DIR` |
| `indexFile` | `<memoryDir>/index.md` | 给人看的地图（渲染产物，别手改） |
| `storeFile` | `<indexFile 换 .jsonl>` | 索引真身 |
| `eventDir` | `<memoryDir>/events` | 事件卡，按月分目录 |
| `sessionsDir` | `$DSH_HOME/sessions` | 内置片段源；不用另装插件 |
| `fragmentSource` | `auto` | `auto` / `session` / `chain` / `off` |
| `sessionScanDays` | `7` | 只读最近 N 天动过的会话档 |
| `includeAssistant` | `false` | 助手回复也算片段（噪声更多） |
| `chainFile` | `$DSH_HOME/memories/.chain-shared/chains.jsonl` | 可选兜底源；`false` 关闭 |
| `autoIndex` | `true` | 记忆库写入成功后自动补一行 |
| `autoIndexTools` | `mnemon_remember` 等 3 个 | 想接别的后端就换成它的工具名 |
| `removeTools` | `mnemon_forget` | 删除成功后同步删索引行 |
| `digestMode` | `agent` | 归档模式：`agent` 只产候选 / `rules` 直接成卡 / `off` 关闭 |
| `digestEvery` | `5` | 攒够几段片段归一次档；`0` 关闭 |
| `mergePolicy` | `ask` | 拿不准时：`ask` 挂起等人确认 / `conservative` 并进最相近的卡 |
| `language` | `auto` | `auto` 跟随系统语言；`zh` / `en` 强制 |
| `injectMaxRows` | `40` | 每轮最多带几行 |
| `injectMaxChars` | `2600` | 每轮最多带几个字符 |
| `injectFreshDays` | `30` | 只带最近多少天的行 |
| `categories` | `学习 / 生活 / 系统` | 事件类别，可换成你自己的 |

### 设置页（不用改文件）

装好 `@deepseek-ai/schemastery` 之后，插件会导出一个 `Config` schema，DSH 的插件设置页里
直接出现这几项：`language`、`fragmentSource`、`sessionScanDays`、`includeAssistant`、
`mergePolicy`（`ask` / `conservative` 二选一）、`digestMode`、
`digestEvery`、注入行数与字符预算、`injectFreshDays`、`autoIndex`。

改完即时生效，不用重启：每轮注入前都会重新 `resolveOptions` 一次。
没装 schemastery 也不会坏，只是没有表单，全部走默认值——自检的「设置页」一项会告诉你装没装。

路径类参数故意**不放进表单**：它们跟机器绑定，换台电脑就失效，适合用 `DSH_HOME` / `DSH_MEMORY_DIR` 环境变量。

## 语言

三层各有各的开关：

1. **插件页**：DSH 自己读 `locale/en.json`、`locale/zh.json`（`meta.title` / `meta.description` / `meta.detail`），按客户端语言选一条，不用配置。
2. **设置页表单**：schemastery 的 description 写成 `{ en, zh }` 字典，宿主按语言渲染。
3. **运行时文字**：注入的地图、工具回显、自检报告、渲染出来的 `index.md` 表头。这一层由本包判定——`language: auto` 读系统区域（`Intl.DateTimeFormat().resolvedOptions().locale`），也可用 `DSH_MEMORY_LANG` / `LC_ALL` / `LANG` 覆盖，`zh` / `en` 强制。

事件卡文件里的字段名（`类型:` / `标签:`）保持中文——那是数据不是界面，换语言之后旧卡还得能解析。

## 工具

| 工具 | 作用 |
|---|---|
| `index_add` | 手动加一行：词、一句话、出处；写完立刻重渲染地图 |
| `index_remove` | 精确删行：按 `source` 删某个出处的指针，或按 `word` 删一个索引词（只删地图，不删正文） |
| `index_search` | 按词找指针，返回出处；不展开正文 |
| `index_sync` | 重渲染 Markdown，并标出指向已不存在文件的失效行 |
| `index_import` | 从 chain 风格的 JSONL 批量建行（`dryRun` 先看数量；没装 chain 会直接报错，不再静默返回 0） |
| `memory_doctor` | 自检：路径、权限、JSONL 完整性、重复词、失效、事件卡、注入体积 |
| `event_log` / `event_close` / `event_list` | 一件事一张卡，时间线追加，可关闭 |
| `event_digest` | 看归档候选：类型、时间锚、标签、一句话、几段原话样本，以及疑似已有卡；带 `source` 就当场重扫一次，带 `rescan: true` 忽略游标回填旧对话 |
| `event_file` | 确认一条候选 → 写事件卡 + 补一行索引（可改标题/类别/一句话/类型/时间/标签）；标题和已有卡同名就追加进那张 |
| `event_discard` | 丢掉不值得记的候选 |

自带 `index_import` 的原因：大多数人第一次装的时候，记忆库里已经有几百条了。
空地图没有意义，得先灌一次。

## 自检

```bash
npx dsh-memory-doctor
# 或：node bin/doctor.mjs --json
```

输出十二项 OK / WARN / FAIL。**只有 FAIL 才是不能用**；WARN 是"能用但有一环是断的"，比如
路径写错、会话目录不存在、索引是空的、注入体积超预算。

也可以在会话里直接让它调 `memory_doctor`，不离开对话就能看到。

## 和另外两个插件的关系

- **dsh-chain**：现在是可选的了。它的 JSONL 仍可当片段源（`fragmentSource: "chain"`，出处写 `chain:<id>`），
  且始终只读：不 import、不改、不重发它的代码。新装用户完全不需要它。
- **dsh-mnemon**：只监听它注册的工具名，写入成功后补一行；它是 npm 包，升级覆盖不影响本包。
- 两个都可以不装：内置会话档照样产候选；不装 mnemon 就手动 `index_add`。地图本身照样能用。

## 从 dsh-indexer 迁移

老版本的 `dsh-indexer` 是本包的前身，数据格式一致（JSONL 一行一条）。切换时：

1. 配置里把 `indexFile` 指向原来的 `索引.md`，`storeFile` 指向 `索引.jsonl`；
2. 从 profile 里删掉 `dsh-indexer` 的依赖和 patch 条目，换成 `dsh-memory-atlas`；
3. 重启，跑一次 `memory_doctor` 看行数对不对。

不要同时挂两个，否则同一张表会被两个进程各写一份。

## 隐私

全部是本地文件：索引、事件卡、日志都在 `memoryDir` 下，没有网络请求，没有遥测。
索引里只有"词 + 一句话 + 出处"，不外传原文——所以它可以放心进备份、进 git（如果你愿意）。

## 状态

`0.4.0`：内置事件提炼——插件自己解 DSH 落的 `.jsonl.zstd` 会话档（按帧边界增量读、假帧头不毁档、首次只记基线），
不用再依赖别的插件；新增 `fragmentSource` / `sessionScanDays` / `includeAssistant` 设置与 `event_digest(source)` 手动重扫。
另有 0.3.5 已有的：索引、注入、自动补行、事件卡、闲聊与情绪过滤、并卡匹配与 `mergePolicy`、
设置页（schema 驱动，改完即时生效）、中英双语与系统语言识别、chain 导入、自检。
路线图见 [docs/DESIGN.md](docs/DESIGN.md) 末尾。

## License

MIT。第三方说明见 [LICENSE](LICENSE)：本仓库不包含任何第三方插件代码。
