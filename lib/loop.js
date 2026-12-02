/**
 * dsh-memory-kit · 攒片段成事件卡
 *
 * 目标：不等人来整理 —— 每攒够 `every` 段新片段，就自动：
 *   ① 把这几段并进当天的事件卡（时间线追加，重复行跳过）；
 *   ② 在索引里写/更新一行指针（词=日期+日常，出处=卡路径，类别=当天多数票）；
 *   ③ 重渲染索引 Markdown。
 *
 * 为什么按「片段数」而不是「轮次」计：每轮对话本来就会往缓冲里落一段原文，
 * 片段数就是轮次数，而且它写盘了、重启不会归零；纯内存计数重启就丢。
 *
 * 幂等：同一天重复跑只追加没写过的行，索引行按「词」合并 —— 跑多少次结果一样。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { addRow, renderMarkdown, readRows } from './store.js';
import { findCard, logEvent, DEFAULT_CATEGORIES } from './events.js';

/** 明显不是"发生过的事"的行：快照表头、JSON、标签。 */
const NOISE = /^\s*(MNEMON RUNTIME|RUNTIME MEMORY SNAPSHOT|\{|\[|<\w+)/;

const strip = (s) => String(s).replace(/^片段：/, '').replace(/\s+/g, ' ').trim();

const CAT_RULES = [
  ['系统', /插件|dsh|报错|索引|脚本|部署|权限|配置|安装|运行时|快照/i],
  ['学习', /课|作业|考试|论文|笔记|雅思|刷题|复习|高数|线代/i],
];

/** 一条片段归哪一类：先按规则，最后落到最后一个默认类别（一般是「生活」）。 */
function categoryOfOne(text, categories) {
  for (const [name, re] of CAT_RULES) {
    if (categories.includes(name) && re.test(text)) return name;
  }
  return categories[categories.length - 1];
}

function majority(texts, categories) {
  const v = new Map();
  for (const t of texts) {
    const c = categoryOfOne(t, categories);
    v.set(c, (v.get(c) ?? 0) + 1);
  }
  return [...v.entries()].sort((a, b) => b[1] - a[1])[0][0];
}

/** 已写进卡里的时间线文本（用来跳过重复行）。 */
function existingLines(card) {
  if (card === null || !existsSync(card.path)) return new Set();
  const set = new Set();
  for (const line of readFileSync(card.path, 'utf8').split('\n')) {
    const m = /^- \d{4}-\d{2}-\d{2} (.+)$/.exec(line.trim());
    if (m) set.add(m[1]);
  }
  return set;
}

function readState(stateFile) {
  try {
    const o = JSON.parse(readFileSync(stateFile, 'utf8'));
    return { lastTs: typeof o.lastTs === 'string' ? o.lastTs : '' };
  } catch {
    return { lastTs: '' };
  }
}

function writeState(stateFile, state) {
  try {
    mkdirSync(dirname(stateFile), { recursive: true });
    writeFileSync(stateFile, JSON.stringify(state) + '\n', 'utf8');
  } catch { /* 状态丢了最多重复处理一次，幂等兜底 */ }
}

/**
 * 跑一次。返回 { fragments, days, cards }；没有新片段就返回 0。
 * @param {object} args { loc, opts, force }
 */
export function runEventLoop({ loc, opts, force = false }) {
  const chainsFile = opts.chainFile;
  if (!chainsFile || !existsSync(chainsFile)) return { fragments: 0, days: 0, cards: 0 };
  const state = readState(opts.stateFile);
  const raw = readFileSync(chainsFile, 'utf8');
  if (raw === '') return { fragments: 0, days: 0, cards: 0 };

  const fresh = [];
  for (const line of raw.split('\n')) {
    const s = line.trim();
    if (s === '') continue;
    let o;
    try { o = JSON.parse(s); } catch { continue; }
    if (typeof o.judgement !== 'string' || !o.judgement.startsWith('片段：')) continue;
    const ts = String(o.ts ?? '');
    if (!/^\d{4}-\d{2}-\d{2}T/.test(ts)) continue;
    if (!force && state.lastTs !== '' && ts <= state.lastTs) continue;
    if (NOISE.test(strip(o.judgement))) continue;
    fresh.push({ ts, day: ts.slice(0, 10), text: strip(o.judgement).slice(0, 120) });
  }

  if (!force && fresh.length < opts.loopEvery) {
    // 没攒够就什么都不写 —— 但也不推进 lastTs，下次一起算
    return { fragments: fresh.length, days: 0, cards: 0, pending: true };
  }
  if (fresh.length === 0) return { fragments: 0, days: 0, cards: 0 };

  fresh.sort((a, b) => a.ts.localeCompare(b.ts));
  const byDay = new Map();
  for (const f of fresh) {
    if (!byDay.has(f.day)) byDay.set(f.day, []);
    byDay.get(f.day).push(f);
  }

  const categories = opts.categories ?? DEFAULT_CATEGORIES;
  let cards = 0;
  for (const [day, list] of byDay) {
    const title = `${day} 日常`;
    const category = majority(list.map((f) => f.text), categories);
    const card = findCard(opts.eventDir, title, day.slice(0, 7));
    const seen = existingLines(card);
    let wrote = 0;
    for (const f of list) {
      if (seen.has(f.text)) continue;
      logEvent(opts.eventDir, { title, category, line: f.text, month: day.slice(0, 7) }, categories);
      seen.add(f.text);
      wrote += 1;
    }
    if (wrote === 0) continue;
    cards += 1;
    const path = card?.path ?? findCard(opts.eventDir, title, day.slice(0, 7))?.path ?? '';
    const total = seen.size;
    addRow(loc, {
      word: title,
      summary: `当天 ${total} 段对话：${list[0].text.slice(0, 46)}`,
      source: path,
      category,
      date: day,
    });
  }

  const maxTs = fresh[fresh.length - 1].ts;
  writeState(opts.stateFile, { lastTs: maxTs });
  if (cards > 0) renderMarkdown(loc);
  return { fragments: fresh.length, days: byDay.size, cards };
}

/** 索引里现在有多少条「日期 日常」卡 —— 自查用。 */
export function countEventRows(loc) {
  return readRows(loc).filter((r) => /^\d{4}-\d{2}-\d{2} 日常$/.test(String(r.word ?? ''))).length;
}
