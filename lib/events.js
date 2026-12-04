/**
 * dsh-memory-atlas · 事件卡存储
 *
 * 一张卡 = 一件事从开始到收尾。不是"每天一行"的流水，也不是无底的口袋：
 *   · 状态只有 open / closed，closed 之后只读；
 *   · 超过 EVENT_STALE_DAYS 没有新增，自动视为可归档（close 时才落地）；
 *   · 类别只用一到两个词的简单名（吃、上课、修电脑），细分靠时间。
 *
 * 文件布局：<eventDir>/<月份>/<标题>.md
 * 按月份分目录，是因为分类会变、时间不会变；改分类不该导致搬文件。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { localDay, localMonth } from './time.js';

export const EVENT_STALE_DAYS = 7;
export const DEFAULT_CATEGORIES = ['学习', '生活', '系统'];

/** 标题进文件名前的清洗：去掉非法字符；超长时截断**并补四位指纹**，否则前 40 字相同的两张卡会静默合并成一张。 */
const titleHash = (s) => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(36).slice(-4).padStart(4, '0');
};

const safeName = (s) => {
  const clean = String(s ?? '').replace(/[\\/:*?"<>|\r\n]/g, '_').trim();
  if (clean.length <= 40) return clean;
  return `${clean.slice(0, 36)}~${titleHash(clean)}`;
};

function cardPath(eventDir, month, title) {
  return join(eventDir, month, `${safeName(title)}.md`);
}

const VALID_TYPES = ['事件', '计划', '项目'];

function parseCard(text) {
  const lines = text.split('\n');
  const meta = {};
  const timeline = [];
  for (const line of lines) {
    const m = /^(类别|类型|时间|标签|状态|开始|更新)[:：]\s*(.*)$/.exec(line.trim());
    if (m) { meta[m[1]] = m[2].trim(); continue; }
    const t = /^-\s+(\d{4}-\d{2}-\d{2})\s+(.*)$/.exec(line.trim());
    if (t) timeline.push({ date: t[1], text: t[2] });
  }
  return { meta, timeline };
}

function renderCard(title, meta, timeline) {
  const head = [
    `# ${title}`,
    '',
    `类别: ${meta.类别 ?? '系统'}`,
    `类型: ${meta.类型 ?? '事件'}`,
  ];
  if (meta.时间) head.push(`时间: ${meta.时间}`);
  if (meta.标签) head.push(`标签: ${meta.标签}`);
  head.push(
    `状态: ${meta.状态 ?? 'open'}`,
    `开始: ${meta.开始 ?? ''}`,
    `更新: ${meta.更新 ?? ''}`,
    '',
  );
  const body = timeline.map((t) => `- ${t.date} ${t.text}`);
  return [...head, ...body, ''].join('\n');
}

/** 找卡：先看当月，再看所有月份里同名的。返回 {path, month, title} 或 null。 */
export function findCard(eventDir, title, month) {
  const m = (typeof month === 'string' && /^\d{4}-\d{2}$/.test(month))
    ? month
    : localMonth();
  const direct = cardPath(eventDir, m, title);
  if (existsSync(direct)) return { path: direct, month: m, title };
  if (!existsSync(eventDir)) return null;
  for (const m of readdirSync(eventDir)) {
    const p = cardPath(eventDir, m, title);
    if (existsSync(p)) return { path: p, month: m, title };
  }
  return null;
}

/** 按标签找相似卡：keyHits*3 + titleHits 打分，返回前几个。 */
export function matchCards(eventDir, { title = '', tags = [] } = {}, limit = 3) {
  if (!existsSync(eventDir)) return [];
  const wanted = new Set((Array.isArray(tags) ? tags : [])
    .map((t) => String(t).trim())
    .filter((t) => t.length >= 2));
  const safeT = safeName(title);
  const out = [];
  for (const month of readdirSync(eventDir)) {
    const dir = join(eventDir, month);
    let files = [];
    try { files = readdirSync(dir).filter((f) => f.endsWith('.md')); } catch { continue; }
    for (const f of files) {
      let card;
      try { card = parseCard(readFileSync(join(dir, f), 'utf8')); } catch { continue; }
      const cardTags = new Set(String(card.meta.标签 ?? '').split(/[、,，]/).map((s) => s.trim()).filter(Boolean));
      let keyHits = 0;
      for (const t of wanted) if (cardTags.has(t)) keyHits += 1;
      const titleHits = safeT !== '' && f.replace(/\.md$/, '') === safeT ? 1 : 0;
      const score = keyHits * 3 + titleHits;
      if (score === 0) continue;
      out.push({
        title: f.replace(/\.md$/, ''),
        month,
        path: join(dir, f),
        score,
        keyHits,
        titleHits,
        category: card.meta.类别 ?? '',
        type: card.meta.类型 ?? '事件',
        state: card.meta.状态 ?? 'open',
        updated: card.meta.更新 ?? '',
        tags: [...cardTags].join('、'),
        recent: card.timeline.length > 0 ? card.timeline[card.timeline.length - 1].text : '',
      });
    }
  }
  return out
    .sort((a, b) => b.score - a.score || String(b.updated).localeCompare(String(a.updated)))
    .slice(0, limit);
}

/** 追加一行到事件卡；不存在就新建。返回 {created, path}。 */
export function logEvent(eventDir, { title, category, line, month, type, when, tags, lineDate }, categories = DEFAULT_CATEGORIES) {
  const safeTitle = safeName(title);
  if (safeTitle === '') throw new Error('title 不能为空');
  const today = localDay();
  const useMonth = month && /^\d{4}-\d{2}$/.test(month) ? month : today.slice(0, 7);
  const cat = categories.includes(String(category)) ? String(category) : categories[categories.length - 1];
  const kind = VALID_TYPES.includes(String(type)) ? String(type) : '事件';
  const at = /^\d{4}-\d{2}-\d{2}$/.test(String(lineDate)) ? String(lineDate) : today;
  const whenText = typeof when === 'string' ? when.trim().slice(0, 20) : '';
  const tagText = (Array.isArray(tags) ? tags : (typeof tags === 'string' ? tags.split(/[，,、]/) : []))
    .map((t) => String(t).trim())
    .filter((t) => t.length >= 1 && t.length <= 8 && !/^(的|了|和|与|在|是|就)$/.test(t))
    .slice(0, 4)
    .join('、');
  const existing = findCard(eventDir, safeTitle, useMonth);
  if (existing === null) {
    mkdirSync(join(eventDir, useMonth), { recursive: true });
    const meta = { 类别: cat, 类型: kind, 时间: whenText, 标签: tagText, 状态: 'open', 开始: at, 更新: today };
    const path = cardPath(eventDir, useMonth, safeTitle);
    writeFileSync(path, renderCard(safeTitle, meta, [{ date: at, text: line }]), 'utf8');
    return { created: true, path };
  }
  const card = parseCard(readFileSync(existing.path, 'utf8'));
  card.timeline.push({ date: at, text: line });
  card.meta.更新 = today;
  if (card.meta.状态 === 'closed') card.meta.状态 = 'open'; // 有新进展就不该继续关着
  if (card.meta.类型 === undefined) card.meta.类型 = kind;
  if (!card.meta.时间 && whenText) card.meta.时间 = whenText;
  if (tagText) {
    const merged = new Set(String(card.meta.标签 ?? '').split('、').filter(Boolean));
    for (const t of tagText.split('、')) merged.add(t);
    card.meta.标签 = [...merged].slice(0, 6).join('、');
  }
  writeFileSync(existing.path, renderCard(safeTitle, card.meta, card.timeline), 'utf8');
  return { created: false, path: existing.path };
}

/** 关闭事件：状态改 closed，之后只读。 */
export function closeEvent(eventDir, title, month) {
  const today = localDay();
  const existing = findCard(eventDir, safeName(title), month);
  if (existing === null) return null;
  const card = parseCard(readFileSync(existing.path, 'utf8'));
  card.meta.状态 = 'closed';
  card.meta.更新 = today;
  writeFileSync(existing.path, renderCard(safeName(title), card.meta, card.timeline), 'utf8');
  return existing.path;
}

/** 列事件：可按关键词过滤标题或时间线文本。 */
export function listEvents(eventDir, query = '', limit = 20) {
  if (!existsSync(eventDir)) return [];
  const q = String(query ?? '').toLowerCase().trim();
  const out = [];
  for (const month of readdirSync(eventDir).sort().reverse()) {
    const dir = join(eventDir, month);
    let files = [];
    try { files = readdirSync(dir).filter((f) => f.endsWith('.md')); } catch { continue; }
    for (const f of files) {
      const text = readFileSync(join(dir, f), 'utf8');
      if (q !== '' && !text.toLowerCase().includes(q)) continue;
      const card = parseCard(text);
      out.push({
        month, title: f.replace(/\.md$/, ''),
        category: card.meta.类别 ?? '', type: card.meta.类型 ?? '事件',
        when: card.meta.时间 ?? '', tags: card.meta.标签 ?? '', state: card.meta.状态 ?? 'open',
        updated: card.meta.更新 ?? '', lines: card.timeline.length,
      });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

/** 统计卡数（doctor 用，不读正文）。 */
export function countEvents(eventDir) {
  if (!existsSync(eventDir)) return 0;
  let n = 0;
  for (const month of readdirSync(eventDir)) {
    try { n += readdirSync(join(eventDir, month)).filter((f) => f.endsWith('.md')).length; } catch { /* 跳过坏目录 */ }
  }
  return n;
}
