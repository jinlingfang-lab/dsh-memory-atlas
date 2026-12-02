import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveOptions } from '../lib/config.js';
import { addRow, inspectRows, markStale, readRows, renderMarkdown, searchRows } from '../lib/store.js';
import { buildInjection, measureInjection } from '../lib/inject.js';
import { closeEvent, listEvents, logEvent } from '../lib/events.js';
import { runEventLoop } from '../lib/loop.js';
import { importChainRows, readChainRecords } from '../lib/adapters/chain.js';
import { runDoctor } from '../lib/doctor.js';

const tempDir = () => mkdtempSync(join(tmpdir(), 'dmk-'));
const locOf = (opts) => ({ indexFile: opts.indexFile, storeFile: opts.storeFile });

test('配置：默认落在 DSH_HOME/memory，显式配置优先', () => {
  const home = tempDir();
  const a = resolveOptions({}, { DSH_HOME: home });
  assert.equal(a.memoryDir, join(home, 'memory'));
  assert.equal(a.indexFile, join(home, 'memory', 'index.md'));
  assert.equal(a.storeFile, join(home, 'memory', 'index.jsonl'));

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

  const n = renderMarkdown(loc);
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

test('自动成卡：攒够片段写卡并落一行指针', () => {
  const dir = tempDir();
  const chainFile = join(dir, 'chains.jsonl');
  const opts = resolveOptions({ memoryDir: dir, loopEvery: 5, chainFile }, { DSH_HOME: dir });
  const loc = locOf(opts);

  const rows = [];
  for (let i = 0; i < 5; i += 1) {
    rows.push(JSON.stringify({
      id: `c_${i}`,
      ts: `2026-12-02T1${i}:00:00.000Z`,
      judgement: `片段：第 ${i} 段，今天在改索引插件`,
      tags: ['海马体'],
    }));
  }
  writeFileSync(chainFile, `${rows.join('\n')}\n`, 'utf8');

  const r = runEventLoop({ loc, opts });
  assert.equal(r.cards, 1);
  assert.equal(r.fragments, 5);
  assert.equal(readRows(loc).length, 1);
  const card = listEvents(opts.eventDir)[0];
  assert.ok(card);
  assert.equal(card.lines, 5);
});

test('自检：空目录没有 FAIL', () => {
  const dir = tempDir();
  const opts = resolveOptions({ memoryDir: dir, chainFile: false }, { DSH_HOME: dir });
  const r = runDoctor(opts);
  assert.equal(r.counts.fail, 0, JSON.stringify(r.checks.filter((c) => c.level === 'fail')));
  assert.ok(r.checks.length >= 10);
  rmSync(dir, { recursive: true, force: true });
});
