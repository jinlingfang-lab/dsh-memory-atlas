/**
 * dsh-memory-atlas · 双语
 *
 * 三个层次的语言，各有各的入口：
 *   1. 插件页的标题与说明 —— 由 DSH 自己读 `locale/en.json`、`locale/zh.json`，
 *      按客户端语言选一条，插件什么都不用做（见 package.json 的 exports）。
 *   2. 设置页的表单 —— schemastery 的 description 支持 `{ en, zh }` 字典，宿主按语言渲染。
 *   3. 运行时的文字（注入、工具回显、自检报告、索引 md 表头）—— 这里。
 *
 * 第 3 层为什么不交给宿主：注入进的是模型上下文，工具回显进的是聊天窗口，
 * 两者都不是 DSH 的 i18n 命名空间。所以自己判一次语言，之后全用 `t(key, vars)`。
 *
 * 判定顺序：config.language → 环境变量 DSH_MEMORY_LANG / LC_ALL / LANG → 系统区域。
 * 系统区域取 `Intl.DateTimeFormat().resolvedOptions().locale`，这跟控制面板里的
 * 「区域格式」是同一个值，不额外读注册表、不依赖平台。
 */

export const LANGUAGES = ['en', 'zh'];

/** 只认 zh / en；其余一律返回空串，交给下一级判定。 */
function pick(value) {
  const v = String(value ?? '').trim().toLowerCase();
  if (v === 'zh' || v === 'en') return v;
  return '';
}

/** 环境变量里的语言：优先专用变量，其次 POSIX 的 LC_ALL / LC_MESSAGES / LANG（形如 zh_CN.UTF-8）。 */
function fromEnv(env) {
  return pick(env?.DSH_MEMORY_LANG)
    || pick(String(env?.LC_ALL ?? '').split(/[._]/)[0])
    || pick(String(env?.LC_MESSAGES ?? '').split(/[._]/)[0])
    || pick(String(env?.LANG ?? '').split(/[._]/)[0]);
}

/**
 * 系统语言。中文（含 zh-CN / zh-TW / zh-HK）→ zh，其余一律 en。
 * 不细分简繁：本包的界面词很少，繁简差异不值得再拆一套字典。
 */
export function detectSystemLang(env = process.env) {
  let locale = '';
  try {
    locale = String(Intl.DateTimeFormat().resolvedOptions().locale ?? '');
  } catch {
    locale = '';
  }
  if (locale === '') locale = String(env?.LC_ALL || env?.LANG || '');
  return /^zh/i.test(locale) ? 'zh' : 'en';
}

/** 归一成最终语言：显式配置 > 环境变量 > 系统区域。 */
export function resolveLang(configured, env = process.env) {
  return resolveLangDetail(configured, env).lang;
}

/** 同上，但带上来源（config / env / auto），自检报告里要显示"这句是谁定的"。 */
export function resolveLangDetail(configured, env = process.env) {
  const explicit = pick(configured);
  if (explicit !== '') return { lang: explicit, source: 'config' };
  const fromEnvironment = fromEnv(env);
  if (fromEnvironment !== '') return { lang: fromEnvironment, source: 'env' };
  return { lang: detectSystemLang(env), source: 'auto' };
}

/* ------------------------------------------------------------------ */
/* 字典。占位符写成 {name}，`t()` 负责替换；缺键回落到英文。            */
/* ------------------------------------------------------------------ */

const MESSAGES = {
  en: {
    /* 注入 */
    'inj.heading': '## Memory Atlas (pointers, not records)',
    'inj.detailHint': '> Need the detail: `index_search` finds the pointer, then open the source. '
      + 'If nothing matches, say you do not know.',
    'inj.planMark': ' · plan',
    'inj.projectMark': ' · project',
    'inj.category': ' ({c}{mark})',
    'inj.stale': ' (stale)',
    'inj.row': '- [{date}]{tag} {word}: {summary}{source}{stale}',
    'inj.preface': '## Before you start: read the map (shown once per session)\n\n'
      + 'Below is the memory atlas — a few dozen pointer rows. Skim it before taking on work; '
      + 'open the sources that look relevant, and carry on if none do.\n\n',

    /* 索引 md */
    'map.title': '# Memory Atlas',
    'map.notice1': '> Rendered by `dsh-memory-atlas` — **do not edit by hand**; the real store is the JSONL beside this file.',
    'map.notice2': '> One row per pointer, never the body; follow the source when you need detail.',
    'map.tableHead': '| Date | Category | Word | One-liner | Source | State |',
    'map.stateOk': 'live',
    'map.stateStale': 'stale',
    'map.also': ' (+{n} more for this word)',

    /* 工具回显 */
    'tool.add.ok': 'Indexed one row, {total} total. Store: {path}',
    'tool.add.dup': 'Already in the index (same word, line and source), {total} total.',
    'tool.add.empty': 'word and summary are both required',
    'tool.search.empty': 'Nothing in the index. Either it was never recorded, or try another word.',
    'tool.search.row': '- [{date}] {word}: {summary} → {source}{stale}',
    'tool.sync.done': 'Index re-rendered: {rows} rows, {stale} newly marked stale.\n{path}',
    'tool.import.dry': 'Dry run: scanned {scanned}, would add {added} rows (nothing written).',
    'tool.import.done': 'Imported: scanned {scanned}, added {added}, merged {merged}, skipped {skipped}.',
    'tool.import.onlyChain': 'Only source="chain" is supported for now',
    'tool.import.noChain': 'chainFile is not configured; index_import is unavailable',
  'tool.import.chainMissing': 'chainFile is set but the file does not exist yet — start a few chats with dsh-chain, or set chainFile to false (index_import only accepts source="chain").',
    'tool.event.new': 'New event card: {path}',
    'tool.event.append': 'Appended to event card: {path}',
    'tool.event.empty': 'title and line are both required',
    'tool.event.closed': 'Closed: {path}',
    'tool.event.notFound': 'No such event card.',
    'tool.list.empty': 'No event cards yet.',
    'tool.list.row': '- [{month}] {title} ({parts})',
    'tool.digest.empty': 'No pending candidates. Groups appear once enough fragments pile up.',
    'tool.digest.row': '- {id} [{day}] {title} ({parts})\n  {suggest} {line}\n  tags: {tags}\n  samples: {samples}',
    'tool.digest.suggest': 'likely covered by "{title}" ({kind}) — pass that exact title to event_file to append, otherwise file a new card.',
    'tool.digest.footer': 'Pending {n} group(s). File: event_file(id, title, line, category, type, when); skip: event_discard(id).',
    'tool.digest.scanned': 'Scanned via {src}: {n} new fragment(s).',
  'tool.digest.rescan': 'Rescan (ignores cursors): scanned {n} fragment(s) in the window, {c} candidate(s) behind them.',
  'tool.add.merged': 'Merged into the existing row for that word (line/source updated; the old source is kept in also), {total} total.',
  'tool.remove.done': 'Removed {n} row(s) from the map, {total} left.',
  'tool.remove.none': 'No row matched exactly, {total} row(s) unchanged.',
  'tool.remove.empty': 'Pass source or word (exact match only)',
    'tool.file.ok': '{verb} event card: {card}\nIndex row added: {title} ({type}{when})\nTags: {tags}',
    'tool.file.verbNew': 'New',
    'tool.file.verbAppend': 'Appended',
    'tool.file.emptyId': 'id is required',
    'tool.discard.ok': 'Dropped. {remaining} group(s) still pending.',
    'tool.discard.notFound': 'No such candidate.',
    'tool.defaultWord': 'memory',
    'tool.none': '(none)',
    'misc.sep': ' · ',
    'misc.listSep': ', ',
    'misc.chunks': '{n} chunk(s)',
    'misc.lines': '{n} line(s)',

    /* 候选提示 */
    'dig.pendingItem': '{title} ({type}{when}, {n} chunk(s))',
    'dig.noCandidate': 'No pending candidate with id {id}',
    'dig.pendingHint': '> Pending {n} group(s): {names}{more} Use `event_digest` to review, '
      + '`event_file` to file, `event_discard` for chatter.',
    'dig.chunks': '·{n} chunk(s)',

    /* 自检 */
    'doc.node.title': 'Node version',
    'doc.node.ok': 'v{v}',
    'doc.node.fail': 'Node 22.15 or newer is required (zstd session archives).',
    'doc.memoryDir.title': 'Memory dir writable',
    'doc.index.title': 'Index store',
    'doc.index.none': 'No index file yet (created on first write)',
    'doc.index.noneHint': 'Rebuilt on every write (`index_add`, `event_file`, `index_sync`) and when the plugin starts.',
    'doc.index.empty': 'The index exists but has no rows',
    'doc.index.emptyHint': 'The map is empty, so nothing has been written yet.',
    'doc.index.ok': '{rows} rows / {kb} KB',
    'doc.bad.title': 'JSONL integrity',
    'doc.bad.ok': 'no bad lines',
    'doc.bad.warn': '{n} line(s) failed to parse',
    'doc.bad.hint': 'Bad lines are skipped on read and cannot crash anything, but they mean a half-written append.',
    'doc.dup.title': 'Duplicate words',
    'doc.dup.ok': 'one cell per word',
    'doc.dup.warn': '{n} word(s) take more than one cell',
    'doc.dup.hint': 'A map only works with one cell per thing; re-render with index_sync or merge by hand.',
    'doc.stale.title': 'Stale pointers',
    'doc.stale.ok': 'no stale pointers',
    'doc.stale.warn': '{n} row(s) point at files that no longer exist',
    'doc.stale.hint': 'index_sync re-marks them; after seven days stale you can drop the row.',
    'doc.events.title': 'Event cards',
    'doc.events.none': 'No events directory yet (created with the first card)',
    'doc.events.empty': 'Directory exists but holds no cards',
    'doc.events.ok': '{n} cards',
    'doc.chain.title': 'Chain source (optional)',
    'doc.chain.off': 'Off; local index only',
    'doc.chain.missing': 'No chain store found; chain fallback is unavailable',
    'doc.chain.missingHint': 'Expected at {path}; set chainFile to false if you do not use chain.',
    'doc.chain.ok': '{n} usable records',
  'doc.chain.optional': 'Not installed; session logs are the fragment source, no fallback needed',
    'doc.session.title': 'Session source (built-in)',
    'doc.session.off': 'Not used (fragment source is chain)',
    'doc.session.missing': 'Session directory not found, so automatic cards cannot run',
    'doc.session.missingHint': 'Expected at {path}; DSH writes sessions there unless DSH_HOME was moved.',
    'doc.session.none': 'No session logs at all yet',
    'doc.session.stale': 'No session log touched in the last {days} day(s)',
    'doc.session.ok': '{n} log(s) within {days} day(s); newest {at}',
    'doc.digest.title': 'Digest',
    'doc.digest.off': 'Off ({mode}/{every})',
    'doc.digest.noSource': 'No fragment source; manual event_log only ({policy})',
    'doc.digest.never': 'Never ran yet (state is written once enough fragments arrive)',
    'doc.digest.neverHint': 'Policy: {policy}.',
    'doc.digest.stale': 'State file has not changed for {days} days',
    'doc.digest.staleHint': 'Either nothing new was said, or fragments never reached {every}. Policy: {policy}.',
    'doc.digest.ok': 'Updated within the last {days} days ({policy})',
    'doc.policy.ask': 'ask when unsure',
    'doc.policy.conservative': 'merge conservatively',
    'doc.settings.title': 'Settings page',
    'doc.settings.ok': 'schema available ({mode}/{policy})',
    'doc.settings.warn': '@deepseek-ai/schemastery is not installed, so no settings form',
    'doc.settings.hint': 'The plugin still works on defaults; install schemastery once in the profile to get the form.',
    'doc.inject.title': 'Injection size',
    'doc.inject.empty': 'Index is empty, so injection is empty',
    'doc.inject.ok': '{rows} rows / {chars} chars (cap {cap})',
  'doc.inject.over': 'Injection is {chars} chars, over the {cap} cap — raise injectMaxChars or copy fewer fields.',
    'doc.threw': 'This check threw; usually an unusable path.',
    'doc.head': 'dsh-memory-atlas self-check',
    'doc.titleSep': ': ',
    'doc.result': 'Result: {ok} OK / {warn} WARN / {fail} FAIL',
    'doc.dir': 'Directory: {path}',
    'doc.lang': 'Language: {lang} ({source})',
    'doc.lang.auto': 'system',
    'doc.lang.config': 'config',
    'doc.lang.env': 'environment',

    /* 配置摘要 */
    'cfg.home': 'DSH_HOME',
    'cfg.memoryDir': 'Memory dir',
    'cfg.indexMd': 'Index (MD)',
    'cfg.indexJsonl': 'Index (JSONL)',
    'cfg.events': 'Event cards',
    'cfg.pending': 'Pending',
    'cfg.chain': 'Chain source',
    'cfg.source': 'Fragments from',
    'cfg.off': '(off)',
  },

  zh: {
    'inj.heading': '## 记忆索引（地图，不是正文）',
    'inj.detailHint': '> 需要细节：`index_search` 按词找，再按出处去读；没找到就直说不知道。',
    'inj.planMark': '·计划',
    'inj.projectMark': '·项目',
    'inj.category': '（{c}{mark}）',
    'inj.stale': '（失效）',
    'inj.row': '- [{date}]{tag} {word}：{summary}{source}{stale}',
    'inj.preface': '## 开工：先看地图（本会话只提示一次）\n\n'
      + '下面是记忆索引，几十行。接活前扫一眼；有相关的按出处取原文，没有就继续干。\n\n',

    'map.title': '# 记忆索引（地图）',
    'map.notice1': '> 本文件由 `dsh-memory-atlas` 渲染，**不要手改**；真身是同目录的 JSONL。',
    'map.notice2': '> 一行一条，只放指针不放正文；需要细节按「出处」去取。',
    'map.tableHead': '| 日期 | 类别 | 词 | 一句话 | 出处 | 状态 |',
    'map.stateOk': '在',
    'map.stateStale': '失效',
    'map.also': '（另 {n} 条同词）',

    'tool.add.ok': '已加一行索引，共 {total} 条。真身：{path}',
    'tool.add.dup': '这行已经在索引里了（同词同句同出处），共 {total} 条。',
    'tool.add.empty': 'word 和 summary 都不能为空',
    'tool.search.empty': '索引里没找到。要么没记过，要么换个词。',
    'tool.search.row': '- [{date}] {word}：{summary} → {source}{stale}',
    'tool.sync.done': '索引已重渲染：{rows} 行，新标失效 {stale} 条。\n{path}',
    'tool.import.dry': '试跑：扫到 {scanned} 条，预计新增 {added} 行（未写盘）。',
    'tool.import.done': '导入完成：扫到 {scanned} 条，新增 {added} 行，合并 {merged} 行，跳过 {skipped} 行。',
    'tool.import.onlyChain': '目前只支持 source="chain"',
    'tool.import.noChain': '没有配置 chainFile，index_import 不可用',
    'tool.event.new': '新建事件卡：{path}',
  'tool.import.chainMissing': '配置了 chainFile 但文件还不存在——先用 dsh-chain 聊几次，或把 chainFile 设成 false（index_import 只接受 source="chain"）。',
    'tool.event.append': '已追加到事件卡：{path}',
    'tool.event.empty': 'title 和 line 都不能为空',
    'tool.event.closed': '已关闭：{path}',
    'tool.event.notFound': '没找到这张事件卡。',
    'tool.list.empty': '还没有事件卡。',
    'tool.list.row': '- [{month}] {title}（{parts}）',
    'tool.digest.empty': '没有待归档候选。片段攒够后会自己出现。',
    'tool.digest.row': '- {id} [{day}] {title}（{parts}）\n  {suggest} {line}\n  标签：{tags}\n  片段：{samples}',
    'tool.digest.suggest': '疑似已有卡：{title}（{kind}），确认同事件就 event_file(title="{title}") 并进去；否则新建。',
    'tool.digest.footer': '共 {n} 组。确认：event_file(id, title, line, category, type, when)；不记：event_discard(id)。',
    'tool.digest.scanned': '已从 {src} 扫过：新增 {n} 段。',
  'tool.digest.rescan': '回扫（忽略游标）：窗口内扫到 {n} 段，后面 {c} 个候选。',
  'tool.add.merged': '已并入同词条目（句子/出处已更新，旧出处留在 also 里），共 {total} 条。',
  'tool.remove.done': '地图上删掉 {n} 行，还剩 {total} 条。',
  'tool.remove.none': '没有精确匹配的行，{total} 条保持不变。',
  'tool.remove.empty': 'source 和 word 至少给一个（只做精确匹配）',
    'tool.file.ok': '{verb}事件卡：{card}\n索引已补一行：{title}（{type}{when}）\n标签：{tags}',
    'tool.file.verbNew': '新建',
    'tool.file.verbAppend': '追加',
    'tool.file.emptyId': 'id 不能为空',
    'tool.discard.ok': '已丢弃，还剩 {remaining} 组待归档。',
    'tool.discard.notFound': '没找到这条候选。',
    'tool.defaultWord': '记忆',
    'tool.none': '（无）',
    'misc.sep': '·',
    'misc.listSep': '、',
    'misc.chunks': '{n} 段',
  'dig.chunks': '·{n} 段',
    'misc.lines': '{n} 行',

    'dig.pendingItem': '{title}（{type}{when}·{n} 段）',
    'dig.noCandidate': '没有这条待归档候选：{id}',
    'dig.pendingHint': '> 待归档 {n} 组：{names}{more}调 `event_digest` 看候选，'
      + '`event_file` 确认成卡，闲聊用 `event_discard` 丢掉。',

    'doc.node.title': 'Node 版本',
    'doc.node.ok': 'v{v}',
    'doc.node.fail': '需要 Node 22.15 或更高（会话档的 zstd 解压依赖它）。',
    'doc.memoryDir.title': '记忆目录可写',
    'doc.index.title': '索引真身',
    'doc.index.none': '还没有索引文件（第一次写入时自动创建）',
    'doc.index.noneHint': '每次写入（`index_add`、`event_file`、`index_sync`）和插件启动时都会重建。',
    'doc.index.empty': '索引存在但是空的',
    'doc.index.emptyHint': '地图是空的，说明还没有任何写入发生过。',
    'doc.index.ok': '{rows} 行 / {kb} KB',
    'doc.bad.title': 'JSONL 完整性',
    'doc.bad.ok': '没有坏行',
    'doc.bad.warn': '{n} 行解析失败',
    'doc.bad.hint': '坏行会被读取时跳过，不会崩，但说明有半截写入。',
    'doc.dup.title': '同词重复',
    'doc.dup.ok': '一词一格',
    'doc.dup.warn': '{n} 个词占了两格以上',
    'doc.dup.hint': '地图一格一物才有用；可以用 index_sync 重渲染，或人工合并。',
    'doc.stale.title': '失效指针',
    'doc.stale.ok': '没有失效指针',
    'doc.stale.warn': '{n} 行指向的文件已不存在',
    'doc.stale.hint': '跑 index_sync 会重新标；连续失效七天可以删行。',
    'doc.events.title': '事件卡',
    'doc.events.none': '还没有事件目录（第一次写卡时自动创建）',
    'doc.events.empty': '目录在，但一张卡也没有',
    'doc.events.ok': '{n} 张卡',
    'doc.chain.title': 'chain 源（可选）',
    'doc.chain.off': '已关闭，只做本地索引',
    'doc.chain.missing': '没找到 chain 库，chain 兜底不可用',
    'doc.chain.missingHint': '期望位置：{path}；不用 chain 的话把 chainFile 设成 false。',
    'doc.chain.ok': '{n} 条可用记录',
  'doc.chain.optional': '没装；片段源走会话档，不需要兜底',
    'doc.session.title': '会话源（内置）',
    'doc.session.off': '未使用（片段源设成了 chain）',
    'doc.session.missing': '没找到会话目录，自动成卡不会跑',
    'doc.session.missingHint': '期望位置：{path}；除非 DSH_HOME 被改过，DSH 的会话就落在这里。',
    'doc.session.none': '还没有任何会话档',
    'doc.session.stale': '最近 {days} 天没有会话档更新',
    'doc.session.ok': '最近 {days} 天有 {n} 个会话档；最新 {at}',
    'doc.digest.title': '片段归档',
    'doc.digest.off': '已关闭（{mode}/{every}）',
    'doc.digest.noSource': '没有片段源，只能手动 event_log（{policy}）',
    'doc.digest.never': '还没跑过（第一次攒够片段才写状态）',
    'doc.digest.neverHint': '策略是{policy}。',
    'doc.digest.stale': '状态文件 {days} 天没更新',
    'doc.digest.staleHint': '可能是没再聊过天，或片段一直不够 {every} 段。策略是{policy}。',
    'doc.digest.ok': '最近 {days} 天内有更新（{policy}）',
    'doc.policy.ask': '拿不准先问',
    'doc.policy.conservative': '保守并卡',
    'doc.settings.title': '设置页',
    'doc.settings.ok': 'schema 可用（当前 {mode}/{policy}）',
    'doc.settings.warn': '没装 @deepseek-ai/schemastery，设置页不会出现',
    'doc.settings.hint': '插件照常工作，全部用默认值；想让用户点按钮就在 profile 里装一次 schemastery。',
    'doc.inject.title': '注入体积',
    'doc.inject.empty': '索引为空，注入为空',
    'doc.inject.ok': '{rows} 行 / {chars} 字符（上限 {cap}）',
  'doc.inject.over': '注入 {chars} 字符，超过上限 {cap} —— 要么调大 injectMaxChars，要么少带几个字段。',
    'doc.threw': '这一项抛异常，通常是路径不可用。',
    'doc.head': 'dsh-memory-atlas 自检',
    'doc.titleSep': '：',
    'doc.result': '结果：{ok} 正常 / {warn} 警告 / {fail} 失败',
    'doc.dir': '目录：{path}',
    'doc.lang': '语言：{lang}（{source}）',
    'doc.lang.auto': '系统',
    'doc.lang.config': '配置',
    'doc.lang.env': '环境变量',

    'cfg.home': 'DSH_HOME',
    'cfg.memoryDir': '记忆目录',
    'cfg.indexMd': '索引(MD)',
    'cfg.indexJsonl': '索引(JSONL)',
    'cfg.events': '事件卡',
    'cfg.pending': '待归档',
    'cfg.chain': 'chain 源',
    'cfg.off': '（已关闭）',
    'cfg.source': '片段来源',
  },
};

/**
 * 取一个语言的 `t`。缺键时用英文兜底，英文也缺就原样返回键名 ——
 * 宁可界面上露出一串英文键，也不要在运行时抛错把工具调用打断。
 */
export function makeT(lang) {
  const table = MESSAGES[lang] ?? MESSAGES.en;
  const fallback = MESSAGES.en;
  return function t(key, vars) {
    const template = table[key] ?? fallback[key] ?? key;
    if (!vars) return template;
    return template.replace(/\{([A-Za-z0-9_]+)\}/g, (whole, name) => (
      Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : whole
    ));
  };
}

/** 字典本体，测试与 doctor 用。 */
export function dict(lang) {
  return MESSAGES[lang] ?? MESSAGES.en;
}
