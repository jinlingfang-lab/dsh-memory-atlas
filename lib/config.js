/**
 * dsh-memory-map · 配置解析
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

  const categories = Array.isArray(config.categories) && config.categories.length > 0
    ? config.categories.map((c) => String(c).trim()).filter(Boolean).slice(0, 8)
    : ['学习', '生活', '系统'];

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
    categories,
    autoIndex: config.autoIndex !== false,
    // 归档模式：agent = 只产出候选，由模型/人确认后成卡；rules = 规则直接成卡；off = 关。
    digestMode: ['agent', 'rules', 'off'].includes(String(config.digestMode)) ? String(config.digestMode) : 'agent',
    // 拿不准时怎么办：conservative = 并进最相近的卡；ask = 挂起等人确认。
    mergePolicy: String(config.mergePolicy) === 'conservative' ? 'conservative' : 'ask',
    // 攒够几段有效片段才归一次档（兼容旧的 loopEvery）。
    digestEvery: asInt(config.digestEvery ?? config.loopEvery ?? 5, 5, 0, 50),
    injectMaxRows: asInt(config.injectMaxRows ?? 40, 40, 1, 300),
    injectMaxChars: asInt(config.injectMaxChars ?? 2600, 2600, 200, 12000),
    injectFreshDays: asInt(config.injectFreshDays ?? 30, 30, 1, 3650),
  };
}

/** 给工具和 prompt 用的位置摘要，doctor 与日志都会打印它。 */
export function describeOptions(opts) {
  return [
    `DSH_HOME   ${opts.home}`,
    `记忆目录   ${opts.memoryDir}`,
    `索引(MD)   ${opts.indexFile}`,
    `索引(JSONL)${opts.storeFile}`,
    `事件卡     ${opts.eventDir}`,
    `待归档     ${opts.pendingFile}（${opts.digestMode}/${opts.mergePolicy}）`,
    `chain 源   ${opts.chainFile === '' ? '（已关闭）' : opts.chainFile}`,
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
export const Config = Schema ? Schema.object({
  mergePolicy: Schema.union([
    Schema.const('ask').description('拿不准就挂起，等人确认再落卡'),
    Schema.const('conservative').description('拿不准也并进最相近的卡，不许碎卡'),
  ]).default('ask').description('同一件事撞上旧卡时怎么办'),
  digestMode: Schema.union([
    Schema.const('agent').description('只产候选，模型或人确认后才成卡'),
    Schema.const('rules').description('规则直接成卡，没人管也有卡可看'),
    Schema.const('off').description('关闭自动归档，只手动 event_log'),
  ]).default('agent').description('聊天片段要不要自动变成事件卡'),
  digestEvery: Schema.number().default(5).min(0).max(50)
    .description('攒够几段片段归一次档；0 = 关闭'),
  injectMaxRows: Schema.number().default(40).min(1).max(300)
    .description('每轮往上下文里带几行索引；越多越贵'),
  injectMaxChars: Schema.number().default(2600).min(200).max(12000)
    .description('注入段最多多少字符'),
  injectFreshDays: Schema.number().default(30).min(1).max(3650)
    .description('只带最近多少天写过的行进上下文'),
  autoIndex: Schema.boolean().default(true)
    .description('记忆库写入成功后自动补一行索引'),
})
  .description('记忆地图')
  .volatile() : undefined;
