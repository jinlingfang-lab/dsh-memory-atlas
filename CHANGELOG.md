# Changelog

## 0.2.0 — 2026-12-02

把"攒够片段按天并卡"重做成**事件级归档**：闲聊不进候选，一件事一组，确认后才成卡。

### 新增
- `lib/noise.js`：闲聊判定（纯应答 / 寒暄 / 太短 / 纯标点）、二元组抽词、
  90 分钟 + 话题重合的断句聚团、成团判定（至少出现两次的主题）。
- `lib/digest.js`：候选队列 `pending.jsonl`、`intake` 幂等归档、`filePending` / `discardPending`、
  7 天清理与 50 条上限。
- 工具 `event_digest`（看候选与样本）、`event_file`（改标题/一句话后成卡并补索引）、
  `event_discard`（丢掉候选）。
- 注入尾部一行"待归档 N 组"提示，只在有候选时出现。
- 配置 `digestMode`（`agent` / `rules` / `off`）与 `digestEvery`；旧 `loopEvery` 仍兼容。
- 测试覆盖：噪声过滤、断句、候选幂等、确认成卡、丢弃、`rules` 直接成卡。

### 变更
- 默认行为从"自动写卡"改为"只产候选"：卡片有 `event_file` 才落盘，避免错卡污染长期地图。
- 移除 `lib/loop.js`，其按天并卡逻辑被 `noise.js + digest.js` 取代。
- `memory_doctor` 的"自动成卡状态"改为"片段归档"，提示语跟随 `digestEvery`。

### 说明
- 没有片段源（`chainFile: false` 或未装 chain）时归档不跑，其余功能不受影响。

## 0.1.0 — 2026-12-02

产品化首版：从个人机器上的 `dsh-indexer` 抽出可发布的地图层。

### 新增
- 配置解析（`lib/config.js`）：所有路径来自 config / `DSH_HOME` / `DSH_MEMORY_DIR`，代码零绝对路径。
- 注入装配抽成纯函数（`lib/inject.js`），可单独度量体积。
- `index_import`：从 chain 风格 JSONL 批量建行，支持 `dryRun`，幂等。
- `memory_doctor` 工具 + `dsh-memory-doctor` CLI：十项自检，OK / WARN / FAIL。
- 事件类别可配置（`categories`）。
- 自动化工具名单可配置（`autoIndexTools` / `removeTools`），便于接非 mnemon 后端。
- `docs/DESIGN.md`：地图协议 v0.1（索引行、寻址、事件卡、注入、触发、漏斗）。
- 测试（`node --test`）。

### 变更
- 插件 id 从 `indexer` 改为 `memory-index`，包名 `dsh-memory-map`。
- 索引文件默认改为 ASCII 名 `index.md` / `index.jsonl`；老数据可用 `indexFile` / `storeFile` 指回原路径。
- 日志目录跟随 `memoryDir`，不再写死。
- `renderMarkdown` 头部去掉个人项目名。

### 修复
- `logEvent` 里 `existing === null` 的死分支（新建卡时永远走同一个路径）。
- `markStale` 不再对 `mem:` / `chain:` / `event:` 前缀做文件存在性判断。
