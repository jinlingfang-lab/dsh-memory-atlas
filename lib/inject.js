/**
 * dsh-memory-map · 注入装配
 *
 * 这是整个包唯一需要"算预算"的地方：每轮只带最近 N 天的索引，最多若干行、若干字符。
 * 抽成纯函数，一是为了 doctor 能直接量出"这一轮会注入多少"，二是测试不必起插件。
 *
 * 文字语言取 `opts.lang`（config.js 已判定好），跟随系统或用户设置。
 */
import { readRows } from './store.js';
import { makeT } from './i18n.js';

/**
 * 生成注入文本。
 * @param {object} loc    { indexFile, storeFile }
 * @param {object} opts   config.js 解析出的选项
 * @param {object} extra  { preface: 会话开场提示（每会话一次）, hint: 待归档提示行 }
 */
export function buildInjection(loc, opts, { preface = '', hint = '' } = {}) {
  const t = makeT(opts.lang ?? 'zh');
  const rows = readRows(loc);
  if (rows.length === 0) return hint === '' ? '' : `${hint}\n`;

  const since = Date.now() - opts.injectFreshDays * 86_400_000;
  const fresh = rows
    .filter((r) => {
      const ts = Date.parse(String(r.date ?? ''));
      return !Number.isFinite(ts) || ts >= since;
    })
    .sort((a, b) => String(b.date).localeCompare(String(a.date)))
    .slice(0, opts.injectMaxRows);

  const lines = [t('inj.heading'), ''];
  let used = 0;
  let shown = 0;
  for (const r of fresh) {
    const mark = r.kind === 'plan' ? t('inj.planMark') : (r.kind === 'project' ? t('inj.projectMark') : '');
    const tag = r.category ? t('inj.category', { c: r.category, mark }) : '';
    const line = t('inj.row', {
      date: r.date,
      tag,
      word: r.word,
      summary: r.summary,
      source: r.source ? ` → ${r.source}` : '',
      stale: r.stale ? t('inj.stale') : '',
    });
    if (used + line.length > opts.injectMaxChars) break;
    lines.push(line);
    used += line.length;
    shown += 1;
  }
  if (shown === 0) return '';
  lines.push('', t('inj.detailHint'));
  if (hint !== '') lines.push('', hint);
  return preface + lines.join('\n');
}

/** 只量不注：doctor 用。返回 { chars, rows, freshRows }。 */
export function measureInjection(loc, opts) {
  const text = buildInjection(loc, opts);
  return {
    chars: text.length,
    rows: text === '' ? 0 : text.split('\n').filter((l) => l.startsWith('- ')).length,
    totalRows: readRows(loc).length,
  };
}

/** 每个会话开场只提示一次的那段话。 */
export function openingPreface(lang = 'zh') {
  return makeT(lang)('inj.preface');
}
