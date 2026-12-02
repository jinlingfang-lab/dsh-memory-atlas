# Changelog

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
- 插件 id 从 `indexer` 改为 `memory-index`，包名 `dsh-memory-kit`。
- 索引文件默认改为 ASCII 名 `index.md` / `index.jsonl`；老数据可用 `indexFile` / `storeFile` 指回原路径。
- 日志目录跟随 `memoryDir`，不再写死。
- `renderMarkdown` 头部去掉个人项目名。

### 修复
- `logEvent` 里 `existing === null` 的死分支（新建卡时永远走同一个路径）。
- `markStale` 不再对 `mem:` / `chain:` / `event:` 前缀做文件存在性判断。
