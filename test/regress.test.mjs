/**
 * 回归测试：针对第三方实测报告里"会让地图失真或丢数据"的那几条。
 * 每条都对应一次真实故障，别因为"看着像细节"删掉。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { zstdCompressSync } from 'node:zlib';

import { resolveOptions } from '../lib/config.js';
import { addRow, readRows, renderMarkdown } from '../lib/store.js';
import { buildInjection } from '../lib/inject.js';
import { readPending, intake } from '../lib/digest.js';
import { logEvent } from '../lib/events.js';
import { parseWhen, condense } from '../lib/noise.js';
import { localDay, localMonth } from '../lib/time.js';
import { dict } from '../lib/i18n.js';
import { apply } from '../lib/index.js';

const tempDir = () => mkdtempSync(join(tmpdir(), 'dmm-reg-'));
const locOf = (opts) => ({ indexFile: opts.indexFile, storeFile: opts.storeFile });

const optsIn = (dir) => resolveOptions({
  memoryDir: dir,
  chainFile: false,
  digestMode: 'off',
  sessionsDir: join(dir, 'sessions'),
});

/* ---------------- P0-1：一行坏 JSON 不能拖垮整个队列 ---------------- */

test('P0-1 候选队列：坏行只丢自己，好行照常读出', () => {
  const dir = tempDir();
  try {
    const p = join(dir, 'pending.jsonl');
    writeFileSync(p, [
      JSON.stringify({ id: 'p_a', title: '好的第一条', status: 'pending' }),
      '{"id":"p_b","title":"写了一半',      // 断电留下的半行
      'not json at all',
      '',
      JSON.stringify({ id: 'p_c', title: '好的第二条', status: 'pending' }),
    ].join('\n'), 'utf8');
    const rows = readPending({ pendingFile: p });
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => r.id), ['p_a', 'p_c']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------- P0-2：日期用本地时区 ---------------- */

test('P0-2 日期：本地日/月，凌晨不会落到昨天、1 号不会落到上月', () => {
  const midnight = new Date(2026, 11, 1, 0, 30); // 本地 12-01 00:30
  assert.equal(localDay(midnight), '2026-12-01');
  assert.equal(localMonth(midnight), '2026-12');

  const dir = tempDir();
  try {
    const opts = optsIn(dir);
    const r = addRow(locOf(opts), { word: '高数', summary: '第三章' }, { date: '昨天' });
    assert.equal(r.added, true);
    const [row] = readRows(locOf(opts));
    assert.equal(row.date, localDay()); // 非法日期回落今天，不会变成 NaN
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------- P0-3：表格单元格转义 ---------------- */

test('P0-3 渲染：竖线和换行被转义，表格不会被拆散', () => {
  const dir = tempDir();
  try {
    const opts = optsIn(dir);
    addRow(locOf(opts), { word: 'a|b', summary: '第一行\n第二行', source: 'x|y' }, {});
    renderMarkdown(locOf(opts), 'zh');
    const md = readFileSync(opts.indexFile, 'utf8');
    const tableLines = md.split('\n').filter((l) => l.startsWith('| '));
    // 表头 1 行 + 数据 1 行；若没转义，正文里的换行会多出一行半截表格
    assert.equal(tableLines.length, 2, md);
    assert.ok(md.includes('a\\|b'));
    assert.ok(md.includes('第一行 第二行'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------- P0-4：index_add 之后就应有 index.md ---------------- */

test('P0-4 index_add：真身和地图同时落地，回执不说谎', async () => {
  const dir = tempDir();
  try {
    const tools = {};
    const ctx = {
      tools: { register: (tool) => { tools[tool.name] = tool; return () => {}; } },
      systemPrompt: { section: () => () => {} },
      on: () => () => {},
      logger: { info: () => {} },
    };
    apply(ctx, { memoryDir: dir, chainFile: false, digestMode: 'off', language: 'zh' });

    assert.equal(typeof tools.index_add.execute, 'function');
    const ctxOpts = resolveOptions({ memoryDir: dir });
    const before = existsSync(ctxOpts.indexFile);
    assert.equal(before, false);

    const v = await tools.index_add.execute({ word: '高数', summary: '第三章错题', source: 'file:笔记.md' });
    assert.equal(v.added, true);
    assert.equal(v.merged, false);
    assert.equal(existsSync(ctxOpts.indexFile), true, 'index_add 之后 index.md 必须存在');
    assert.ok(readFileSync(ctxOpts.indexFile, 'utf8').includes('第三章错题'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------- P1-2：注入预算硬约束 ---------------- */

test('P1-2 注入：标题/说明/hint/开场白都算进预算，绝不超字符上限', () => {
  const dir = tempDir();
  try {
    const opts = optsIn(dir);
    for (let i = 0; i < 30; i += 1) {
      addRow(locOf(opts), {
        word: `词${i}`,
        summary: '一条不算短的一句话，用来把预算撑满，看看会不会超',
        source: `file:C:\\Users\\Lenovo\\.dsh\\memory\\events\\2026-12\\很长的卡片名字${i}.md`,
      }, {});
    }
    for (const cap of [120, 200, 500, 2600]) {
      const text = buildInjection(locOf(opts), { ...opts, injectMaxChars: cap }, {
        preface: '开场提示：先看地图。',
        hint: '还有 3 组待归档，调 event_digest 看看。',
      });
      assert.ok(text.length <= cap, `cap=${cap} 实际=${text.length}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-2 注入：地图为空也要带出"待归档"提示', () => {
  const dir = tempDir();
  try {
    const opts = optsIn(dir);
    const text = buildInjection(locOf(opts), opts, { hint: '还有 2 组待归档。' });
    assert.equal(text, '还有 2 组待归档。\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------- P1-4：回扫旧对话 ---------------- */

const frame = (rec) => zstdCompressSync(Buffer.from(`${JSON.stringify(rec)}\n`));
const userMsg = (ms, text) => ({ type: 'user/message', time: ms, data: { content: [{ type: 'text', text }] } });
const writeSession = (sessionsDir, records) => {
  const file = join(sessionsDir, 'ws', 's1', 'session.v4.jsonl.zstd');
  mkdirSync(join(sessionsDir, 'ws', 's1'), { recursive: true });
  writeFileSync(file, Buffer.concat(records.map(frame)));
  return file;
};

test('P1-4 回扫：首跑只记基线，rescan 能把窗口里的旧对话捞回来', () => {
  const dir = tempDir();
  try {
    const sessionsDir = join(dir, 'sessions');
    const now = Date.now();
    const lines = [
      '下周一要交高数第三章作业，十道计算题加两道证明题，得今晚开始写',
      '高数第三章那十道计算题我写完了，两道证明题还没思路，明天问老师',
      '下周一高数作业要交，第三章十道题加两道证明，今晚先把计算题干掉',
      '第三章作业的计算题写完了，证明题卡住，下周一之前得找人问一下',
      '高数第三章作业明天交，计算题都写完了，证明题还差两道，急',
      '下周一交高数作业，第三章计算题写完了，证明题问完老师再补上',
    ];
    writeSession(sessionsDir, lines.map((text, i) => userMsg(now - (6 - i) * 60_000, text)));

    const opts = resolveOptions({
      memoryDir: dir,
      chainFile: false,
      sessionsDir,
      digestMode: 'rules',
      digestEvery: 5,
      sessionScanDays: 7,
      includeAssistant: false,
    });

    const first = intake(opts, { source: 'session' });
    assert.equal(first.baseline, true);
    assert.equal(first.fresh, 0);

    const back = intake(opts, { source: 'session', rescan: true });
    assert.ok(back.fresh >= 6, `rescan 应读到整窗片段，实际 ${back.fresh}`);
    assert.ok(back.candidates >= 1, 'rescan 后应产出候选');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------- P1-5：「周末」锚点 ---------------- */

test('P1-5 时间锚：这个周末落在本周六，周日说"这个周末"指下周六', () => {
  const wed = new Date(2026, 11, 2, 15, 0); // 周三
  assert.equal(parseWhen('这个周末去徒步', wed.getTime()).date, '2026-12-05');
  assert.equal(parseWhen('周末去徒步', wed.getTime()).date, '2026-12-05');
  assert.equal(parseWhen('下周末去徒步', wed.getTime()).date, '2026-12-12');

  const sun = new Date(2026, 11, 6, 15, 0); // 周日
  assert.equal(parseWhen('这个周末去徒步', sun.getTime()).date, '2026-12-12');
  assert.equal(parseWhen('上周末去徒步', sun.getTime()).date, '2026-12-05');
});

/* ---------------- P2-3：能删行，不是只能等它过期 ---------------- */

test('P2-3 index_remove：按词精确删行，地图跟着重渲染', async () => {
  const dir = tempDir();
  try {
    const tools = {};
    const ctx = {
      tools: { register: (tool) => { tools[tool.name] = tool; return () => {}; } },
      systemPrompt: { section: () => () => {} },
      on: () => () => {},
      logger: { info: () => {} },
    };
    apply(ctx, { memoryDir: dir, chainFile: false, digestMode: 'off', language: 'zh' });
    const opts = resolveOptions({ memoryDir: dir });

    await tools.index_add.execute({ word: '旧事', summary: '不再需要的指针', source: 'mem:abc' });
    const v = await tools.index_remove.execute({ word: '旧事' });
    assert.equal(v.removed, 1);
    assert.equal(v.total, 0);
    assert.ok(!readFileSync(opts.indexFile, 'utf8').includes('不再需要的指针'));
    await assert.rejects(() => tools.index_remove.execute({}), /至少|source|word/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------- P2-1：标题不再用二元组 ---------------- */

test('P2-1 标题：词池为空时从句子里取 4–10 字，不再产出「午三」「完牙」', () => {
  const r = condense([
    { ts: '2026-12-02T06:00:00.000Z', text: '片段：下午三点去校医院拿完牙，医生说要拔智齿' },
    { ts: '2026-12-02T06:05:00.000Z', text: '片段：校医院拔智齿要先预约，下周还得再跑一趟' },
  ]);
  const c = r.candidates[0];
  assert.ok(c, '两句话该成候选');
  assert.ok(c.title.length >= 4, `标题太短：${c.title}`);
  assert.ok(!['午三', '完牙', '校医', '牙回'].includes(c.title), `标题还是二元组：${c.title}`);
  assert.ok(/校医|智齿|牙/.test(c.title), `标题跑题：${c.title}`);
  assert.equal(c.topics.some((t) => ['午三', '完牙', '牙回'].includes(t)), false, `标签还有碎片：${c.topics.join('/')}`);
});

/* ---------------- P2-4：并发写不丢行 ---------------- */

test('P2-4 并发写：四个进程同时加行，一行都不丢，也不留锁与 tmp', async () => {
  const dir = tempDir();
  try {
    const repoRoot = fileURLToPath(new URL('..', import.meta.url));
    const storeUrl = pathToFileURL(join(repoRoot, 'lib', 'store.js')).href;
    const worker = join(dir, 'worker.mjs');
    writeFileSync(worker, `
const { addRow } = await import(process.argv[2]);
const { indexFile, prefix, count } = JSON.parse(process.argv[3]);
for (let i = 0; i < count; i += 1) {
  addRow({ indexFile }, { word: prefix + i, summary: '并发测试 ' + i, source: 'file:/tmp/' + prefix + i });
}
`, 'utf8');

    const indexFile = join(dir, 'index.md');
    const run = (prefix) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [worker, storeUrl, JSON.stringify({ indexFile, prefix, count: 25 })], { stdio: 'ignore' });
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`worker ${prefix} exited ${code}`))));
      child.on('error', reject);
    });
    await Promise.all(['a', 'b', 'c', 'd'].map(run));

    const rows = readRows({ indexFile });
    assert.equal(rows.length, 100, '并发写丢了行');
    assert.equal(existsSync(`${indexFile}.lock`), false, '锁没释放');
    assert.equal(existsSync(`${indexFile}.tmp`), false, '临时文件没清掉');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------- 文案：两套语言必须一一对齐 ---------------- */

test('i18n：zh/en 键位一一对应，英文表里不夹中文', () => {
  const zh = dict('zh');
  const en = dict('en');
  const zhKeys = Object.keys(zh).sort();
  const enKeys = Object.keys(en).sort();
  assert.deepEqual(zhKeys, enKeys, '中英键位不一致，界面会露出英文或键名');
  const cjk = enKeys.filter((k) => /[\u4e00-\u9fff]/.test(en[k]));
  assert.deepEqual(cjk, [], '英文表里有中文值');

  // merged 的前提是"句子或出处变了"；文案不能再写 dup 的条件（同词同句同出处）。
  assert.ok(!en['tool.add.merged'].includes('same word, line and source'));
  assert.ok(zh['tool.add.merged'].includes('同词'));
  assert.ok(!zh['tool.add.merged'].includes('同词同句同出处'));
  // index_import 只吃 source="chain"，别把它当 event_digest 推荐 session/auto。
  assert.ok(!en['tool.import.chainMissing'].includes('source="session"'));
  assert.ok(zh['tool.import.chainMissing']);
});

/* ---------------- P2-7：长标题不撞名 ---------------- */

test('P2-7 事件卡：前 40 字相同的长标题不会合成一张', () => {
  const dir = tempDir();
  try {
    const head = '关于下个月要去南京参加一个非常重要的学术会议的准备工作清单';
    const a = logEvent(dir, { title: `${head}甲`, category: '学习', line: 'A', type: '计划' });
    const b = logEvent(dir, { title: `${head}乙`, category: '学习', line: 'B', type: '计划' });
    assert.notEqual(a.path, b.path);
    assert.equal(a.created, true);
    assert.equal(b.created, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
