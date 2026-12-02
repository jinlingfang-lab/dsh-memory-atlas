/**
 * dsh-memory-map · 记忆索引插件
 *
 * 一句话：**给记忆画一张地图**。一行一条指针（词 / 一句话 / 出处），不存正文。
 *
 * 这个包做五件事：
 *   1. `index_add` / `index_search` / `index_sync` / `index_import` 四个工具
 *   2. 每轮把「最近 N 天的索引」注入上下文（systemPrompt.section）
 *   3. 监听记忆库的写入工具，成功落库后自动补一行指针
 *   4. 事件卡：一件事一张卡，`event_log` / `event_close` / `event_list`
 *   5. 片段归档：攒够片段先筛掉闲聊、按时间断句，成团的进候选队列，
 *      由 `event_digest` 看、`event_file` 确认成卡（可选，需要片段源）
 *
 * 刻意不做：调用第三方模型改写原文、做语义检索、替代记忆库本身。
 * 地图只回答"在哪"，不回答"是什么"。
 */
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { resolveOptions, describeOptions } from './config.js';
import {
  addRow, cleanWord, headingText, markStale, readRows, removeRowsBySource,
  renderMarkdown, searchRows, storePath, summarize,
} from './store.js';
import { buildInjection, openingPreface } from './inject.js';
import { closeEvent, listEvents, logEvent } from './events.js';
import { discardPending, filePending, intake, listPending, pendingHint } from './digest.js';
import { importChainRows } from './adapters/chain.js';
import { formatReport, runDoctor } from './doctor.js';

export const name = 'memory-index';

export const inject = ['tools', 'systemPrompt'];

/**
 * 交给 DSH 设置页的表单 schema。
 * 有 schemastery 时它是一个可渲染的 schema；没有时是 undefined（插件照常工作）。
 */
export { Config } from './config.js';

/** 注入位置：比思维链（SECTION_ORDER）靠后，保证"先看地图"不会顶掉人格。 */
const SECTION_ORDER = 900;

/** 触发自动加行的工具：默认只认"写一条带标题的长内容"的那几个。 */
const DEFAULT_AUTO_TOOLS = ['mnemon_remember', 'mnemon_document_create', 'mnemon_document_manage'];
/** 删除类工具：成功后同步删索引行，做到「记忆没了，地图也空」。 */
const DEFAULT_REMOVE_TOOLS = ['mnemon_forget'];

/** 插件自己的错误日志。静默失败最贵：出问题时至少留一行痕迹。 */
function makeLogger(logDir) {
  return (where, err) => {
    try {
      mkdirSync(logDir, { recursive: true });
      const detail = (err && (err.stack || err.message)) || String(err);
      appendFileSync(join(logDir, 'indexer.log'), `${new Date().toISOString()}\t${where}\t${detail}\n`, 'utf8');
    } catch { /* 日志本身失败就彻底放弃，绝不抛 */ }
  };
}

export function apply(ctx, config) {
  const opts = resolveOptions(config ?? {});
  const loc = { indexFile: opts.indexFile, storeFile: opts.storeFile };
  const logError = makeLogger(opts.logDir);

  const autoIndex = opts.autoIndex;
  const autoTools = new Set(Array.isArray(config?.autoIndexTools) ? config.autoIndexTools.map(String) : DEFAULT_AUTO_TOOLS);
  const removeTools = new Set(Array.isArray(config?.removeTools) ? config.removeTools.map(String) : DEFAULT_REMOVE_TOOLS);

  /** 见过的会话 id：让「开工提示」每个会话只出现一次。 */
  const seenSessions = new Set();
  const disposers = [];

  const paths = {
    indexFile: opts.indexFile,
    storeFile: storePath(loc),
    eventDir: opts.eventDir,
    logDir: opts.logDir,
    chainFile: opts.chainFile || '（关闭）',
  };

  /* ---------------- 工具 ---------------- */

  disposers.push(ctx.tools.register({
    name: 'index_add',
    description:
      'Add one line to the memory index: a word, a one-line note of what lives there, '
      + 'and where the full record is (file path, mem:<id>, chain:<id>, or event:<card path>). '
      + 'The index is a map, not a second copy — never paste the record body here.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        word: { type: 'string', description: 'One or two words, e.g. 高数 / 修电脑 / 吃饭.' },
        summary: { type: 'string', description: 'One short line: what is there.' },
        source: { type: 'string', description: 'Where the full record is: file path, mem:<id>, chain:<id>, or event:<card path>.' },
        category: { type: 'string', description: 'Optional event type, e.g. 学习 / 生活 / 系统.' },
        date: { type: 'string', description: 'Optional YYYY-MM-DD; defaults to today.' },
      },
      required: ['word', 'summary'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          added: { type: 'boolean' },
          total: { type: 'integer' },
          storePath: { type: 'string' },
        },
        required: ['added', 'total', 'storePath'],
      },
      render: (_args, v) => [{ type: 'text', text: v.added
        ? `已加一行索引，共 ${v.total} 条。真身：${v.storePath}`
        : `这行已经在索引里了（同词同句同出处），共 ${v.total} 条。` }],
    },
    execute: async (args) => {
      const word = String(args?.word ?? '').trim();
      const summary = String(args?.summary ?? '').trim();
      if (word === '' || summary === '') throw new Error('word 和 summary 都不能为空');
      const r = addRow(loc, {
        word, summary,
        source: String(args?.source ?? '').trim(),
        category: String(args?.category ?? '').trim(),
        date: typeof args?.date === 'string' ? args.date : undefined,
      });
      return { added: r.added, total: r.total, storePath: paths.storeFile };
    },
  }));

  disposers.push(ctx.tools.register({
    name: 'index_search',
    description:
      'Search the memory index by keyword. Returns matching rows with their source pointers; '
      + 'read the source only when the pointer looks relevant. Cheaper than recalling everything.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'Keyword in Chinese or English.' },
        limit: { type: 'integer', description: 'Default 8, max 20.' },
      },
      required: ['query'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          total: { type: 'integer' },
          rows: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                date: { type: 'string' },
                word: { type: 'string' },
                summary: { type: 'string' },
                source: { type: 'string' },
                stale: { type: 'boolean' },
              },
              required: ['date', 'word', 'summary', 'source', 'stale'],
            },
          },
        },
        required: ['total', 'rows'],
      },
      render: (_args, v) => ([{
        type: 'text',
        text: v.total === 0
          ? '索引里没找到。要么没记过，要么换个词。'
          : v.rows.map((r) => `- [${r.date}] ${r.word}：${r.summary} → ${r.source}${r.stale ? '（失效）' : ''}`).join('\n'),
      }]),
    },
    execute: async (args) => {
      const limit = Math.min(20, Math.max(1, Number(args?.limit) || 8));
      const rows = searchRows(loc, String(args?.query ?? ''), limit);
      return {
        total: rows.length,
        rows: rows.map((r) => ({
          date: String(r.date ?? ''),
          word: String(r.word ?? ''),
          summary: String(r.summary ?? ''),
          source: String(r.source ?? ''),
          stale: r.stale === true,
        })),
      };
    },
  }));

  disposers.push(ctx.tools.register({
    name: 'index_sync',
    description:
      'Re-render the Markdown index from its JSONL source, and mark rows whose file pointer no longer exists. '
      + 'Run it at the end of a session or after deleting files.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          rows: { type: 'integer' },
          stale: { type: 'integer' },
          mdPath: { type: 'string' },
        },
        required: ['rows', 'stale', 'mdPath'],
      },
      render: (_args, v) => [{ type: 'text', text: `索引已重渲染：${v.rows} 行，新标失效 ${v.stale} 条。\n${v.mdPath}` }],
    },
    execute: async () => {
      const stale = markStale(loc, (p) => existsSync(p));
      const rows = renderMarkdown(loc);
      return { rows, stale, mdPath: opts.indexFile };
    },
  }));

  disposers.push(ctx.tools.register({
    name: 'index_import',
    description:
      'Bulk-build index rows from an existing memory store. Currently source="chain" reads a chain-style JSONL '
      + '(id/ts/judgement/conclusion) and writes one pointer per record with source chain:<id>. Idempotent: '
      + 'running it twice merges instead of duplicating. Use dryRun first to see the count.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        source: { type: 'string', description: 'Only "chain" for now. Default chain.' },
        limit: { type: 'integer', description: 'Max records to take, newest first. Default 500.' },
        sinceDays: { type: 'integer', description: 'Only records newer than N days. Default 0 = all.' },
        dryRun: { type: 'boolean', description: 'Count only, write nothing.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          scanned: { type: 'integer' },
          added: { type: 'integer' },
          merged: { type: 'integer' },
          skipped: { type: 'integer' },
          dryRun: { type: 'boolean' },
        },
        required: ['scanned', 'added', 'merged', 'skipped', 'dryRun'],
      },
      render: (_a, v) => ([{ type: 'text', text: v.dryRun
        ? `试跑：扫到 ${v.scanned} 条，预计新增 ${v.added} 行（未写盘）。`
        : `导入完成：扫到 ${v.scanned} 条，新增 ${v.added} 行，合并 ${v.merged} 行，跳过 ${v.skipped} 行。` }]),
    },
    execute: async (args) => {
      const source = String(args?.source ?? 'chain');
      if (source !== 'chain') throw new Error('目前只支持 source="chain"');
      if (!opts.chainFile) throw new Error('没有配置 chainFile，index_import 不可用');
      const r = importChainRows(loc, opts.chainFile, {
        limit: Math.min(5000, Math.max(1, Number(args?.limit) || 500)),
        sinceDays: Math.max(0, Number(args?.sinceDays) || 0),
        dryRun: args?.dryRun === true,
      });
      if (!r.dryRun && r.added + r.merged > 0) renderMarkdown(loc);
      return r;
    },
  }));

  disposers.push(ctx.tools.register({
    name: 'memory_doctor',
    description:
      'Run the self-check: paths, permissions, index integrity, event cards, optional chain source, '
      + 'injection size. Returns OK/WARN/FAIL per item and a one-line hint for each warning.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          okCount: { type: 'integer' },
          warnCount: { type: 'integer' },
          failCount: { type: 'integer' },
          report: { type: 'string' },
        },
        required: ['ok', 'okCount', 'warnCount', 'failCount', 'report'],
      },
      render: (_a, v) => ([{ type: 'text', text: v.report }]),
    },
    execute: async () => {
      const r = runDoctor(opts);
      return {
        ok: r.ok,
        okCount: r.counts.ok,
        warnCount: r.counts.warn,
        failCount: r.counts.fail,
        report: formatReport(r),
      };
    },
  }));

  /* ---------------- 每轮注入 ---------------- */

  disposers.push(ctx.systemPrompt.section({
    name: 'memory-index:map',
    order: SECTION_ORDER,
    text: ({ scope } = {}) => {
      try {
        if (readRows(loc).length === 0) return '';
        const sid = scope?.id ?? '';
        let preface = '';
        if (sid !== '' && !seenSessions.has(sid)) {
          seenSessions.add(sid);
          preface = openingPreface();
        }
        return buildInjection(loc, opts, { preface, hint: pendingHint(opts) });
      } catch (err) {
        logError('systemPrompt', err);
        return ''; // 注入失败宁可不注入，也不能拖垮这一轮
      }
    },
  }));

  /* ---------------- 记忆库写入后自动补行 ---------------- */

  /** 待配对的 tool/call：callId -> { name, args } */
  const pending = new Map();
  let pendingSeq = 0;

  const pickText = (v, keys) => {
    for (const k of keys) {
      if (typeof v?.[k] === 'string' && v[k].trim() !== '') return v[k].trim();
    }
    return '';
  };

  if (autoIndex) {
    disposers.push(ctx.on('session/event', (_session, event) => {
      try {
        if (event?.type === 'tool/call' && typeof event.data?.name === 'string') {
          const tool = event.data.name;
          if (!autoTools.has(tool) && !removeTools.has(tool)) return;
          const callId = typeof event.data.callId === 'string' ? event.data.callId : '';
          if (callId === '') return;
          // tool/call 的 arguments 是 JSON 字符串（会话事件按 wire 形态记录），先解析再取字段
          let rawArgs = event.data.arguments ?? {};
          if (typeof rawArgs === 'string') {
            try { rawArgs = JSON.parse(rawArgs); } catch { rawArgs = {}; }
          }
          pending.set(callId, { tool, args: (rawArgs !== null && typeof rawArgs === 'object') ? rawArgs : {} });
          pendingSeq += 1;
          // 兜底：pending 不该无限长
          if (pending.size > 32) {
            const first = pending.keys().next().value;
            pending.delete(first);
          }
          return;
        }
        if (event?.type !== 'tool/result') return;
        const message = event.data?.message ?? {};
        const callId = typeof message?.source?.callId === 'string'
          ? message.source.callId
          : (typeof message?.toolCallId === 'string' ? message.toolCallId : '');
        if (callId === '') return;
        const call = pending.get(callId);
        if (call === undefined) return;
        pending.delete(callId);
        // 失败的结果不建索引
        const content = message?.content;
        const texts = Array.isArray(content)
          ? content.map((c) => (typeof c?.text === 'string' ? c.text : '')).join('\n')
          : (typeof content === 'string' ? content : '');
        if (texts === '' || /"error"|"action"\s*:\s*"failed"|没能写入|失败|not saved|rejected|delegated"\s*:\s*true[\s\S]{0,80}?"action"\s*:\s*"failed"/i.test(texts.slice(0, 600))) return;

        // 删除类：先删行再返回，不参与下面的补行逻辑
        if (removeTools.has(call.tool)) {
          const id = pickText(call.args, ['id']);
          const removed = id === '' ? 0 : removeRowsBySource(loc, 'mem:' + id);
          if (removed > 0) renderMarkdown(loc);
          return;
        }

        // 词：先认显式字段，再退 tags[0]、category，最后拿正文标题兜底
        const tags = Array.isArray(call.args?.tags) ? call.args.tags : [];
        const body = pickText(call.args, ['summary', 'content', 'text', 'note']);
        const word = cleanWord(
          pickText(call.args, ['word', 'title', 'name', 'kind'])
          || (typeof tags[0] === 'string' ? tags[0] : '')
          || pickText(call.args, ['category'])
          || headingText(body)
          || '记忆',
        );
        const summary = summarize(body);
        if (summary === '' || word === '') return;
        // 出处：结果里优先找 JSON 的 "id"，再退 <id>；都抓不到才记工具名
        const jsonId = texts.match(/"id"\s*:\s*"([A-Za-z0-9_-]{4,64})"/);
        const tagId = texts.match(/<([A-Za-z0-9_-]{6,64})>/);
        const source = jsonId ? `mem:${jsonId[1]}` : (tagId ? `mem:${tagId[1]}` : `tool:${call.tool}`);
        addRow(loc, { word, summary, source });
        renderMarkdown(loc);
      } catch (err) {
        logError('autoIndex', err); /* 自动补行失败不影响主流程，但留痕 */
      }
    }));
  }

  /* ---------------- 片段归档（筛出头绪，不替模型下结论） ---------------- */

  if (opts.digestMode !== 'off' && opts.digestEvery > 0 && typeof ctx.on === 'function') {
    let lastRun = 0;
    let running = false;
    const tick = () => {
      if (running) return;
      if (Date.now() - lastRun < 60_000) return; // 一分钟最多扫一次库
      running = true;
      lastRun = Date.now();
      try {
        const r = intake(opts);
        if ((r.created ?? 0) > 0) logError('digest', `新进 ${r.created} 组候选（${r.fresh} 段，闲聊 ${r.noise}）`);
        if ((r.filed ?? 0) > 0) logError('digest', `规则成卡 ${r.filed} 张`);
      } catch (err) {
        logError('digest', err);
      } finally {
        running = false;
      }
    };
    try {
      const off = ctx.on('session/event', () => { try { tick(); } catch { /* 回调里绝不抛 */ } });
      if (typeof off === 'function') disposers.push(off);
    } catch {
      /* 订阅不到就只靠手动 event_digest，不影响索引其他功能 */
    }
  }

  /* ---------------- 事件卡 ---------------- */

  disposers.push(ctx.tools.register({
    name: 'event_log',
    description:
      'Record one line in an event card: one thing from start to finish, not a per-day journal. '
      + 'If a card with the same title exists (open or closed), the line is appended; otherwise a card is created. '
      + 'Category must be one short word from the configured list (default 学习 / 生活 / 系统).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        title: { type: 'string', description: 'Event title, e.g. 高数第九章 / 修电脑 / 记忆系统改造.' },
        category: { type: 'string', description: 'One word only, from the configured categories.' },
        line: { type: 'string', description: 'One line: what happened.' },
        month: { type: 'string', description: 'Optional YYYY-MM for the folder; defaults to this month.' },
      },
      required: ['title', 'line'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          created: { type: 'boolean' },
          path: { type: 'string' },
        },
        required: ['created', 'path'],
      },
      render: (_a, v) => ([{ type: 'text', text: (v.created ? '新建事件卡：' : '已追加到事件卡：') + v.path }]),
    },
    execute: async (args) => {
      const title = String(args?.title ?? '').trim();
      const line = String(args?.line ?? '').trim();
      if (title === '' || line === '') throw new Error('title 和 line 都不能为空');
      const category = String(args?.category ?? '').trim();
      return logEvent(opts.eventDir, {
        title, category, line,
        month: typeof args?.month === 'string' ? args.month : undefined,
      }, opts.categories);
    },
  }));

  disposers.push(ctx.tools.register({
    name: 'event_close',
    description: 'Close an event card (state becomes closed; closed cards are read-only in practice).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        title: { type: 'string', description: 'Exact event title.' },
        month: { type: 'string', description: 'Optional YYYY-MM hint.' },
      },
      required: ['title'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          closed: { type: 'boolean' },
          path: { type: 'string' },
        },
        required: ['closed', 'path'],
      },
      render: (_a, v) => ([{ type: 'text', text: v.closed ? '已关闭：' + v.path : '没找到这张事件卡。' }]),
    },
    execute: async (args) => {
      const path = closeEvent(opts.eventDir, String(args?.title ?? ''), args?.month);
      return { closed: path !== null, path: path ?? '' };
    },
  }));

  disposers.push(ctx.tools.register({
    name: 'event_list',
    description: 'List event cards, newest month first, optionally filtered by a keyword in the card text.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'Keyword; omit for recent events.' },
        limit: { type: 'integer', description: 'Default 20, max 50.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          total: { type: 'integer' },
          events: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                month: { type: 'string' },
                title: { type: 'string' },
                category: { type: 'string' },
                type: { type: 'string' },
                when: { type: 'string' },
                tags: { type: 'string' },
                state: { type: 'string' },
                updated: { type: 'string' },
                lines: { type: 'integer' },
              },
              required: ['month', 'title', 'category', 'type', 'when', 'tags', 'state', 'updated', 'lines'],
            },
          },
        },
        required: ['total', 'events'],
      },
      render: (_a, v) => ([{
        type: 'text',
        text: v.total === 0
          ? '还没有事件卡。'
          : v.events.map((e) => `- [${e.month}] ${e.title}（${e.category}·${e.type}${e.when ? `·${e.when}` : ''}${e.tags ? `·${e.tags}` : ''}·${e.state}·${e.lines} 行）`).join('\n'),
      }]),
    },
    execute: async (args) => {
      const limit = Math.min(50, Math.max(1, Number(args?.limit) || 20));
      const events = listEvents(opts.eventDir, String(args?.query ?? ''), limit);
      return { total: events.length, events };
    },
  }));

  /* ---------------- 片段归档工具 ---------------- */

  disposers.push(ctx.tools.register({
    name: 'event_digest',
    description:
      'Show pending event candidates condensed from recent conversation fragments. '
      + 'Chatter, acknowledgements and one-liners are already filtered out; each candidate is a group of turns '
      + 'about one thing. Read the samples, then call event_file with a better title/one-liner, or event_discard if it is not worth a card. '
      + 'When a candidate carries suggestCard, the matcher thinks an open card already covers it: pass that exact title to event_file to append instead of creating a near-duplicate.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: { type: 'integer', description: 'Default 5, max 20.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          pending: { type: 'integer' },
          candidates: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                day: { type: 'string' },
                title: { type: 'string' },
                category: { type: 'string' },
                type: { type: 'string' },
                when: { type: 'string' },
                tags: { type: 'array', items: { type: 'string' } },
                suggestCard: { type: 'string' },
                matchKind: { type: 'string' },
                count: { type: 'integer' },
                line: { type: 'string' },
                samples: { type: 'array', items: { type: 'string' } },
              },
              required: ['id', 'day', 'title', 'category', 'type', 'when', 'tags', 'suggestCard', 'matchKind', 'count', 'line', 'samples'],
            },
          },
        },
        required: ['pending', 'candidates'],
      },
      render: (_a, v) => ([{
        type: 'text',
        text: v.pending === 0
          ? '没有待归档候选。片段攒够后会自己出现。'
          : v.candidates.map((c) => `- ${c.id} [${c.day}] ${c.title}（${c.category}·${c.type}${c.when ? `·${c.when}` : ''}·${c.count} 段）\n  ${c.suggestCard ? `疑似已有卡：${c.suggestCard}（${c.matchKind}），确认同事件就 event_file(title="${c.suggestCard}") 并进去；否则新建。\n  ` : ''}标签：${c.tags.join('、') || '（无）'}\n  ${c.line}\n  片段：${c.samples.slice(0, 3).join(' / ')}`).join('\n')
            + `\n\n共 ${v.pending} 组。确认：event_file(id, title, line, category, type, when)；不记：event_discard(id)。`,
      }]),
    },
    execute: async (args) => {
      const limit = Math.min(20, Math.max(1, Number(args?.limit) || 5));
      const rows = listPending(opts, limit);
      return {
        pending: listPending(opts, 100).length,
        candidates: rows.map((r) => ({
          id: r.id,
          day: String(r.day ?? ''),
          title: String(r.title ?? ''),
          category: String(r.category ?? ''),
          type: String(r.type ?? '事件'),
          when: String(r.when ?? ''),
          tags: Array.isArray(r.topics) ? r.topics.map(String) : [],
          suggestCard: String(r.suggest ?? ''),
          matchKind: String(r.matchKind ?? 'none'),
          count: Number(r.count ?? 0),
          line: String(r.line ?? ''),
          samples: Array.isArray(r.samples) ? r.samples.map(String) : [],
        })),
      };
    },
  }));

  disposers.push(ctx.tools.register({
    name: 'event_file',
    description:
      'Turn one pending candidate into an event card and one index row. '
      + 'Pass a refined title and one-line summary when the suggested ones are vague; the card path becomes the row source. '
      + 'This is the only step that writes a card, so do it after reading the samples. '
      + 'Same title as an existing card appends a timeline line to it — use that for follow-ups on the same plan or project.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Candidate id from event_digest.' },
        title: { type: 'string', description: 'Event title, short and specific. Defaults to the suggested one.' },
        category: { type: 'string', description: 'One word from the configured categories.' },
        type: { type: 'string', enum: ['事件', '计划', '项目'], description: '事件 = 已发生；计划 = 将来要做；项目 = 跨多个日子的长期事.' },
        when: { type: 'string', description: 'Time anchor as written, e.g. 上个月 / 下周 / 2026-11-05. Defaults to the suggested one.' },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional 2–4 tags for finding this card later; defaults to the suggested topics.',
        },
        line: { type: 'string', description: 'One line: what actually happened. Defaults to the suggested one.' },
      },
      required: ['id'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          card: { type: 'string' },
          created: { type: 'boolean' },
          title: { type: 'string' },
          type: { type: 'string' },
          when: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
        },
        required: ['card', 'created', 'title', 'type', 'when', 'tags'],
      },
      render: (_a, v) => ([{ type: 'text', text: `${v.created ? '新建' : '追加'}事件卡：${v.card}\n索引已补一行：${v.title}（${v.type}${v.when ? ` · ${v.when}` : ''}）\n标签：${v.tags.join('、') || '（无）'}` }]),
    },
    execute: async (args) => {
      const id = String(args?.id ?? '').trim();
      if (id === '') throw new Error('id 不能为空');
      const r = filePending(opts, loc, {
        id,
        title: typeof args?.title === 'string' ? args.title : undefined,
        category: typeof args?.category === 'string' ? args.category : undefined,
        type: typeof args?.type === 'string' ? args.type : undefined,
        when: typeof args?.when === 'string' ? args.when : undefined,
        tags: Array.isArray(args?.tags) ? args.tags.map(String) : undefined,
        line: typeof args?.line === 'string' ? args.line : undefined,
      });
      renderMarkdown(loc);
      return r;
    },
  }));

  disposers.push(ctx.tools.register({
    name: 'event_discard',
    description: 'Drop one pending candidate without filing it (chatter, duplicate, or not worth remembering).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Candidate id from event_digest.' },
      },
      required: ['id'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          dropped: { type: 'boolean' },
          remaining: { type: 'integer' },
        },
        required: ['dropped', 'remaining'],
      },
      render: (_a, v) => ([{ type: 'text', text: v.dropped ? `已丢弃，还剩 ${v.remaining} 组待归档。` : '没找到这条候选。' }]),
    },
    execute: async (args) => discardPending(opts, String(args?.id ?? '').trim()),
  }));

  /* ---------------- 收尾 ---------------- */


  ctx.on('dispose', () => {
    pending.clear();
    for (const off of disposers.reverse()) {
      try { off?.(); } catch { /* 卸载失败别拖垮进程 */ }
    }
  });

  try {
    mkdirSync(opts.memoryDir, { recursive: true });
    if (readRows(loc).length > 0 && !existsSync(opts.indexFile)) renderMarkdown(loc);
  } catch { /* 启动阶段任何异常都吞掉 */ }

  if (typeof ctx.logger?.info === 'function') {
    ctx.logger.info(`[dsh-memory-map] ready; rows=${readRows(loc).length}; autoIndex=${autoIndex}; digest=${opts.digestMode}/${opts.digestEvery}\n${describeOptions(opts)}`);
  }
}
