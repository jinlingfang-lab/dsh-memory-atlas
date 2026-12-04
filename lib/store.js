/**
 * dsh-memory-atlas · 索引存储层
 *
 * 设计要点：**真身是 JSONL，Markdown 是渲染出来的**。
 * 反过来（直接往 md 里追加表格行）有三个坑：
 *   ① md 里有说明文字和 blockquote，追加位置一错就破坏表格；
 *   ② 表格靠 `|` 分隔，正文里出现一个竖线就错位；
 *   ③ 想删一行、改一行，得全文重排，容易改坏。
 * JSONL 一行一条，追加便宜，删改只要重写文件；md 每次整体重渲染。
 *
 * 所有函数第一个参数都是 `loc`：{ indexFile, storeFile }，由 config.js 解析好后传进来。
 * 这样同一份代码能同时服务多个记忆目录，测试里也不必碰真实数据。
 */
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { makeT } from './i18n.js';
import { localDay, validDay } from './time.js';

/** 真身文件：优先用配置里的 storeFile，否则与 md 同目录、同名换 .jsonl。 */
export function storePath(loc) {
  if (typeof loc === 'string') return join(dirname(loc), 'index.jsonl'); // 兼容旧调用
  if (loc.storeFile) return loc.storeFile;
  return join(dirname(loc.indexFile), 'index.jsonl');
}

const mdPath = (loc) => (typeof loc === 'string' ? loc : loc.indexFile);

const isRow = (row) => row !== null && typeof row === 'object' && typeof row.word === 'string';

/** 读全部行；坏行跳过，不抛错（索引坏了不该拖垮会话）。 */
export function readRows(loc) {
  const p = storePath(loc);
  if (!existsSync(p)) return [];
  const out = [];
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    const s = line.trim();
    if (s === '') continue;
    try {
      const row = JSON.parse(s);
      if (isRow(row)) out.push(row);
    } catch {
      /* 坏行跳过 */
    }
  }
  return out;
}

/** 只读统计：总行数、坏行数、失效行数，给 doctor 用。 */
export function inspectRows(loc) {
  const p = storePath(loc);
  if (!existsSync(p)) return { exists: false, rows: 0, bad: 0, stale: 0, bytes: 0 };
  const text = readFileSync(p, 'utf8');
  let rows = 0;
  let bad = 0;
  let stale = 0;
  for (const line of text.split('\n')) {
    const s = line.trim();
    if (s === '') continue;
    try {
      const row = JSON.parse(s);
      if (isRow(row)) {
        rows += 1;
        if (row.stale === true) stale += 1;
      } else {
        bad += 1;
      }
    } catch {
      bad += 1;
    }
  }
  return { exists: true, rows, bad, stale, bytes: Buffer.byteLength(text, 'utf8') };
}

/**
 * 原子写：先写临时文件再改名，避免写一半断电留下半截索引。
 *
 * Windows 上 `rename` 会因 OneDrive/杀软短暂占用而失败（EEXIST/EPERM/EACCES）。
 * 重试三次、每次隔 40ms；仍失败就清掉 `.tmp` 再把错误抛出去 ——
 * 留着半截临时文件比失败更糟，下次人会以为写成功了。
 */
export function writeFileAtomic(p, text) {
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.tmp`;
  writeFileSync(tmp, text, 'utf8');
  let lastErr = null;
  for (let i = 0; i < 3; i += 1) {
    try {
      renameSync(tmp, p);
      return;
    } catch (err) {
      lastErr = err;
      nap(40);
    }
  }
  try { unlinkSync(tmp); } catch { /* 清不掉也不影响把错误抛出去 */ }
  throw lastErr;
}

const LOCK_TIMEOUT_MS = 5000;
const LOCK_STALE_MS = 15000;

const nap = (ms) => {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // 极端环境没有 SharedArrayBuffer：退化成忙等一小会儿，别把流程卡死
    const end = Date.now() + ms;
    while (Date.now() < end) { /* spin */ }
  }
};

/**
 * 索引写锁：DSH 可能有多个窗口/进程指向同一个 `memoryDir`，`index_add` 并行进来时
 * "读全文 → 改 → 写回"会互相覆盖，后写的把先写的行吃掉。
 *
 * 用 `wx` 独占创建锁文件，跨进程也有效；等不到就抛错让人重试，绝不静默丢行。
 * 持锁进程崩了会留下锁文件，所以超过 15s 的锁按陈旧处理。
 */
function withStoreLock(loc, fn) {
  const p = storePath(loc);
  const lockPath = `${p}.lock`;
  mkdirSync(dirname(p), { recursive: true });
  const started = Date.now();
  let fd = null;
  while (fd === null) {
    try {
      fd = openSync(lockPath, 'wx');
      writeFileSync(fd, `${process.pid} ${new Date().toISOString()}\n`, 'utf8');
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      let stale = false;
      try { stale = Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS; } catch { stale = true; }
      if (stale) {
        try { unlinkSync(lockPath); } catch { /* 别人刚删了就算了 */ }
        continue;
      }
      if (Date.now() - started > LOCK_TIMEOUT_MS) {
        throw new Error('memory index is locked by another process; retry in a moment（索引正被另一个进程写入，稍后重试）');
      }
      nap(50);
    }
  }
  try {
    return fn();
  } finally {
    try { closeSync(fd); } catch { /* 已关就忽略 */ }
    try { unlinkSync(lockPath); } catch { /* 已被清走也正常 */ }
  }
}

/** 只写盘、不抢锁：给已经持锁的调用方用。 */
function writeRows(loc, rows) {
  writeFileAtomic(storePath(loc), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

/**
 * 写一行。同一个「词」只占一格地图：
 *   · 词、摘要、出处全相同 → 直接跳过；
 *   · 同词但内容不同 → 合并：保留最新的一行，旧出处塞进 also（最多 5 条）。
 * 理由是地图的用途是"扫一眼认出来"，一个词出现三行，地图就废了。
 */
export function addRow(loc, row) {
  return withStoreLock(loc, () => addRowLocked(loc, row));
}

function addRowLocked(loc, row) {
  const rows = readRows(loc);
  const same = rows.find(
    (r) => r.word === row.word && r.summary === row.summary && r.source === row.source,
  );
  if (same !== undefined) return { added: false, total: rows.length };

  // 日期只认 YYYY-MM-DD；模型传「昨天」这类进去会让 Date.parse 得到 NaN，
  // 而注入层把 NaN 当"新鲜"，那一行就永远不过期。非法值一律回落到今天。
  const date = validDay(row.date) || localDay();
  const byWord = rows.find((r) => r.word === row.word);
  if (byWord !== undefined) {
    const also = Array.isArray(byWord.also) ? byWord.also.slice() : [];
    if (byWord.source && byWord.source !== (row.source ?? '') && !also.includes(byWord.source)) {
      also.unshift(byWord.source);
    }
    byWord.also = [...new Set(also)].slice(0, 5);
    byWord.date = date;
    byWord.summary = row.summary;
    byWord.source = row.source ?? '';
    if (row.category) byWord.category = row.category;
    if (row.kind) byWord.kind = row.kind;
    byWord.stale = false;
    writeRows(loc, rows);
    return { added: false, merged: true, total: rows.length };
  }

  rows.push({
    date,
    word: row.word,
    summary: row.summary,
    source: row.source ?? '',
    ...(row.category ? { category: row.category } : {}),
    ...(row.kind ? { kind: row.kind } : {}),
    stale: false,
  });
  writeRows(loc, rows);
  return { added: true, total: rows.length };
}

/** 按关键词粗筛：词、摘要、出处、类别任一命中即算；`stale` 的排在最后。 */
export function searchRows(loc, query, limit = 8) {
  const q = String(query ?? '').toLowerCase().trim();
  const rows = readRows(loc);
  const hit = q === '' ? rows : rows.filter((r) =>
    `${r.word} ${r.summary} ${r.source} ${r.category ?? ''}`.toLowerCase().includes(q));
  hit.sort((a, b) => Number(a.stale === true) - Number(b.stale === true));
  return hit.slice(0, limit);
}

/** 出处像不像文件路径：带分隔符或盘符才算，纯描述（如「高数窗口 11-27」）不去做存在性体检。 */
function looksLikePath(source) {
  return /[\\/]/.test(source) || /^[A-Za-z]:/.test(source);
}

/** 出处体检：source 指向的文件不存在就标 stale，连续 stale 七天可删。 */
export function markStale(loc, exists) {
  return withStoreLock(loc, () => markStaleLocked(loc, exists));
}

function markStaleLocked(loc, exists) {
  const rows = readRows(loc);
  let changed = 0;
  for (const r of rows) {
    if (r.source === '' || /^(mem|chain|event):/.test(r.source) || !looksLikePath(r.source)) continue;
    const alive = exists(r.source);
    if (!alive && r.stale !== true) {
      r.stale = true;
      r.staleSince = localDay();
      changed += 1;
    }
  }
  if (changed > 0) writeRows(loc, rows);
  return changed;
}

/** 单元格转义：正文里一个 `|` 或换行就会把整张表拆散，渲染前必须收拾掉。 */
const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();

/** 渲染 Markdown：表格 + 一段说明，整体重写。lang 决定表头与状态词。 */
export function renderMarkdown(loc, lang = 'zh') {
  const t = makeT(lang);
  const p = mdPath(loc);
  const rows = readRows(loc);
  rows.sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const head = [
    t('map.title'),
    '',
    t('map.notice1'),
    t('map.notice2'),
    '',
    t('map.tableHead'),
    '|---|---|---|---|---|---|',
  ];
  const body = rows.map((r) => {
    const state = r.stale === true ? t('map.stateStale') : t('map.stateOk');
    const extra = Array.isArray(r.also) && r.also.length > 0 ? t('map.also', { n: r.also.length }) : '';
    return `| ${cell(r.date)} | ${cell(r.category ?? '')} | ${cell(r.word)} | ${cell(r.summary)} | ${cell(`${r.source ?? ''}${extra}`)} | ${cell(state)} |`;
  });

  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, [...head, ...body, ''].join('\n'), 'utf8');
  return body.length;
}

/**
 * 按出处删行：记忆源删掉一条之后调用，做到"内容没了，地图上的指针也没"。
 * 返回删掉的行数；没命中就返回 0，不写盘。
 */
export function removeRowsBySource(loc, source) {
  return withStoreLock(loc, () => removeRowsBySourceLocked(loc, source));
}

function removeRowsBySourceLocked(loc, source) {
  const target = String(source ?? '').trim();
  if (target === '') return 0;
  const rows = readRows(loc);
  const keep = rows.filter((r) => String(r.source ?? '').trim() !== target);
  if (keep.length === rows.length) return 0;
  writeRows(loc, keep);
  return rows.length - keep.length;
}

/**
 * 按索引词删行：一个人名、一件事不再需要了，地图书里不该还留着指针。
 * 名字精确匹配（不做模糊），删错的代价比漏删高。
 */
export function removeRowsByWord(loc, word) {
  return withStoreLock(loc, () => removeRowsByWordLocked(loc, word));
}

function removeRowsByWordLocked(loc, word) {
  const target = String(word ?? '').trim();
  if (target === '') return 0;
  const rows = readRows(loc);
  const keep = rows.filter((r) => String(r.word ?? '').trim() !== target);
  if (keep.length === rows.length) return 0;
  writeRows(loc, keep);
  return rows.length - keep.length;
}

/* ---------------- 取词与摘要：别把标题和正文混在一起 ---------------- */

/** 去掉 Markdown 装饰与首尾空白，压掉连续空白。 */
export function plainText(raw) {
  return String(raw ?? '')
    .replace(/\r/g, '')
    .replace(/^#{1,6}\s*/, '')
    .replace(/^[>*\-\s]+/, '')
    .replace(/`{1,3}/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 正文里第一个标题（# 开头）；没有就返回空串。 */
export function headingText(body) {
  const m = String(body ?? '').match(/^\s*#{1,6}\s+(.+)$/m);
  return m ? plainText(m[1]) : '';
}

/** 正文里第一行有意义的文字，跳过标题行、分隔线、空行。 */
export function firstLine(body) {
  for (const raw of String(body ?? '').replace(/\r/g, '').split('\n')) {
    const t = raw.trim();
    if (t === '' || /^#{1,6}\s/.test(t) || /^[-=*_>\s]{1,}$/.test(t)) continue;
    const p = plainText(t);
    if (p !== '') return p;
  }
  return '';
}

/** 索引里的词：最多十六个字，超出截断并补省略号。 */
export function cleanWord(raw, max = 16) {
  let w = plainText(raw);
  // 中文标题常带副标题，先按分隔符取主句；主句至少 4 字才采用，太短说明分隔符在开头。
  const head = w.split(/[：:——（(]/u)[0].trim();
  if (head.length >= 4) w = head;
  return w.length <= max ? w : w.slice(0, max - 1) + '…';
}

/** 索引里的一句话：优先取正文首行（跳过标题），否则退回标题，最多八十个字。 */
export function summarize(body, max = 80) {
  const line = headingText(body) || firstLine(body);
  const s = plainText(line);
  return s.length <= max ? s : s.slice(0, max - 1) + '…';
}
