# dsh-memory-map

> 给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的记忆**地图**。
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

聊天里真正值得留的是"一件事"，不是"今天说了很多话"。装好、有片段源之后，它按三步走：

1. **筛**：纯应答（"好的""嗯嗯""哈哈哈"）、寒暄、太短、只有标点的片段直接丢掉；
   **纯情绪**（"晚安""萌的呀""抱抱"这类只表态度、没有动作也没有时间的）也丢掉——那属于人格/情绪系统的原料，不进地图。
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

没有片段源（不装 chain、`chainFile: false`）时，归档自动不跑，其余功能照常。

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

### 方式一：本地目录（开发 / 自己用）

```bash
cd ~/.dsh/plugins
git clone <你的仓库> dsh-memory-map
```

在 profile 的 `package.json` 里加依赖：

```json
"dsh-memory-map": "file:C:/Users/<you>/.dsh/plugins/dsh-memory-map"
```

在 profile 的 `cordis.patch.yml` 末尾加：

```yaml
- insert:
    - id: memory-index
      name: dsh-memory-map
      config:
        autoIndex: true
        digestMode: agent
        digestEvery: 5
        mergePolicy: ask
```

> 注意必须用 `- insert:` 包一层，直接写 `- id:` 会被当成"覆盖已有条目"，启动时报
> `patch: entry "memory-index" not found`。

### 方式二：npm

```bash
pnpm add dsh-memory-map
```

然后把上面那段 `- insert:` 原样贴进 `cordis.patch.yml`，重启 DSH。插件清单变更不热加载。

## 配置

所有路径默认都在 `$DSH_HOME/memory`（`DSH_HOME` 缺省为 `~/.dsh`），代码里**没有任何绝对路径**。

| 键 | 默认 | 说明 |
|---|---|---|
| `memoryDir` | `$DSH_HOME/memory` | 数据根；也可用环境变量 `DSH_MEMORY_DIR` |
| `indexFile` | `<memoryDir>/index.md` | 给人看的地图（渲染产物，别手改） |
| `storeFile` | `<indexFile 换 .jsonl>` | 索引真身 |
| `eventDir` | `<memoryDir>/events` | 事件卡，按月分目录 |
| `chainFile` | `$DSH_HOME/memories/.chain-shared/chains.jsonl` | 可选观察源；`false` 关闭 |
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
直接出现这几项：`mergePolicy`（`ask` / `conservative` 二选一）、`digestMode`、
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
| `index_add` | 手动加一行：词、一句话、出处 |
| `index_search` | 按词找指针，返回出处；不展开正文 |
| `index_sync` | 重渲染 Markdown，并标出指向已不存在文件的失效行 |
| `index_import` | 从 chain 风格的 JSONL 批量建行（`dryRun` 先看数量） |
| `memory_doctor` | 自检：路径、权限、JSONL 完整性、重复词、失效、事件卡、注入体积 |
| `event_log` / `event_close` / `event_list` | 一件事一张卡，时间线追加，可关闭 |
| `event_digest` | 看归档候选：类型、时间锚、标签、一句话、几段原话样本，以及疑似已有卡 |
| `event_file` | 确认一条候选 → 写事件卡 + 补一行索引（可改标题/类别/一句话/类型/时间/标签）；标题和已有卡同名就追加进那张 |
| `event_discard` | 丢掉不值得记的候选 |

自带 `index_import` 的原因：大多数人第一次装的时候，记忆库里已经有几百条了。
空地图没有意义，得先灌一次。

## 自检

```bash
npx dsh-memory-doctor
# 或：node bin/doctor.mjs --json
```

输出十项 OK / WARN / FAIL。**只有 FAIL 才是不能用**；WARN 是"能用但有一环是断的"，比如
路径写错、chain 源不存在、索引是空的、注入体积超预算。

也可以在会话里直接让它调 `memory_doctor`，不离开对话就能看到。

## 和另外两个插件的关系

- **dsh-chain**：只读它写出的 JSONL，按 `chain:<id>` 建指针；不 import、不改、不重发它的代码。
  它升级了格式对不上，最多少几条索引，不会把插件搞崩。
- **dsh-mnemon**：只监听它注册的工具名，写入成功后补一行；它是 npm 包，升级覆盖不影响本包。
- 两个都可以不装：不装 chain 就没有片段归档（`digestMode` 自动失效），
  不装 mnemon 就手动 `index_add`。地图本身照样能用。

## 从 dsh-indexer 迁移

老版本的 `dsh-indexer` 是本包的前身，数据格式一致（JSONL 一行一条）。切换时：

1. 配置里把 `indexFile` 指向原来的 `索引.md`，`storeFile` 指向 `索引.jsonl`；
2. 从 profile 里删掉 `dsh-indexer` 的依赖和 patch 条目，换成 `dsh-memory-map`；
3. 重启，跑一次 `memory_doctor` 看行数对不对。

不要同时挂两个，否则同一张表会被两个进程各写一份。

## 隐私

全部是本地文件：索引、事件卡、日志都在 `memoryDir` 下，没有网络请求，没有遥测。
索引里只有"词 + 一句话 + 出处"，不外传原文——所以它可以放心进备份、进 git（如果你愿意）。

## 状态

`0.3.5`：索引、注入、自动补行、事件卡、闲聊与情绪过滤、事件级候选归档（含时间锚 / 类型 / 标签）、
并卡匹配与 `mergePolicy`、设置页（schema 驱动，改完即时生效）、中英双语与系统语言识别、chain 导入、自检可用。
路线图见 [docs/DESIGN.md](docs/DESIGN.md) 末尾。

## License

MIT。第三方说明见 [LICENSE](LICENSE)：本仓库不包含任何第三方插件代码。
