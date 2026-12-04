/**
 * dsh-memory-atlas · 注入装配
 *
 * 这是整个包唯一需要"算预算"的地方：每轮只带最近 N 天的索引，最多若干行、若干字符。
 * 抽成纯函数，一是为了 doctor 能直接量出"这一轮会注入多少"，二是测试不必起插件。
 *
 * 文字语言取 `opts.lang`（config.js 已判定好），跟随系统或用户设置。
 */
import { readRows } from './store.js';
import { makeT } from './i18n.js';

/**
 * 注入里的出处要短：绝对路径一条就吃掉 60–90 字符，两行就能顶掉一整条记忆。
 * 只保留协议前缀 + 末两段，人找得到，模型也知道去哪儿翻。
 */
function shortSource(src) {
  const s = String(src ?? '');
  const m = /^(file|event|mem|chain):(.+)$/.exec(s);
  const kind = m ? `${m[1]}:` : '';
  const rest = (m ? m[2] : s).replace(/\\/g, '/');
  if (!/^[A-Za-z]:\//.test(rest) && !rest.startsWith('/')) return s;
  if (rest.length <= 46) return s;
  const parts = rest.split('/').filter(Boolean);
  return `${kind}…/${parts.slice(-2).join('/')}`;
}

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

  // 预算要算**整段**，不能只算数据行：标题、说明、待归档提示、结尾 hint 都占字符。
  // 早先只算行，实测 200 字符的上限能注出 224 —— doctor 还永远说 OK。
  const head = [t('inj.heading'), ''];
  const tail = ['', t('inj.detailHint')];
  const fixed = head.join('\n').length + tail.join('\n').length
    + preface.length
    + (hint === '' ? 0 : hint.length + 2); // hint 前面还有一个空行
  let used = fixed;
  let shown = 0;
  const body = [];
  for (const r of fresh) {
    const mark = r.kind === 'plan' ? t('inj.planMark') : (r.kind === 'project' ? t('inj.projectMark') : '');
    const tag = r.category ? t('inj.category', { c: r.category, mark }) : '';
    const line = t('inj.row', {
      date: r.date,
      tag,
      word: r.word,
      summary: r.summary,
      source: r.source ? ` → ${shortSource(r.source)}` : '',
      stale: r.stale ? t('inj.stale') : '',
    });
    if (used + line.length + 1 > opts.injectMaxChars) break; // +1 是换行
    body.push(line);
    used += line.length + 1;
    shown += 1;
  }
  // 一行都塞不下时，宁可只留待归档提示：让用户知道"有东西没归档"，比整段消失好。
  if (shown === 0) return hint === '' ? '' : `${hint}\n`;
  return preface + [...head, ...body, ...tail].join('\n') + (hint === '' ? '' : `\n\n${hint}`);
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
