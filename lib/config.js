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
