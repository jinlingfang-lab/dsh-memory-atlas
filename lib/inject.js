/**
 * dsh-memory-map · 注入装配
 *
 * 这是整个包唯一需要"算预算"的地方：每轮只带最近 N 天的索引，最多若干行、若干字符。
 * 抽成纯函数，一是为了 doctor 能直接量出"这一轮会注入多少"，二是测试不必起插件。
 */
import { readRows } from './store.js';

/**
 * 生成注入文本。
 * @param {object} loc    { indexFile, storeFile }
 * @param {object} opts   config.js 解析出的选项
 * @param {object} extra  { preface: 会话开场提示（每会话一次）, hint: 待归档提示行 }
 */
export function buildInjection(loc, opts, { preface = '', hint = '' } = {}) {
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

  const lines = ['## 记忆索引（地图，不是正文）', ''];
  let used = 0;
  let shown = 0;
  for (const r of fresh) {
    const mark = r.kind === 'plan' ? '·计划' : (r.kind === 'project' ? '·项目' : '');
    const tag = r.category ? `（${r.category}${mark}）` : '';
    const line = `- [${r.date}]${tag} ${r.word}：${r.summary}${r.source ? ` → ${r.source}` : ''}${r.stale ? '（失效）' : ''}`;
    if (used + line.length > opts.injectMaxChars) break;
    lines.push(line);
    used += line.length;
    shown += 1;
  }
  if (shown === 0) return '';
  lines.push('', '> 需要细节：`index_search` 按词找，再按出处去读；没找到就直说不知道。');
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
export function openingPreface() {
  return '## 开工：先看地图（本会话只提示一次）\n\n'
    + '下面是记忆索引，几十行。接活前扫一眼；有相关的按出处取原文，没有就继续干。\n\n';
}
