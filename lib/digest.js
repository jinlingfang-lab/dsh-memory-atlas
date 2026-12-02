/**
 * dsh-memory-kit · 片段归档（候选 → 事件卡）
 *
 * 分工：
 *   代码负责**筛**（闲聊丢掉、按时间断句、成团的才留）；
 *   模型/人负责**命名与提炼**（标题、一句话、类别），通过 `event_file` 落卡。
 *
 * 为什么不让代码直接写卡：一条分类错的卡会长期污染地图，而错一条的修复成本
 * 远高于让模型多调一次工具。所以默认 `digestMode: 'agent'`，只产候选；
 * `rules` 模式是给"没人管、也要有卡"的人用的降级方案。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { addRow } from './store.js';
import { logEvent, matchCards } from './events.js';
import { condense } from './noise.js';
import { readSessionFragments } from './adapters/session.js';
import { makeT } from './i18n.js';
import { localDay, localMonth } from './time.js';

/** 片段时间是 ISO（UTC）串；落卡的日期要取**本地**日历日，否则凌晨会差一天。 */
const dayOf = (iso) => {
  const s = String(iso ?? '');
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s; // 已经是纯日期，别再转时区
  const d = new Date(s);
  return Number.isFinite(d.getTime()) ? localDay(d) : s.slice(0, 10);
};
const monthOf = (iso) => {
  const s = String(iso ?? '');
  if (/^\d{4}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  return Number.isFinite(d.getTime()) ? localMonth(d) : s.slice(0, 7);
};

/* ---------------- 片段来源 ---------------- */

/** 从 chain 的 JSONL 里取"片段"行；只读格式，不 import 对方代码。 */
export function readFragments(chainFile) {
  if (!chainFile || !existsSync(chainFile)) return [];
  const out = [];
  for (const line of readFileSync(chainFile, 'utf8').split('\n')) {
    const s = line.trim();
    if (s === '') continue;
    let o;
    try { o = JSON.parse(s); } catch { continue; }
    if (typeof o?.judgement !== 'string' || !o.judgement.startsWith('片段：')) continue;
    const ts = String(o.ts ?? '');
    if (!/^\d{4}-\d{2}-\d{2}T/.test(ts)) continue;
    out.push({ ts, text: o.judgement });
  }
  return out;
}

/**
 * 按 `fragmentSource` 取片段：
 *   session（默认）→ 读 DSH 自己落的会话档，带增量游标，不依赖任何插件；
 *   chain → 读 dsh-chain 的「片段」行（老用户可继续用）；
 *   auto → 先 session，session 一条都给不出时才退回 chain（旧版没落盘、目录被挪走）。
 * 返回 `{frags, cursors, used}`；`cursors` 原样存进状态文件，下次只解新增帧。
 */
export function collectFragments(opts, { source = '', cursors = {}, sinceTs = '', baseline = false } = {}) {
  const mode = ['auto', 'session', 'chain', 'off'].includes(source) ? source : (opts.fragmentSource ?? 'auto');
  if (mode === 'off') return { frags: [], cursors: null, used: 'off' };
  const chainFrags = () => readFragments(opts.chainFile).filter((f) => sinceTs === '' || f.ts > sinceTs);

  if (mode === 'chain') return { frags: chainFrags(), cursors: null, used: 'chain' };

  const r = readSessionFragments({
    sessionsDir: opts.sessionsDir,
    sinceDays: opts.sessionScanDays,
    sinceTs,
    includeAssistant: opts.includeAssistant,
    cursors,
    baseline,
  });
  if (r.frags.length > 0 || mode === 'session') {
    return { frags: r.frags, cursors: r.cursors, used: 'session' };
  }
  return { frags: chainFrags(), cursors: r.cursors, used: 'chain' };
}

/* ---------------- 候选队列 ---------------- */

function readState(stateFile) {
  try {
    const o = JSON.parse(readFileSync(stateFile, 'utf8'));
    return {
      lastTs: typeof o.lastTs === 'string' ? o.lastTs : '',
      cursors: o.cursors !== null && typeof o.cursors === 'object' ? o.cursors : null,
    };
  } catch {
    return { lastTs: '', cursors: null };
  }
}

/** 游标表只留最近的 200 个会话档，删掉的旧会话不该永久占位。 */
function pruneCursors(cursors, keep = 200) {
  if (cursors === null || typeof cursors !== 'object') return null;
  const keys = Object.keys(cursors);
  if (keys.length <= keep) return cursors;
  const out = {};
  for (const k of keys.slice(-keep)) out[k] = cursors[k];
  return out;
}

function writeState(stateFile, state) {
  try {
    mkdirSync(dirname(stateFile), { recursive: true });
    writeFileSync(stateFile, `${JSON.stringify({
      lastTs: state.lastTs ?? '',
      cursors: pruneCursors(state.cursors ?? null),
    })}\n`, 'utf8');
  } catch { /* 状态丢了最多重复处理一次，幂等兜底 */ }
}

/**
 * 读候选队列：**逐行兜底**。
 * pending.jsonl 是追加写的，断电或进程被杀最容易留下半行；早先版本用 `.map(JSON.parse)`
 * 一炸就把整个队列读成空 —— 那是"用户排了半天队，一次坏行全丢"。坏行跳掉，好行照常返回。
 */
export function readPending(opts) {
  let text = '';
  try {
    text = readFileSync(opts.pendingFile, 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const r = JSON.parse(line);
      if (r !== null && typeof r.id === 'string') out.push(r);
    } catch { /* 半行丢掉，不连坐 */ }
  }
  return out;
}

function writePending(opts, rows) {
  const next = rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length > 0 ? '\n' : '');
  // 内容没变就别写：白白改 mtime 会让"待归档"看起来一直在动，也容易和同步盘抢文件。
  try {
    if (readFileSync(opts.pendingFile, 'utf8') === next) return;
  } catch { /* 首次写或读不到，继续写 */ }
  mkdirSync(dirname(opts.pendingFile), { recursive: true });
  const tmp = `${opts.pendingFile}.tmp`;
  writeFileSync(tmp, next, 'utf8');
  renameSync(tmp, opts.pendingFile);
}


function hash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(36).slice(0, 8);
}

const idOf = (c) => `p_${hash(`${c.start.slice(0, 10)}|${c.title}|${c.line.slice(0, 24)}`)}`;

const kindOf = (type) => (type === '计划' ? 'plan' : (type === '项目' ? 'project' : 'event'));

/**
 * 并卡判断：唯一最优 + 命中够强才叫 strong；打平不猜；只命中一个词算 weak。
 * 多标签候选要求同一张卡命中 ≥2 个标签，避免"一句话跨两件事"被硬并。
 */
function mergeDecision(matches, topics) {
  if (matches.length === 0) return { kind: 'none', top: null };
  const top = matches[0];
  const tied = matches.filter((m) => m.score === top.score).length > 1;
  if (tied) return { kind: 'tie', top };
  const need = (Array.isArray(topics) ? topics.length : 0) >= 2 ? 2 : 1;
  if (top.keyHits >= need) return { kind: 'strong', top };
  return { kind: 'weak', top };
}

/* ---------------- 归档一次 ---------------- */

/**
 * 跑一次归档：读新片段 → 筛 → 成团 → 进候选队列（或直接成卡）。
 * 攒不够 `digestEvery` 段就什么都不做，也不推进 lastTs。
 *
 * 第一次跑（还没有游标）不翻旧账：只把当前各会话档的末尾记成起点，
 * 从这之后的新对话才开始产候选。想回填老对话，手动调 `event_digest` 并留意噪声。
 */
export function intake(opts, { force = false, source = '', rescan = false } = {}) {
  if (opts.digestMode === 'off') return { skipped: 'off' };
  if (opts.digestEvery === 0) return { skipped: 'every=0' };

  const state = readState(opts.stateFile);
  const firstRun = state.cursors === null || Object.keys(state.cursors).length === 0;
  // rescan：忽略游标与基线，把扫描窗口内的旧对话重新过一遍（第一次跑之后想回填只能靠它）。
  // 重复靠候选 id 与 known 集合兜底，已处理过的事件不会重复成卡。
  const r = collectFragments(opts, {
    source,
    cursors: rescan ? {} : (state.cursors ?? {}),
    sinceTs: rescan ? '' : state.lastTs,
    baseline: rescan ? false : firstRun,
  });

  if (r.used === 'off') {
    writeState(opts.stateFile, { lastTs: state.lastTs, cursors: r.cursors });
    return { skipped: 'off' };
  }
  if (firstRun && r.used === 'session' && !rescan) {
    writeState(opts.stateFile, { lastTs: state.lastTs, cursors: r.cursors });
    return { baseline: true, used: r.used, fresh: 0, candidates: 0, created: 0, filed: 0 };
  }

  const fresh = r.frags;
  if (fresh.length === 0) {
    writeState(opts.stateFile, { lastTs: state.lastTs, cursors: r.cursors });
    return { used: r.used, fresh: 0, candidates: 0, filed: 0 };
  }

  if (!force && !rescan && fresh.length < opts.digestEvery) {
    // 不够一次归档就**不推进游标**：否则这几段下次就读不到了，等于被静默吞掉。
    writeState(opts.stateFile, { lastTs: state.lastTs, cursors: state.cursors });
    return { used: r.used, fresh: fresh.length, pendingGate: true, candidates: 0, filed: 0 };
  }

  const { candidates, noise, scattered, kept } = condense(fresh, { categories: opts.categories });

  const rows = readPending(opts);
  const known = new Set(rows.map((r) => r.id));
  let created = 0;
  let filed = 0;

  for (const c of candidates) {
    const id = idOf(c);
    if (known.has(id)) continue;

    const topics = Array.isArray(c.topics) ? c.topics : [];
    const matches = matchCards(opts.eventDir, { title: c.title, tags: topics });
    const decision = mergeDecision(matches, topics);
    const conservative = opts.mergePolicy === 'conservative';
    const canMerge = decision.kind === 'strong'
      || (conservative && (decision.kind === 'weak' || decision.kind === 'tie'));

    // 1) 有把握（或选了保守并卡）：并进已有卡，索引词用卡名，避免同义碎卡
    if (canMerge) {
      const m = decision.top;
      const r = logEvent(opts.eventDir, {
        title: m.title,
        category: m.category || c.category,
        line: c.line,
        month: m.month,
        type: c.type,
        when: c.when,
        tags: topics,
        lineDate: dayOf(c.start),
      }, opts.categories);
      addRow({ indexFile: opts.indexFile, storeFile: opts.storeFile }, {
        word: m.title,
        summary: c.line,
        source: `event:${r.path}`,
        category: m.category || c.category,
        kind: kindOf(c.type),
        date: c.whenDate || dayOf(c.start),
      });
      filed += 1;
      known.add(id);
      continue;
    }

    // 2) rules 模式且完全没有相似卡：直接新建
    if (opts.digestMode === 'rules' && decision.kind === 'none') {
      const r = logEvent(opts.eventDir, {
        title: c.title,
        category: c.category,
        line: c.line,
        month: monthOf(c.start),
        type: c.type,
        when: c.when,
        tags: topics,
        lineDate: dayOf(c.start),
      }, opts.categories);
      addRow({ indexFile: opts.indexFile, storeFile: opts.storeFile }, {
        word: c.title,
        summary: c.line,
        source: `event:${r.path}`,
        category: c.category,
        kind: kindOf(c.type),
        date: c.whenDate || dayOf(c.start),
      });
      filed += 1;
      known.add(id);
      continue;
    }

    // 3) 拿不准（打平 / 只命中一个词）或 agent 模式：挂起，等人或模型裁决
    rows.push({
      id,
      day: dayOf(c.start),
      title: c.title,
      category: c.category,
      type: c.type,
      when: c.when,
      whenDate: c.whenDate,
      line: c.line,
      topics,
      count: c.count,
      samples: c.samples,
      start: c.start,
      end: c.end,
      status: 'pending',
      suggest: decision.kind === 'none' ? '' : decision.top.title,
      matchKind: decision.kind,
      matchScore: decision.kind === 'none' ? 0 : decision.top.score,
      matchTags: decision.kind === 'none' ? '' : decision.top.tags,
      createdAt: new Date().toISOString(),
    });
    known.add(id);
    created += 1;
  }

  // 只保留最近 7 天的已处理项；待归档最多 50 条，超出的丢最老的
  const cutoff = Date.now() - 7 * 86_400_000;
  let compact = rows.filter((r) => {
    if (r.status === 'pending') return true;
    const at = Date.parse(String(r.filedAt ?? r.createdAt ?? ''));
    return Number.isFinite(at) ? at >= cutoff : false;
  });
  const pend = compact.filter((r) => r.status === 'pending');
  if (pend.length > 50) {
    const keepIds = new Set(
      pend.slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 50).map((r) => r.id),
    );
    compact = compact.filter((r) => r.status !== 'pending' || keepIds.has(r.id));
  }

  writePending(opts, compact);
  const maxTs = fresh[fresh.length - 1].ts;
  // 回扫时不要把链式游标倒回去：倒回去等于下次再把同样的片段读一遍。
  const newLastTs = rescan && String(state.lastTs) > String(maxTs) ? state.lastTs : maxTs;
  writeState(opts.stateFile, { lastTs: newLastTs, cursors: r.cursors });

  return {
    used: r.used,
    fresh: fresh.length,
    kept,
    noise,
    scattered,
    candidates: candidates.length,
    created,
    filed,
    lastTs: newLastTs,
    rescan,
  };
}

/* ---------------- 给模型看的候选 ---------------- */

export function listPending(opts, limit = 5) {
  return readPending(opts)
    .filter((r) => r.status === 'pending')
    .sort((a, b) => String(b.day).localeCompare(String(a.day)))
    .slice(0, Math.max(1, limit));
}

/**
 * 确认一条候选：落事件卡 + 写一行索引指针。
 * 标题、类别、一句话可以由模型改写；缺省用候选里的建议值。
 */
export function filePending(opts, loc, { id, title, category, line, type, when, tags }) {
  const t = makeT(opts.lang ?? 'zh');
  const rows = readPending(opts);
  const row = rows.find((r) => r.id === id && r.status === 'pending');
  if (row === undefined) throw new Error(t('dig.noCandidate', { id }));

  const finalTitle = String(title ?? '').trim() || row.title;
  const finalLine = String(line ?? '').trim() || row.line;
  const finalCategory = opts.categories.includes(String(category))
    ? String(category)
    : (row.category ?? opts.categories[opts.categories.length - 1]);
  // 卡里的类型值是中文（旧卡、旧索引都这么存），英文输入归一过去，别让模型两种都得会。
  const TYPE_ALIASES = { 事件: '事件', 计划: '计划', 项目: '项目', event: '事件', plan: '计划', project: '项目' };
  const wanted = TYPE_ALIASES[String(type ?? '').trim().toLowerCase()] ?? TYPE_ALIASES[String(type ?? '').trim()];
  const finalType = wanted ?? (row.type ?? '事件');
  const finalWhen = typeof when === 'string' && when.trim() !== ''
    ? when.trim()
    : (row.when ?? '');
  const finalTags = Array.isArray(tags) && tags.length > 0
    ? tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 4)
    : (Array.isArray(row.topics) ? row.topics.slice(0, 4) : []);

  const r = logEvent(opts.eventDir, {
    title: finalTitle,
    category: finalCategory,
    line: finalLine,
    month: monthOf(row.start ?? row.day),
    type: finalType,
    when: finalWhen,
    tags: finalTags,
    lineDate: dayOf(row.start ?? row.day),
  }, opts.categories);

  addRow(loc, {
    word: finalTitle.slice(0, 16),
    summary: finalLine.slice(0, 80),
    source: `event:${r.path}`,
    category: finalCategory,
    kind: kindOf(finalType),
    date: row.whenDate || dayOf(row.start ?? row.day),
  });

  row.status = 'filed';
  row.card = r.path;
  row.filedAt = new Date().toISOString();
  row.title = finalTitle;
  row.line = finalLine;
  row.category = finalCategory;
  row.type = finalType;
  row.when = finalWhen;
  row.tags = finalTags;
  writePending(opts, rows);

  return { card: r.path, created: r.created, title: finalTitle, type: finalType, when: finalWhen, tags: finalTags };
}

/** 丢掉一条候选（闲聊 / 重复 / 不值得记）。 */
export function discardPending(opts, id) {
  const rows = readPending(opts);
  const row = rows.find((r) => r.id === id && r.status === 'pending');
  if (row === undefined) return { dropped: false, remaining: rows.filter((r) => r.status === 'pending').length };
  row.status = 'dropped';
  row.droppedAt = new Date().toISOString();
  writePending(opts, rows);
  return { dropped: true, remaining: rows.filter((r) => r.status === 'pending').length };
}

/** 注入里的一行提示：有候选就催一次，没有就不出现。 */
export function pendingHint(opts, limit = 3) {
  if (opts.digestMode !== 'agent') return '';
  const t = makeT(opts.lang ?? 'zh');
  const pend = listPending(opts, 100);
  if (pend.length === 0) return '';
  const names = pend.slice(0, limit)
    .map((r) => t('dig.pendingItem', {
      title: r.title,
      type: r.type ?? (opts.lang === 'en' ? 'event' : '事件'),
      when: r.when ? `${t('misc.sep')}${r.when}` : '',
      n: r.count,
    }))
    .join(t('misc.listSep'));
  return t('dig.pendingHint', {
    n: pend.length,
    names,
    more: pend.length > limit ? ' … ' : '',
  });
}
