import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';

import { resolveOptions } from '../lib/config.js';
import { addRow, inspectRows, markStale, readRows, renderMarkdown, searchRows } from '../lib/store.js';
import { buildInjection, measureInjection } from '../lib/inject.js';
import { closeEvent, listEvents, logEvent, matchCards } from '../lib/events.js';
import { buildEpisodes, condense, isNoise, parseWhen, terms } from '../lib/noise.js';
import { discardPending, filePending, intake, listPending, pendingHint } from '../lib/digest.js';
import { importChainRows, readChainRecords } from '../lib/adapters/chain.js';
import { decodeSessionBuffer, listSessionFiles, readSessionFragments } from '../lib/adapters/session.js';
import { runDoctor, formatReport } from '../lib/doctor.js';
import { detectSystemLang, makeT, resolveLangDetail } from '../lib/i18n.js';

const tempDir = () => mkdtempSync(join(tmpdir(), 'dmk-'));
const locOf = (opts) => ({ indexFile: opts.indexFile, storeFile: opts.storeFile });

/** 造一份和 DSH 一样的会话档：一个记录一帧 zstd，帧里一行 JSON。 */
const userMsg = (ms, text) => ({ type: 'user/message', time: ms, data: { content: [{ type: 'text', text }] } });
const assistantMsg = (ms, text) => ({ type: 'assistant/message', time: ms, data: { content: [{ type: 'text', text }] } });
const frame = (rec) => zstdCompressSync(Buffer.from(`${JSON.stringify(rec)}\n`));
const writeSession = (dir, name, records) => {
  const file = join(dir, 'sessions', 'ws', name, 'session.v4.jsonl.zstd');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, Buffer.concat(records.map(frame)));
  return file;
};
const appendSession = (file, records) => appendFileSync(file, Buffer.concat(records.map(frame)));

/** 写一个 chain 形态的片段库：judgement 以「片段：」开头。 */
const writeFragments = (path, texts, startHour = 12) => {
  const rows = texts.map((text, i) => JSON.stringify({
    id: `c_${i}`,
    ts: `2026-12-02T${String(startHour).padStart(2, '0')}:${String(i * 3).padStart(2, '0')}:00.000Z`,
    judgement: text.startsWith('片段：') ? text : `片段：${text}`,
    tags: ['海马体'],
  }));
  writeFileSync(path, `${rows.join('\n')}\n`, 'utf8');
};

test('配置：默认落在 DSH_HOME/memory，显式配置优先', () => {
  const home = tempDir();
  const a = resolveOptions({}, { DSH_HOME: home });
  assert.equal(a.memoryDir, join(home, 'memory'));
  assert.equal(a.indexFile, join(home, 'memory', 'index.md'));
  assert.equal(a.storeFile, join(home, 'memory', 'index.jsonl'));
  assert.equal(a.digestMode, 'agent');
  assert.equal(a.digestEvery, 5);

  const custom = resolveOptions({ memoryDir: join(home, 'x'), chainFile: false }, { DSH_HOME: home });
  assert.equal(custom.memoryDir, join(home, 'x'));
  assert.equal(custom.chainFile, '');
});

test('索引：一词一格、同词合并、可搜索', () => {
  const dir = tempDir();
  const opts = resolveOptions({ memoryDir: dir }, { DSH_HOME: dir });
  const loc = locOf(opts);

  assert.equal(addRow(loc, { word: '高数', summary: '二重积分', source: 'mem:aaa' }).added, true);
  assert.equal(addRow(loc, { word: '高数', summary: '二重积分', source: 'mem:aaa' }).added, false);
  const merged = addRow(loc, { word: '高数', summary: '三重积分', source: 'mem:bbb' });
  assert.equal(merged.merged, true);

  const rows = readRows(loc);
  assert.equal(rows.length, 1, '同词只能占一格');
  assert.equal(rows[0].also.length, 1, '旧出处进 also');

  assert.equal(searchRows(loc, '三重').length, 1);
  assert.equal(searchRows(loc, '不存在的词').length, 0);
});

test('渲染与失效：文件没了标 stale，前缀 ID 不体检', () => {
  const dir = tempDir();
  const opts = resolveOptions({ memoryDir: dir }, { DSH_HOME: dir });
  const loc = locOf(opts);

  addRow(loc, { word: '笔记', summary: '高数第九章', source: join(dir, 'gone.md') });
  addRow(loc, { word: '判断', summary: '为什么选 bge-m3', source: 'chain:c_1' });
  const changed = markStale(loc, (p) => p === join(dir, 'exists.md'));
  assert.equal(changed, 1);
  const rows = readRows(loc);
  assert.equal(rows.find((r) => r.word === '笔记').stale, true);
  assert.equal(rows.find((r) => r.word === '判断').stale, false);

  const n = renderMarkdown(loc, 'zh');
  assert.equal(n, 2);
  assert.match(readFileSync(opts.indexFile, 'utf8'), /记忆索引/);
});

test('注入：行数与字符双预算', () => {
  const dir = tempDir();
  const opts = resolveOptions({ memoryDir: dir, injectMaxRows: 3, injectMaxChars: 500 }, { DSH_HOME: dir });
  const loc = locOf(opts);
  for (let i = 1; i <= 6; i += 1) {
    addRow(loc, { word: `词${i}`, summary: `第 ${i} 条`, source: `mem:${i}`, date: `2026-12-0${i}` });
  }
  const text = buildInjection(loc, opts);
  const lines = text.split('\n').filter((l) => l.startsWith('- '));
  assert.ok(lines.length <= 3, `实际 ${lines.length} 行`);
  assert.ok(text.length <= 600, `实际 ${text.length} 字符`);
  const m = measureInjection(loc, opts);
  assert.equal(m.totalRows, 6);
});

test('注入：待归档提示只在有候选时出现', () => {
  const dir = tempDir();
  const opts = resolveOptions({ memoryDir: dir, language: 'zh' }, { DSH_HOME: dir });
  const loc = locOf(opts);
  assert.equal(pendingHint(opts), '', '没有候选时不该有提示');

  addRow(loc, { word: '索引', summary: '地图协议', source: 'mem:1' });
  const chainFile = join(dir, 'chains.jsonl');
  const opts2 = resolveOptions({ memoryDir: dir, chainFile, language: 'zh' }, { DSH_HOME: dir });
  writeFragments(chainFile, [
    '今天在改索引插件，先补覆盖',
    '索引插件这版还要补覆盖，顺便把三套 ID 互链',
    '好的收到',
    '嗯嗯',
    '哈哈哈',
    '索引插件后面每五轮做一次事件分类',
  ]);
  intake(opts2);
  const hint = pendingHint(opts2);
  assert.match(hint, /待归档 1 组/);
  const text = buildInjection(loc, opts2, { hint });
  assert.match(text, /event_digest/);
});

test('文档结构：一句闲聊进不了候选，成团的进队列', () => {
  assert.equal(isNoise('片段：好的'), true);
  assert.equal(isNoise('片段：嗯嗯'), true);
  assert.equal(isNoise('片段：今天在改索引插件，先补覆盖'), false);
  assert.ok(terms('今天在改索引插件，先补覆盖').includes('索引插件') || terms('今天在改索引插件，先补覆盖').length > 0);

  const eps = buildEpisodes([
    { ts: '2026-12-02T10:00:00.000Z', text: '片段：索引插件先补覆盖' },
    { ts: '2026-12-02T10:05:00.000Z', text: '片段：索引插件再把三套 ID 互链' },
    { ts: '2026-12-02T14:00:00.000Z', text: '片段：晚饭吃了牛肉面' },
  ]);
  assert.ok(eps.episodes.length >= 2, '隔了四小时要断开');
  assert.equal(eps.noise, 0);
});

test('chain 导入：只取有效记录，跑两次不重复', () => {
  const dir = tempDir();
  const opts = resolveOptions({ memoryDir: dir }, { DSH_HOME: dir });
  const loc = locOf(opts);

  const chainFile = join(dir, 'chains.jsonl');
  const lines = [
    { id: 'c_1', ts: '2026-11-20T10:00:00.000Z', judgement: '判断：注入该只带地图', conclusion: '因为上下文会爆', tags: ['核心'] },
    { id: 'c_2', ts: '2026-11-21T10:00:00.000Z', judgement: '片段：原始原文不进地图', tags: ['海马体'] },
    { id: 'c_3', ts: '2026-11-22T10:00:00.000Z', judgement: '判断：事件卡按天合并', tags: ['事实'] },
  ];
  writeFileSync(chainFile, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');

  assert.equal(readChainRecords(chainFile).length, 2, '片段行应被跳过');
  const first = importChainRows(loc, chainFile);
  assert.equal(first.added, 2);
  const second = importChainRows(loc, chainFile);
  assert.equal(second.added, 0);
  assert.equal(readRows(loc).length, 2);
  assert.equal(readRows(loc)[0].source.startsWith('chain:'), true);
});

test('事件卡：同标题追加、可关闭、可列举', () => {
  const dir = tempDir();
  const eventDir = join(dir, 'events');
  const a = logEvent(eventDir, { title: '修电脑', category: '系统', line: '风扇不转' });
  assert.equal(a.created, true);
  const b = logEvent(eventDir, { title: '修电脑', category: '系统', line: '换了电源' });
  assert.equal(b.created, false);
  assert.equal(b.path, a.path);
  assert.equal(listEvents(eventDir).length, 1);
  assert.ok(closeEvent(eventDir, '修电脑'));
  assert.equal(listEvents(eventDir)[0].state, 'closed');
});

const EVENT_TALK = [
  '今天在改索引插件，先补覆盖',
  '索引插件这版还要补覆盖，顺便把三套 ID 互链',
  '好的收到',
  '嗯嗯',
  '哈哈哈',
  '索引插件后面每五轮做一次事件分类',
];

test('归档（agent）：闲聊被筛掉，只产候选，不自动写卡', () => {
  const dir = tempDir();
  const chainFile = join(dir, 'chains.jsonl');
  const opts = resolveOptions({ memoryDir: dir, chainFile }, { DSH_HOME: dir });
  const loc = locOf(opts);
  writeFragments(chainFile, EVENT_TALK);

  const r = intake(opts);
  assert.equal(r.noise, 3, `噪声应被筛掉 3 段，实际 ${r.noise}`);
  assert.equal(r.filed, 0, 'agent 模式不自动写卡');
  assert.ok(r.created >= 1, '至少要产出一组候选');
  assert.equal(readRows(loc).length, 0, '候选不进索引');
  assert.equal(listPending(opts).length, r.created);

  // 攒不够就不动：把 lastTs 前面的片段删掉，只剩 1 段
  writeFragments(chainFile, ['只剩一段索引插件的内容'], 20);
  const again = intake(opts);
  assert.equal(again.pendingGate, true, '一段不该触发归档');
});

test('归档（agent）：确认候选 → 写卡 + 落一行指针', () => {
  const dir = tempDir();
  const chainFile = join(dir, 'chains.jsonl');
  const opts = resolveOptions({ memoryDir: dir, chainFile }, { DSH_HOME: dir });
  const loc = locOf(opts);
  writeFragments(chainFile, EVENT_TALK);
  intake(opts);

  const cand = listPending(opts)[0];
  assert.ok(cand, '应该有候选');
  const res = filePending(opts, loc, { id: cand.id, title: '记忆索引协议改造', line: '补覆盖并把三套 ID 互链' });
  assert.equal(existsSync(res.card), true);
  assert.equal(readRows(loc).length, 1);
  assert.match(readRows(loc)[0].source, /^event:/);
  assert.equal(readRows(loc)[0].word, '记忆索引协议改造');
  assert.equal(listPending(opts).length, 0, '确认后不应再挂起');
  assert.equal(pendingHint(opts), '');
});

test('归档（agent）：可以丢掉不值得记的候选', () => {
  const dir = tempDir();
  const chainFile = join(dir, 'chains.jsonl');
  const opts = resolveOptions({ memoryDir: dir, chainFile }, { DSH_HOME: dir });
  writeFragments(chainFile, EVENT_TALK);
  intake(opts);
  const cand = listPending(opts)[0];
  const r = discardPending(opts, cand.id);
  assert.equal(r.dropped, true);
  assert.equal(listPending(opts).length, 0);
  assert.equal(readRows(locOf(opts)).length, 0, '丢掉的候选不该留索引');
});

test('归档（rules）：没有模型也能直接成卡', () => {
  const dir = tempDir();
  const chainFile = join(dir, 'chains.jsonl');
  const opts = resolveOptions({ memoryDir: dir, chainFile, digestMode: 'rules' }, { DSH_HOME: dir });
  const loc = locOf(opts);
  writeFragments(chainFile, EVENT_TALK);
  const r = intake(opts);
  assert.ok(r.filed >= 1, 'rules 模式应直接写卡');
  assert.equal(readRows(loc).length, r.filed);
  assert.ok(listEvents(opts.eventDir).length >= 1);
  assert.equal(listPending(opts).length, 0, 'rules 模式不产候选');
});

test('时间锚：上个月 / 下周 / 明天 落成具体日期', () => {
  const ts = '2026-12-02T10:00:00.000Z'; // 周三
  const last = parseWhen('上个月和朋友出去吃饭', ts);
  assert.equal(last.date, '2026-11-01');
  assert.equal(last.kind, 'past');

  const next = parseWhen('下个星期我要做个项目', ts);
  assert.equal(next.date, '2026-12-07', '下周一是 12-07');
  assert.equal(next.kind, 'future');

  assert.equal(parseWhen('明天下午见', ts).date, '2026-12-03');
  assert.equal(parseWhen('11月5号体检', ts).date, '2026-11-05');
});

test('情绪只表达态度：不进地图', () => {
  const ts = '2026-12-02T10:00:00.000Z';
  assert.equal(isNoise('片段：澜姐晚安，萌的呀', ts), true, '纯情绪该丢');
  assert.equal(isNoise('片段：好嘟！澜姐辛苦啦~', ts), true, '撒娇该丢');
  assert.equal(isNoise('片段：上个月和朋友出去吃饭', ts), false, '带事件的话要留');
});

test('事件粒度：单条带时间锚也能成候选，且能分出计划', () => {
  const past = condense([{ ts: '2026-12-02T10:00:00.000Z', text: '片段：上个月和朋友出去吃饭' }]);
  assert.equal(past.candidates.length, 1, '一句带锚的事不该漏');
  assert.equal(past.candidates[0].type, '事件');
  assert.equal(past.candidates[0].when, '上个月');
  assert.equal(past.candidates[0].whenDate, '2026-11-01');

  const future = condense([{ ts: '2026-12-02T10:00:00.000Z', text: '片段：下个星期我要做一个项目，先把方案写出来' }]);
  assert.equal(future.candidates.length, 1);
  assert.equal(future.candidates[0].type, '计划');
  assert.equal(future.candidates[0].when, '下个星期');
});

test('归档产物：卡头带类型与时间，索引日期用事件日期', () => {
  const dir = tempDir();
  const chainFile = join(dir, 'chains.jsonl');
  const opts = resolveOptions({ memoryDir: dir, chainFile }, { DSH_HOME: dir });
  const loc = locOf(opts);
  writeFragments(chainFile, ['下个星期我要做一个项目，先把方案写出来']);
  intake(opts, { force: true });

  const cand = listPending(opts)[0];
  assert.ok(cand);
  const res = filePending(opts, loc, { id: cand.id, title: '论文项目准备' });
  const card = readFileSync(res.card, 'utf8');
  assert.match(card, /类型: 计划/);
  assert.match(card, /时间: 下个星期/);
  assert.match(card, /标签: /, '卡上要留标签，卡名起歪了还能按标签找');
  assert.match(card, /- 2026-12-02 /, '时间线用原话日期');

  const row = readRows(loc)[0];
  assert.equal(row.date, '2026-12-07', '索引日期应是计划日');
  assert.equal(row.kind, 'plan');
});

test('并卡匹配：卡名优先，只靠标签只能算弱命中', () => {
  const dir = tempDir();
  const eventDir = join(dir, 'events');
  logEvent(eventDir, { title: '记忆索引改造', category: '系统', line: '补覆盖', tags: ['索引'] });
  logEvent(eventDir, { title: '晚饭', category: '生活', line: '吃牛肉面', tags: ['吃饭'] });

  const same = matchCards(eventDir, { title: '记忆索引改造', tags: ['索引'] });
  assert.equal(same.length, 1);
  assert.equal(same[0].title, '记忆索引改造');
  assert.equal(same[0].score, 4, '卡名 1 + 标签 1×3');

  const weak = matchCards(eventDir, { title: '索引插件', tags: ['索引', '插件'] });
  assert.equal(weak[0].keyHits, 1, '只有一个标签重合');
  assert.equal(weak[0].titleHits, 0, '卡名不同');
  assert.equal(matchCards(eventDir, { title: '无关的事', tags: ['旅行'] }).length, 0);
});

test('并卡策略 ask：拿不准就挂起，给建议卡名，不硬并', () => {
  const dir = tempDir();
  const chainFile = join(dir, 'chains.jsonl');
  const opts = resolveOptions({ memoryDir: dir, chainFile, digestMode: 'rules' }, { DSH_HOME: dir });
  logEvent(opts.eventDir, { title: '记忆索引改造', category: '系统', line: '补覆盖', tags: ['索引'] });
  writeFragments(chainFile, [
    '索引插件的覆盖范围还得再补一轮，顺便把事件卡的标签也带上',
    '索引插件现在每五轮做一次事件分类，标签命不中就挂起等人确认',
  ]);

  const r = intake(opts, { force: true });
  assert.equal(r.filed, 0, 'ask 策略下弱命中不该自动成卡');
  assert.ok(r.created >= 1);
  const cand = listPending(opts)[0];
  assert.equal(cand.suggest, '记忆索引改造');
  assert.equal(cand.matchKind, 'weak');
  assert.equal(listEvents(opts.eventDir).length, 1, '不该多出一张卡');
  assert.equal(readRows(locOf(opts)).length, 0, '挂起期间不落索引');
});

test('并卡策略 conservative：同一件事并进旧卡，卡名复用', () => {
  const dir = tempDir();
  const chainFile = join(dir, 'chains.jsonl');
  const opts = resolveOptions({
    memoryDir: dir, chainFile, digestMode: 'rules', mergePolicy: 'conservative',
  }, { DSH_HOME: dir });
  const first = logEvent(opts.eventDir, { title: '记忆索引改造', category: '系统', line: '补覆盖', tags: ['索引'] });
  writeFragments(chainFile, [
    '索引插件的覆盖范围还得再补一轮，顺便把事件卡的标签也带上',
    '索引插件现在每五轮做一次事件分类，标签命不中就挂起等人确认',
  ]);

  const r = intake(opts, { force: true });
  assert.equal(r.filed, 1);
  assert.equal(listEvents(opts.eventDir).length, 1, '同一件事只该有一张卡');
  assert.equal(readRows(locOf(opts))[0].word, '记忆索引改造');
  const card = readFileSync(first.path, 'utf8');
  assert.match(card, /更新: /);
  assert.equal(card.split('\n').filter((l) => l.startsWith('- 2026-')).length, 2, '新进展要追加到时间线');
});

test('关掉的卡被追加：自动回到 open', () => {
  const dir = tempDir();
  const eventDir = join(dir, 'events');
  const a = logEvent(eventDir, { title: '修电脑', category: '系统', line: '风扇不转' });
  closeEvent(eventDir, '修电脑');
  logEvent(eventDir, { title: '修电脑', category: '系统', line: '又换了电源' });
  assert.equal(listEvents(eventDir)[0].state, 'open');
  assert.equal(readFileSync(a.path, 'utf8').split('\n').filter((l) => l.startsWith('- 2026-')).length, 2);
});

test('设置页：schema 可选，没有 schemastery 也不影响加载', async () => {
  const mod = await import('../lib/index.js');
  const cfg = await import('../lib/config.js');
  assert.equal(typeof cfg.settingsSchemaReady, 'boolean');
  if (cfg.settingsSchemaReady) {
    assert.ok(mod.Config && (typeof mod.Config === 'function' || typeof mod.Config === 'object'),
      '有 schemastery 时应导出 schema');
  } else {
    assert.equal(mod.Config, undefined, '没有 schemastery 时 Config 应为 undefined');
  }
  const opts = resolveOptions({ mergePolicy: 'conservative', digestMode: 'rules' }, { DSH_HOME: tempDir() });
  assert.equal(opts.mergePolicy, 'conservative');
  assert.equal(opts.digestMode, 'rules');
});

test('时间词不进标题和标签', () => {
  const r = condense([{ ts: '2026-12-02T09:00:00.000Z', text: '片段：下个星期我要做一个项目，先把方案写出来' }]);
  const c = r.candidates[0];
  assert.ok(c, '带锚的事要成候选');
  assert.notEqual(c.title, '下个星期', '标题不能被时间词占掉');
  assert.equal(c.topics.includes('做项目'), true, '短语优先当标签');
  assert.equal(c.topics.some((t) => /星期|礼拜|个星/.test(t)), false, `标签里还有时间碎片：${c.topics.join('/')}`);

  const dinner = condense([{ ts: '2026-11-20T10:00:00.000Z', text: '片段：上个月和朋友出去吃饭，聊了很久' }]).candidates[0];
  assert.equal(dinner.title, '出去吃饭');
  assert.equal(dinner.topics[0], '出去吃饭', '短语该排第一个标签');
});

test('自检：空目录没有 FAIL', () => {
  const dir = tempDir();
  const opts = resolveOptions({ memoryDir: dir, chainFile: false }, { DSH_HOME: dir });
  const r = runDoctor(opts);
  assert.equal(r.counts.fail, 0, JSON.stringify(r.checks.filter((c) => c.level === 'fail')));
  assert.ok(r.checks.length >= 10);
  rmSync(dir, { recursive: true, force: true });
});

/* ---------------- 会话源（不依赖别的插件） ---------------- */

test('会话源：直接读 DSH 落盘的 zstd 会话，不需要 chain', () => {
  const dir = tempDir();
  const base = Date.parse('2026-12-02T09:00:00.000Z');
  const file = writeSession(dir, 's1', [
    userMsg(base, '下周我要做一个插件项目，先把设置页和事件卡做完'),
    assistantMsg(base + 60_000, '好，先列一个清单'),
    userMsg(base + 120_000, '<system-reminder>\n工作区规则一堆字\n</system-reminder>'),
    userMsg(base + 180_000, '好的'),
    { type: 'tool/call', time: base + 200_000, data: { name: 'x' } },
  ]);

  const sessionsDir = join(dir, 'sessions');
  assert.equal(listSessionFiles(sessionsDir, { sinceDays: 7 }).length, 1);

  const all = decodeSessionBuffer(readFileSync(file));
  assert.equal(all.records.length, 5, '一帧一条，全都要解出来');
  assert.equal(all.next, readFileSync(file).length, '整份档案读完');

  const r = readSessionFragments({ sessionsDir, sinceDays: 7 });
  assert.equal(r.frags.length, 1, '注入的系统提示、应答、工具调用都不算片段');
  assert.equal(r.frags[0].role, 'user');
  assert.match(r.frags[0].text, /插件项目/);
  assert.match(r.frags[0].ts, /^2026-12-02T09:00:00/);

  const withAssistant = readSessionFragments({ sessionsDir, sinceDays: 7, includeAssistant: true });
  assert.equal(withAssistant.frags.length, 2, '打开开关才收助手的话');
});

test('会话源：假帧头不毁档，增量游标只读新帧', () => {
  const dir = tempDir();
  const base = Date.parse('2026-12-02T10:00:00.000Z');
  const file = writeSession(dir, 's2', [userMsg(base, '今天去修了电脑，换了电源，风扇终于不吵了')]);
  // 尾巴上挂一段"假帧头"：压缩数据里恰好撞上魔数时的样子
  appendFileSync(file, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x00]));

  const sessionsDir = join(dir, 'sessions');
  const first = readSessionFragments({ sessionsDir, sinceDays: 7 });
  assert.equal(first.frags.length, 1, '假帧头只该被跳过，不该让整份档案读不出来');
  assert.equal(first.cursors[file], readFileSync(file).length - 6, '游标停在最后一条真记录之后，假帧头下次再说');

  appendSession(file, [userMsg(base + 86_400_000, '明天上午去体检，空腹别忘了')]);
  const second = readSessionFragments({ sessionsDir, sinceDays: 7, cursors: first.cursors });
  assert.equal(second.frags.length, 1, '只解新增的帧');
  assert.match(second.frags[0].text, /体检/);
});

test('会话源：首次只记基线，不把过去的聊天翻成旧卡', () => {
  const dir = tempDir();
  const base = Date.parse('2026-12-02T11:00:00.000Z');
  writeSession(dir, 's3', [
    userMsg(base, '上个月和朋友出去吃饭，聊了很久'),
    userMsg(base + 300_000, '下个星期去南京考雅思，先报名'),
  ]);
  const opts = resolveOptions({
    memoryDir: dir, sessionsDir: join(dir, 'sessions'), chainFile: false, fragmentSource: 'session', language: 'zh',
  }, { DSH_HOME: dir });

  const first = intake(opts);
  assert.equal(first.baseline, true);
  assert.equal(first.created, 0, '第一次跑不产候选');
  assert.equal(listPending(opts).length, 0);
});

test('会话源：之后的新对话才进候选队列', () => {
  const dir = tempDir();
  const base = Date.parse('2026-12-02T12:00:00.000Z');
  const file = writeSession(dir, 's4', [userMsg(base, '先聊两句，今天天气还行')]);
  const opts = resolveOptions({
    memoryDir: dir, sessionsDir: join(dir, 'sessions'), chainFile: false,
    fragmentSource: 'session', digestMode: 'agent', digestEvery: 2, language: 'zh',
  }, { DSH_HOME: dir });

  intake(opts); // 记基线
  appendSession(file, [
    userMsg(base + 600_000, '下个星期去南京考雅思，先报名，再把口语刷一刷'),
    userMsg(base + 660_000, '上个月和同学出去吃饭，聊了很久，顺便定了寒假去武功山'),
  ]);

  const r = intake(opts, { force: true });
  assert.equal(r.used, 'session', '用的应该是内置会话档');
  assert.ok(r.fresh >= 2);
  assert.ok(r.created >= 1, `没有产出候选：${JSON.stringify(r)}`);

  const pend = listPending(opts, 20);
  assert.ok(pend.length >= 1);
  const exam = pend.find((p) => /雅思/.test(p.line));
  assert.ok(exam, `候选里没有雅思那条：${pend.map((p) => p.line).join(' | ')}`);
  assert.equal(exam.type, '计划');
  const state = JSON.parse(readFileSync(opts.stateFile, 'utf8'));
  assert.ok(state.lastTs, '处理完要推进 lastTs');
  assert.ok(Object.keys(state.cursors).length >= 1, '游标要落盘，下次只读新帧');
});

test('会话源：auto 在会话档读不到时退回 chain', () => {
  const dir = tempDir();
  const chainFile = join(dir, 'chains.jsonl');
  writeFragments(chainFile, ['索引插件先补覆盖']);
  const opts = resolveOptions({ memoryDir: dir, chainFile, language: 'zh' }, { DSH_HOME: dir });
  assert.equal(opts.fragmentSource, 'auto');
  assert.equal(opts.sessionsDir, join(dir, 'sessions'));
  const r = intake(opts, { force: true });
  assert.equal(r.used, 'chain', '会话目录不存在时退回 chain');
});

test('会话源：不够一次归档就不推进游标，片段不会静默丢掉', () => {
  const dir = tempDir();
  const base = Date.parse('2026-12-02T13:00:00.000Z');
  const file = writeSession(dir, 's5', [userMsg(base, '先随便说一句开场')]);
  const opts = resolveOptions({
    memoryDir: dir, sessionsDir: join(dir, 'sessions'), chainFile: false,
    fragmentSource: 'session', digestEvery: 5, language: 'zh',
  }, { DSH_HOME: dir });

  intake(opts); // 基线
  const baselineCursor = JSON.parse(readFileSync(opts.stateFile, 'utf8')).cursors[file];

  appendSession(file, [userMsg(base + 600_000, '明天去体检，记得空腹')]);
  const gated = intake(opts);
  assert.equal(gated.pendingGate, true, '只有 1 段，达不到 5 段');
  assert.equal(JSON.parse(readFileSync(opts.stateFile, 'utf8')).cursors[file], baselineCursor,
    '没归档就不能推进游标，否则这段下次读不到');

  const done = intake(opts, { force: true });
  assert.equal(done.fresh, 1, '强制归档时那段还在');
  assert.ok(done.created >= 1);
});

/* ---------------- 双语 ---------------- */

test('语言：配置 > 环境变量 > 系统区域', () => {
  assert.equal(resolveLangDetail('en', { LANG: 'zh_CN.UTF-8' }).lang, 'en');
  assert.equal(resolveLangDetail('en', { LANG: 'zh_CN.UTF-8' }).source, 'config');
  assert.equal(resolveLangDetail('zh', { LC_ALL: 'en_US.UTF-8' }).lang, 'zh');
  assert.equal(resolveLangDetail('auto', { LANG: 'zh_CN.UTF-8' }).lang, 'zh');
  assert.equal(resolveLangDetail('', { LC_ALL: 'en_US.UTF-8' }).lang, 'en');
  assert.equal(resolveLangDetail('auto', { LANG: 'zh_CN.UTF-8' }).source, 'env');
  assert.ok(['zh', 'en'].includes(detectSystemLang({})));

  const zh = resolveOptions(
    { memoryDir: tempDir(), language: 'zh' },
    { DSH_HOME: tempDir(), LANG: 'en_US.UTF-8' },
  );
  assert.equal(zh.lang, 'zh', '显式配置要压过环境变量');
  const auto = resolveOptions({ memoryDir: tempDir() }, { DSH_HOME: tempDir(), DSH_MEMORY_LANG: 'en' });
  assert.equal(auto.lang, 'en');
  assert.equal(auto.langSource, 'env');
});

test('双语：注入、索引表头、自检报告跟着语言走', () => {
  const dir = tempDir();
  const zhOpts = resolveOptions({ memoryDir: dir, language: 'zh', chainFile: false }, { DSH_HOME: dir });
  const enOpts = resolveOptions({ memoryDir: dir, language: 'en', chainFile: false }, { DSH_HOME: dir });
  const loc = locOf(zhOpts);

  addRow(loc, { word: '高铁票', summary: '12 月 20 日回苏州', source: 'mem:1', kind: 'plan', category: '生活' });
  const zhText = buildInjection(loc, zhOpts, { preface: '前言' });
  const enText = buildInjection(loc, enOpts, { preface: 'PRE' });
  assert.match(zhText, /## 记忆索引/);
  assert.match(zhText, /·计划/);
  assert.match(enText, /## Memory Atlas/);
  assert.match(enText, /· plan/);
  assert.notEqual(zhText, enText);

  renderMarkdown(loc, 'en');
  assert.match(readFileSync(zhOpts.indexFile, 'utf8'), /^# Memory Atlas/m);
  renderMarkdown(loc, 'zh');
  assert.match(readFileSync(zhOpts.indexFile, 'utf8'), /^# 记忆索引/m);

  const zhReport = formatReport(runDoctor(zhOpts));
  const enReport = formatReport(runDoctor(enOpts));
  assert.match(zhReport, /结果：/);
  assert.match(enReport, /^Result: /m);
  assert.match(enReport, /Language: en/);
  assert.notEqual(zhReport, enReport);
});

test('双语：插件页的 locale 清单齐全，少一项页面就空白', () => {
  const root = new URL('../', import.meta.url);
  const en = JSON.parse(readFileSync(new URL('locale/en.json', root), 'utf8'));
  const zh = JSON.parse(readFileSync(new URL('locale/zh.json', root), 'utf8'));
  assert.equal(typeof en.meta.title, 'string');
  assert.equal(typeof en.meta.description, 'string');
  assert.equal(typeof zh.meta.title, 'string');
  assert.equal(zh.meta.detail.endsWith('.md'), true);
  const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  assert.ok(pkg.exports['./locale/en.json'], 'exports 少一条，宿主就 resolve 不到');
  assert.ok(pkg.exports['./locale/zh.json']);
  assert.ok(pkg.files.includes('locale'));
  assert.equal(makeT('en')('tool.none'), '(none)');
  assert.equal(makeT('zh')('tool.none'), '（无）');
  assert.equal(makeT('xx')('tool.none'), '(none)', '未知语言回落到英文');
});
