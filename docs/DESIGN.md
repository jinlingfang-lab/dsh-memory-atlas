# 设计：记忆图册协议 v0.1

这份文档是产品化的核心——代码可以换，协议不换。别人可以不装这个包，但照这份协议自己实现一套，
数据仍然能互通。

## 1. 四层

| 层 | 职责 | 存放 | 谁维护 |
|---|---|---|---|
| 原始层 | 原话、附件、扫描件 | 会话 / 记忆库 | 宿主 |
| 长库 | 加工后的判断、依据、结论 | `chains.jsonl`、mnemon 文档 | chain / mnemon |
| **地图** | 词 → 一句话 → 出处 | `index.jsonl` + `index.md` | **本包** |
| 事件 | 一件事的完整时间线 | `events/<月>/<标题>.md` | **本包** |

原则：**上层永远不复制下层的正文**。地图里出现整段判断，就说明写错了。

## 2. 索引行

`index.jsonl`，一行一个 JSON 对象：

```json
{"date":"2026-12-02","word":"Ollama 开机自启","summary":"路径写死成问号，预热模型名也不对","source":"chain:c_517baab8","category":"系统","kind":"事实","stale":false,"also":["mem:abc123"]}
```

| 字段 | 必填 | 约束 | 说明 |
|---|---|---|---|
| `date` | 是 | `YYYY-MM-DD` | 最后更新时间；注入按它排序和筛新鲜度 |
| `word` | 是 | ≤16 字，一词一格 | 人扫一眼就能认出来的锚点 |
| `summary` | 是 | ≤80 字 | 一句话说明"那里有什么" |
| `source` | 否 | 见 §3 | 完整内容在哪 |
| `category` | 否 | 配置里的类别 | 事件类型，用于分配注入额度 |
| `kind` | 否 | 自由字符串 | 来源分档（如 chain 的"核心/事实/海马体"） |
| `stale` | 是 | bool | 指针失效（目标不在了） |
| `also` | 否 | ≤5 条 | 同词合并时保留的旧出处 |

**同词只占一格**：同词同句同出处 → 丢弃；同词不同内容 → 保留最新一条，旧出处进 `also`。
一个词出现三行，地图就废了。

## 3. 出处（source）寻址

四种前缀，按前缀决定"怎么取"：

| 形式 | 取法 | 失效判断 |
|---|---|---|
| `chain:<id>` | 在 chain 的 JSONL 里找 `id` | 目标 id 不存在 |
| `mem:<id>` | 调记忆库的 recall（mnemon 等） | recall 返回空 |
| `event:<卡路径>` | 直接读事件卡 | 文件不存在 |
| 文件路径（含 `\` `/` 或盘符） | 直接读 | 文件不存在 |
| 其它纯描述（如"高数窗口 11-27"） | 不去体检，只作人读备注 | 永不标失效 |

**约定**：`index_sync` 只对"文件路径"做存在性体检；带前缀的 ID 由对应后端自己判断。
这样换后端时，索引不用重写。

## 4. 事件卡

`events/<YYYY-MM>/<标题>.md`，一张卡一件事，标题是显示名、标签才是找它的依据：

```markdown
# 出去吃饭

类别: 生活
类型: 事件
时间: 2026-11-01
标签: 吃饭、聚会
状态: open
开始: 2026-11-01
更新: 2026-12-02

- 2026-11-01 上个月和朋友出去吃饭
```

- `类型` 三档：`事件`（已发生）/ `计划`（将来要做）/ `项目`（跨多个日子的长期事）；
- `时间` 保留用户说的锚（上个月 / 下周），并在候选里折算成具体日期用于排序；
- `标签` 2–4 个词，追加时并集去重；卡名起歪不致命，按标签还能并回同一件事；
- 状态只有 `open` / `closed`，关闭后只读；
- 同标题追加到同一张卡（跨月会按月份目录优先，找不到再全局找）；
- 标题清洗规则：去掉 `\/:*?"<>|` 和换行，截 40 字；
- 7 天无更新视为可归档（关闭时才落地）。

事件卡是"过程"，索引行是"入口"：一行 `word = 标题`、`kind = event/plan/project`，
`date` 对计划卡用计划日，注入里带 `·计划` 标记。

## 5. 注入契约

每轮生成系统提示时，本包只追加一段，位置 `order = 900`。

排序方向已在 DSH 0.2.2-rc.1 的 `@deepseek-ai/dsh-system-prompt/lib/index.js` 里核对过：
`comparePromptSections` 为 `a.order - b.order`（升序），`HARNESS_IDENTITY = -1000`、
`DEPLOYMENT_PERSONA_PREFIX = 0`（桌面版人格前缀就挂在这里）、`PLAN_POLICY = 500`、
`TEAM_POLICY = 600`、`PTC_ONLY = 800`、`FILE_REFERENCE = 900`、工具说明从 1000 起。
所以 900 落在"人格与策略之后、工具说明之前"，与 `FILE_REFERENCE` 同号，靠 section 名
（`file-reference…` 先于 `memory-index…`）分出先后。第三方复验里"记忆索引出现在 `You are a coding agent` 之前"的现象在此版本上没能复现，判断来自 mock harness 的拼接方式，
不据此改号——贸然移到负值或 1000 以上会挤掉人格或工具说明。

| 参数 | 默认 | 硬约束 |
|---|---|---|
| 新鲜度 | 30 天 | 更老的行不进注入，留给 `index_search` |
| 行数 | 40 | 超出按日期倒序截断 |
| 字符 | 2600 | 逐行累加，超预算即停（不会切半行） |
| 会话开场提示 | 每会话 1 次 | 只是"先看地图"的动作提示，不是内容 |

排序：日期倒序。**不按类别加权**——加权会让"系统类"永久占满预算，日常永远进不来。

## 6. 触发契约

**写入侧**（`autoIndex`）：
监听 `tool/call` → 记下 callId 与参数；等 `tool/result` 成功（无 error/failed 字样）后，
从参数里取词（`word/title/name/kind` → `tags[0]` → `category` → 正文标题 → 「记忆」），
从结果里取 id（`"id":"..."` → `<id>` → 兜底 `tool:<name>`），写一行。
删除类工具成功后按 `mem:<id>` 删行。

**事件侧**（`digestEvery` / `digestMode`）：
数的是"片段数"不是"轮次"，因为片段已经写盘、重启不归零。
攒够 N 段 → **先丢闲聊**（纯应答、寒暄、太短、纯标点）→ **再丢纯情绪**
（只表态度、没有动作也没有时间锚，归人格/情绪通道）→ 按 90 分钟断句、按两个以上共同
二元组聚团 → 成团的才算候选 → 挂进 `pending.jsonl`，等 `event_file` 确认。

**单条也能成事**：一句话带时间锚（上个月 / 下周 / 明天 / 11月5号）且有动作（吃饭 / 见 / 做 / 交），
即使只有一轮也收；"这样子改完""重启好啦"这类没有时间锚的过程播报不收。
类型由锚决定：未来 = `计划`，过去 = `事件`，无锚但有长期项目词 = `项目`。

**并卡契约**（`mergePolicy`）：落卡前用候选标题 + 标签和已有卡比对，`score = 标签命中 × 3 + 同名 1`。

- `strong`：唯一最高分，且单标签候选命中 ≥1 个标签、多标签候选同一张卡命中 ≥2 个 → 直接并；
- `weak` / `tie`（同分）：`ask` 挂起并在候选上写 `suggestCard`，由 `event_file(title=建议卡名)` 决定；`conservative` 才并；
- 并进旧卡时索引词用旧卡名（同词只占一格），卡头 `更新` 刷新，`closed` 自动回 `open`；
- 一个标签都没命中 → 不参与并卡，按 `digestMode` 新建或挂起。

- `agent`：只产候选，模型读样本后命名、写一句话，确认才落卡（默认）；
- `rules`：规则直接落卡，标题取高频关键词，是"没人管也要有卡"的降级方案；
- `off`：不归档。
状态存 `.loop-state.json` 的 `lastTs`，只处理比它新的片段；没攒够不推进，下次一起算。
**幂等**：同一组片段重复跑，候选 id 相同，不会重复挂起。
**为什么不用模型筛**：分类错误会写进长期地图，修复代价高于漏记；筛选留给确定性规则，
命名留给当场读得懂上下文的一方。

## 7. 设置契约

插件导出 `Config`（schemastery schema）时，DSH 的设置页会自动生成表单；`Config` 为 `undefined`
时插件照常运行，只是没有表单。两条硬约束：

- **必须 `.volatile()`**：DSH 的 `SettingsForms.describe()` 只列带 volatile 字段的插件，
  少了它 schema 再全也不会出现；
- **不把路径放进表单**：机器相关的值（`memoryDir` / `chainFile` …）交给 `DSH_HOME`、
  `DSH_MEMORY_DIR` 与 `cordis.patch.yml`，否则换台电脑就是错的。

表单只放行为开关：`mergePolicy`（ask / conservative）、`digestMode`、`digestEvery`、
注入行数 / 字符 / 新鲜天数、`autoIndex`。改完即时生效——注入前每轮都重新 `resolveOptions`。

## 8. 检索漏斗

模型侧的约定（写在注入的尾部提示里）：

1. 先看注入的地图，命中就直接答；
2. 没命中调 `index_search`（按词，不语义）；
3. 拿到 `source` 再决定要不要展开——`chain:` 用 recall、`mem:` 用记忆库、`event:` 读卡；
4. 都没有就直说"没记过"，不许编。

漏斗的意义是把"回忆"从一次全量重读，变成三次廉价查找。

## 9. 遗忘

- 地图不删内容，只标 `stale`；
- `staleSince` 超过 7 天可以删行（内容本来就在后端，删的是指针）；
- 事件卡关闭即冻结，不参与注入，但还能被 `event_list` 搜到；
- 真正的衰减策略属于记忆库（chain 的分档半衰期、mnemon 的权重），本包不掺和。

## 10. 验收口径

发布前至少跑通这几条：

1. `memory_doctor` 十二项无 FAIL；
2. 空目录首启 → 注入为空、不报错；
3. `index_add` 两次同内容 → 第二次 `added:false`；
4. `index_import --dryRun` 数与实际新增对得上；
5. 把 `source` 指向不存在的文件 → `index_sync` 后该行 `stale:true`；
6. 注入字符 ≤ `injectMaxChars`，行数 ≤ `injectMaxRows`；
7. 停掉 chain → 插件仍能启动，`index_search` 正常；
8. 六段里混三段闲聊 → 噪声计数为 3，候选组数 ≤ 1，索引仍为 0 行（`agent` 模式）；
9. `event_file` 之后 → 事件卡存在，索引多一行 `event:` 指针，候选不再挂起；
10. 纯情绪片段（"晚安""萌的呀"）→ 计入 noise，不进候选；
11. 单句"上个月和朋友出去吃饭" → 1 组候选，`type=事件`、`whenDate=2026-11-01`。
12. 已有卡 `记忆索引改造`（标签 `索引`），再喂"索引插件…"→ `ask` 下挂起且 `suggestCard` 指向旧卡；
    `conservative` 下并进旧卡、全库仍只有 1 张卡。

## 11. 语言契约

三层界面，三种机制，不混用：

| 层 | 谁决定 | 实现 |
|---|---|---|
| 插件页标题 / 说明 / 长文 | DSH 客户端语言 | `locale/en.json`、`locale/zh.json` 的 `meta.title / description / detail`，宿主按语言链回退 |
| 设置页字段说明 | 宿主语言 | schemastery `.description({ en, zh })`，读成 `descriptions` 字典 |
| 注入、工具回显、自检、`index.md` 表头 | 本包 | `lib/i18n.js`：`makeT(lang)`，字典缺键回落英文 |

语言判定顺序：`config.language`（`auto` / `zh` / `en`）> 环境变量 `DSH_MEMORY_LANG`、`LC_ALL`、`LANG` > 系统区域 `Intl.DateTimeFormat().resolvedOptions().locale`。只用 `Intl`，不读注册表、不调系统命令，三平台一致。

两条硬约束：

1. **数据不翻译**。事件卡里的 `类型:` / `标签:` / 状态值、索引里的词与一句话、卡片正文，全部保持写入时的原文。语言只作用于"界面词"，否则换语言会让旧卡解析不出来。
2. **`locale/*.json` 必须在 `exports` 里暴露**。宿主是用 `resolve('<包名>/locale/en.json')` 找的，只放文件不给出口，插件页就只剩一个包名——这种失败不报错，只是页面变空。

验收：`language: 'en'` 下注入首行是 `## Memory Atlas`、计划行标 `·plan`、doctor 尾行 `Result: ...`；`language: 'zh'` 下与 0.3.4 的输出逐字一致。

## 12. 片段源契约（内置会话档）

上一版唯一的片段来自 `dsh-chain` 的 `chains.jsonl`，新机器不装 chain 就没有输入。0.4 把输入换成 DSH 自己落的会话档，`chain` 降为可选项。

**文件**：`$DSH_HOME/sessions/<工作区>/<会话>/session*.jsonl.zstd`（同一目录下还有 `session.v4.jsonl.zstd` 与 `session-<uuid>.jsonl.zstd` 两种命名）。

**格式与解析**：

1. 追加写，每条记录一个独立 zstd 帧，帧里一行 JSON；记录形如 `{ type: 'user/message' | 'assistant/message', time: 毫秒, data: { content: [{ type: 'text', text }] } }`。
2. 帧边界按 zstd 块头算：帧头描述符 → 可选窗口/字典/内容长度 → 逐块读 3 字节块头（末块位、块类型、块长）→ 可选校验和。**不能用"下一个魔数"切帧**：压缩数据里会撞上魔数，`zstdDecompressSync` 又只解第一帧，切错就静默丢记录。
3. `frameEnd` 返回 -1 表示假帧头或文件正在写（半帧）：跳过该候选，游标停在最后一条真帧尾，下一轮重读。
4. 每个文件记一个字节游标（`state.cursors`），下一轮只解 `subarray(cursor)`；文件缩短（被重写）时游标失效，整份重读。游标表只留最近 200 个档。

**抽取规则**：

- 只收 `type` 文本片段；图片、思考、工具块不算。
- 丢掉宿主注入：`<system-reminder>`、`<agent-*>`、`Current runtime context`、`Instructions from:`、`[MNEMON]` / `MNEMON RUNTIME`、`[SCHEDULE REMINDER`、`[dsh-mnem*`、`Time sampled while preparing`、`Base directory for this skill` 等——那些不是"用户说过的话"。
- 空白压平，短于 8 字丢掉；长于 280 字截到最近的句号/问号/叹号，避免一段粘贴的长文吃掉整次归档的字符预算。
- 助手消息默认不收（`includeAssistant: false`）：计划和经历几乎都在用户侧。
- 跨文件按 `role|text` 去重；按时间升序；一次最多取最近 240 段。
- 只扫最近 `sessionScanDays`（默认 7）天动过的档，最多 100 个文件。

**基线**：状态文件里没有游标时（第一次跑，或换了数据目录），只把各档末尾记成起点，不产候选——不把过去的聊天翻成一批旧卡。手动 `event_digest(source: "session")` 可强制重扫。

**源选择**：`fragmentSource` = `auto`（默认，先 session，session 一条都给不出时退回 `chainFile`）/ `session` / `chain` / `off`。`auto` 的退回条件只看"这次有没有片段"，不看目录是否存在——老版 DSH 没落盘、`DSH_HOME` 被挪走都能兜住。

**只读**：会话档、`chains.jsonl` 一律只读；插件只写 `memoryDir` 下的索引、卡、日志、待归档与状态文件。

验收：真实 10 MB 会话档全解 6500+ 条记录（约 0.3 秒），基线后追加两条用户消息 → 产出「计划·去南京考雅思」「事件·徒步」两条候选；假帧头只跳过该帧、游标停在最后一条真帧尾；首次跑 `created=0`，第二次跑只解新增帧。

## 13. 路线图

- `0.2` 事件级归档（闲聊过滤 + 断句 + 聚团 + 候选确认）、`event:`
- `0.3` 情绪排除、时间锚（上个月/下周/11月5号）、单条成事、类型（事件/计划/项目）、卡标签、并卡策略
- `0.3.5` 双语：插件页 locale、设置页字典、运行时 `i18n`，跟随系统语言
- `0.4` 现版：内置会话档片段源（增量游标、假帧头容错、首次基线），不再依赖 chain
- `0.5` 互链：`event:` 与 `chain:` 双向引用，按事件类别分配注入额度
- `0.6` 套件：`dsh-memory-atlas` 作为 bundle，把 chain / mnemon 的安装与配置一并接管
- `0.7` 工具化：`dsh-memory-doctor` 独立 CLI、迁移命令、覆盖率报告
