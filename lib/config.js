/**
 * dsh-memory-atlas · 配置解析
 *
 * 一条硬规则：**代码里不出现任何绝对路径**。
 * 所有位置都由下面三项之一决定，优先级从高到低：
 *   1. profile 里传给插件的 config
 *   2. 环境变量（DSH_HOME / DSH_MEMORY_DIR）
 *   3. 默认值：$DSH_HOME/memory
 *
 * 这样同一个人换机器、换用户名、换盘符，只需要改环境变量，不用改代码。
 */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { makeT, resolveLangDetail } from './i18n.js';

/**
 * schemastery 是**可选依赖**。
 *
 * 有它 → 导出 `Config`，DSH 设置页里就会出现这个插件的表单；
 * 没有它 → 插件照常工作，只是没有设置页，全部用默认值。
 *
 * 为什么不用硬 import：本地 `link:` / `file:` 装插件时宿主不一定会跑依赖安装，
 * 插件目录下没有 node_modules 就会整包加载失败——宁可少一个设置页，不能整个挂掉。
 */
let Schema = null;
try {
  const mod = await import('@deepseek-ai/schemastery');
  Schema = mod?.default ?? mod;
  if (typeof Schema?.object !== 'function') Schema = null;
} catch {
  Schema = null;
}

/** schemastery 是否可用（自检用）。 */
export const settingsSchemaReady = Schema !== null;

/** DSH 的家目录：默认 ~/.dsh，可用 DSH_HOME 覆盖。 */
export function resolveDshHome(env = process.env) {
  const raw = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : '';
  return resolve(raw !== '' ? raw : join(homedir(), '.dsh'));
}

const asPath = (value) => {
  if (typeof value !== 'string') return '';
  const t = value.trim();
  return t === '' ? '' : resolve(t);
};

const asInt = (value, fallback, min, max) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
};

/**
 * 把用户配置 + 环境变量归一成内部选项。
 * 返回的对象里所有路径都是解析过的绝对路径，其余是确定类型的标量。
 */
export function resolveOptions(config = {}, env = process.env) {
  const home = resolveDshHome(env);

  const memoryDir = asPath(config.memoryDir)
    || asPath(env.DSH_MEMORY_DIR)
    || join(home, 'memory');

  const indexFile = asPath(config.indexFile) || join(memoryDir, 'index.md');
  // 真身是 JSONL，Markdown 只是渲染产物；默认与 md 同名换扩展名。
  const storeFile = asPath(config.storeFile) || indexFile.replace(/\.md$/i, '.jsonl');
  const eventDir = asPath(config.eventDir) || join(memoryDir, 'events');
  const logDir = asPath(config.logDir) || join(memoryDir, 'logs');
  const stateFile = asPath(config.stateFile) || join(memoryDir, '.loop-state.json');
  const pendingFile = asPath(config.pendingFile) || join(memoryDir, 'pending.jsonl');

  // chain 是可选的观察源：没装 / 没配就不跑五轮成卡，其余功能照常。
  const chainFile = config.chainFile === false
    ? ''
    : (asPath(config.chainFile) || join(home, 'memories', '.chain-shared', 'chains.jsonl'));

  // 会话档是**内置**源：DSH 自己把对话落在 $DSH_HOME/sessions 下，不需要额外插件。
  const sessionsDir = asPath(config.sessionsDir) || join(home, 'sessions');

  const categories = Array.isArray(config.categories) && config.categories.length > 0
    ? config.categories.map((c) => String(c).trim()).filter(Boolean).slice(0, 8)
    : ['学习', '生活', '系统'];

  // 界面语言：auto = 跟随系统区域；zh / en = 强制。插件页标题与说明另由 DSH 自己按语言选。
  const { lang, source: langSource } = resolveLangDetail(config.language, env);

  return {
    home,
    memoryDir,
    indexFile,
    storeFile,
    eventDir,
    logDir,
    stateFile,
    pendingFile,
    chainFile,
    sessionsDir,
    categories,
    autoIndex: config.autoIndex !== false,
    // 片段从哪来：auto = 先用内置会话档，读不到再退回 chain；session / chain = 只用那一个；off = 关。
    fragmentSource: ['auto', 'session', 'chain', 'off'].includes(String(config.fragmentSource))
      ? String(config.fragmentSource)
      : 'auto',
    // 只扫最近几天的会话档：老对话不翻，扫太多只会把旧事翻出来。
    sessionScanDays: asInt(config.sessionScanDays ?? 7, 7, 1, 90),
    // 助手的话默认不进片段：计划和经历几乎都在用户那边，助手的长解释只会加噪。
    includeAssistant: config.includeAssistant === true,
    // 归档模式：agent = 只产出候选，由模型/人确认后成卡；rules = 规则直接成卡；off = 关。
    digestMode: ['agent', 'rules', 'off'].includes(String(config.digestMode)) ? String(config.digestMode) : 'agent',
    // 拿不准时怎么办：conservative = 并进最相近的卡；ask = 挂起等人确认。
    mergePolicy: String(config.mergePolicy) === 'conservative' ? 'conservative' : 'ask',
    // 攒够几段有效片段才归一次档（兼容旧的 loopEvery）。
    digestEvery: asInt(config.digestEvery ?? config.loopEvery ?? 5, 5, 0, 50),
    injectMaxRows: asInt(config.injectMaxRows ?? 40, 40, 1, 300),
    injectMaxChars: asInt(config.injectMaxChars ?? 2600, 2600, 200, 12000),
    injectFreshDays: asInt(config.injectFreshDays ?? 30, 30, 1, 3650),
    lang,
    langSource,
    languageSetting: String(config.language ?? 'auto'),
  };
}

/** 给工具和 prompt 用的位置摘要，doctor 与日志都会打印它。 */
export function describeOptions(opts) {
  const t = makeT(opts.lang ?? 'zh');
  const src = opts.fragmentSource;
  const where = src === 'chain' ? opts.chainFile
    : src === 'off' ? t('cfg.off')
      : `${opts.sessionsDir}${src === 'auto' ? ` (+ ${t('cfg.chain')})` : ''}`;
  return [
    `${t('cfg.home')}   ${opts.home}`,
    `${t('cfg.memoryDir')}   ${opts.memoryDir}`,
    `${t('cfg.indexMd')}   ${opts.indexFile}`,
    `${t('cfg.indexJsonl')}${opts.storeFile}`,
    `${t('cfg.events')}     ${opts.eventDir}`,
    `${t('cfg.pending')}     ${opts.pendingFile}（${opts.digestMode}/${opts.mergePolicy}）`,
    `${t('cfg.source')}   ${src} → ${where}`,
  ].join('\n');
}

/**
 * DSH 设置页的表单（schema 驱动，宿主负责校验与持久化）。
 *
 * 只暴露「用户真的会想调」的几项；路径类不放进表单——那些跟机器绑定，
 * 更适合用 DSH_HOME / DSH_MEMORY_DIR 环境变量，写进设置反而换机就坏。
 *
 * `.volatile()` 是关键：DSH 的 SettingsForms.describe() 只列带 volatile 字段的
 * 插件，少了这个标记，schema 再全也不会出现在设置页。语义上也对——这些值
 * 改了应该不重启就生效，resolveOptions 每轮重新读。
 */
/**
 * 中英双语说明：schemastery 的 description 支持 `{ en, zh }` 字典，
 * 宿主按客户端语言取一条；只写字符串的话所有语言都看同一句。
 */
const D = (en, zh) => ({ en, zh });

export const Config = Schema ? Schema.object({
  language: Schema.union([
    Schema.const('auto').description(D('Follow the system language', '跟随系统语言')),
    Schema.const('zh').description(D('Chinese', '中文')),
    Schema.const('en').description(D('English', '英文')),
  ]).default('auto').description(D(
    'Language for injected text and tool replies. The plugin page follows the client language separately.',
    '注入文字与工具回显用什么语言。插件页的标题和说明由 DSH 按客户端语言另选。',
  )),
  mergePolicy: Schema.union([
    Schema.const('ask').description(D('Hold when unsure, ask before filing', '拿不准就挂起，等人确认再落卡')),
    Schema.const('conservative').description(D('Merge into the nearest card rather than split', '拿不准也并进最相近的卡，不许碎卡')),
  ]).default('ask').description(D(
    'What to do when a new thing looks like an existing card',
    '同一件事撞上旧卡时怎么办',
  )),
  fragmentSource: Schema.union([
    Schema.const('auto').description(D('Built-in session logs first, chain as fallback', '先用内置会话档，读不到再退回 chain')),
    Schema.const('session').description(D('Built-in session logs only (no other plugin needed)', '只用内置会话档（不需要别的插件')),
    Schema.const('chain').description(D('Only the dsh-chain fragment store', '只用 dsh-chain 的片段库')),
    Schema.const('off').description(D('No automatic fragments; manual event_log only', '不自动取片段，只手动 event_log')),
  ]).default('auto').description(D(
    'Where conversation fragments come from before they become cards',
    '片段从哪来。默认读 DSH 自己落的会话档，不用另装插件。',
  )),
  sessionScanDays: Schema.number().default(7).min(1).max(90)
    .description(D(
      'Only read session logs touched in the last N days',
      '只读最近 N 天内动过的会话档；老对话不翻出来',
    )),
  includeAssistant: Schema.boolean().default(false)
    .description(D(
      'Also read assistant replies as fragments (more noise)',
      '把助手的回复也当片段（噪声更多，默认关）',
    )),
  digestMode: Schema.union([
    Schema.const('agent').description(D('Candidates only; file after a model or human confirms', '只产候选，模型或人确认后才成卡')),
    Schema.const('rules').description(D('File cards by rule, no confirmation', '规则直接成卡，没人管也有卡可看')),
    Schema.const('off').description(D('No automatic digest; manual event_log only', '关闭自动归档，只手动 event_log')),
  ]).default('agent').description(D(
    'Should conversation fragments turn into event cards automatically',
    '聊天片段要不要自动变成事件卡',
  )),
  digestEvery: Schema.number().default(5).min(0).max(50)
    .description(D('Digest every N useful fragments; 0 = off', '攒够几段片段归一次档；0 = 关闭')),
  injectMaxRows: Schema.number().default(40).min(1).max(300)
    .description(D('Index rows injected each turn; more rows cost more', '每轮往上下文里带几行索引；越多越贵')),
  injectMaxChars: Schema.number().default(2600).min(200).max(12000)
    .description(D('Character budget for the injected section', '注入段最多多少字符')),
  injectFreshDays: Schema.number().default(30).min(1).max(3650)
    .description(D('Only inject rows written in the last N days', '只带最近多少天写过的行进上下文')),
  autoIndex: Schema.boolean().default(true)
    .description(D('Add one index row after a memory write succeeds', '记忆库写入成功后自动补一行索引')),
})
  .description(D('Memory Atlas', '记忆图册'))
  .volatile() : undefined;
