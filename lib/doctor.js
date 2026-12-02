/**
 * dsh-memory-map · 自检
 *
 * 发布版最怕的不是功能少，是"装上了但没生效"：
 * 路径写错、目录没权限、chain 源不存在、索引是空的 —— 这些都不会报错，
 * 只会安安静静地什么都不做。所以自检必须能一眼看出"哪一环是断的"。
 *
 * 每项返回 ok / warn / fail 三档，`fail` 才算真的不能用；`warn` 是能用但有隐患。
 */
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspectRows, readRows } from './store.js';
import { countEvents } from './events.js';
import { measureInjection } from './inject.js';
import { readChainRecords } from './adapters/chain.js';
import { settingsSchemaReady } from './config.js';

const check = (id, title, fn) => {
  try {
    const r = fn();
    return { id, title, ...r };
  } catch (err) {
    return { id, title, level: 'fail', detail: (err && err.message) || String(err), hint: '这一项抛异常，通常是路径不可用。' };
  }
};

const ok = (detail) => ({ level: 'ok', detail });
const warn = (detail, hint = '') => ({ level: 'warn', detail, hint });
const fail = (detail, hint = '') => ({ level: 'fail', detail, hint });

export function runDoctor(opts) {
  const loc = { indexFile: opts.indexFile, storeFile: opts.storeFile };
  const checks = [];

  checks.push(check('node', 'Node 版本', () => {
    const major = Number(process.versions.node.split('.')[0]);
    return major >= 20 ? ok(`v${process.versions.node}`) : fail(`v${process.versions.node}`, '需要 Node 20 或更高。');
  }));

  checks.push(check('memoryDir', '记忆目录可写', () => {
    mkdirSync(opts.memoryDir, { recursive: true });
    const probe = join(opts.memoryDir, '.doctor-probe');
    writeFileSync(probe, 'ok', 'utf8');
    rmSync(probe, { force: true });
    return ok(opts.memoryDir);
  }));

  checks.push(check('index', '索引真身', () => {
    const s = inspectRows(loc);
    if (!s.exists) return warn('还没有索引文件（第一次写入时自动创建）', '跑一次 `index_add` 或 `index_import` 就会生成。');
    if (s.rows === 0) return warn('索引存在但是空的', '地图是空的，说明还没有任何写入发生过。');
    return ok(`${s.rows} 行 / ${(s.bytes / 1024).toFixed(1)} KB`);
  }));

  checks.push(check('badLines', 'JSONL 完整性', () => {
    const s = inspectRows(loc);
    if (s.bad === 0) return ok('没有坏行');
    return warn(`${s.bad} 行解析失败`, '坏行会被读取时跳过，不会崩，但说明有半截写入。');
  }));

  checks.push(check('duplicates', '同词重复', () => {
    const rows = readRows(loc);
    const seen = new Map();
    let dup = 0;
    for (const r of rows) {
      seen.set(r.word, (seen.get(r.word) ?? 0) + 1);
      if (seen.get(r.word) > 1) dup += 1;
    }
    return dup === 0 ? ok('一词一格') : warn(`${dup} 个词占了两格以上`, '地图一格一物才有用；可以用 index_sync 重渲染，或人工合并。');
  }));

  checks.push(check('stale', '失效指针', () => {
    const s = inspectRows(loc);
    if (s.stale === 0) return ok('没有失效指针');
    return warn(`${s.stale} 行指向的文件已不存在`, '跑 index_sync 会重新标；连续失效七天可以删行。');
  }));

  checks.push(check('events', '事件卡', () => {
    if (!existsSync(opts.eventDir)) return warn('还没有事件目录（第一次写卡时自动创建）', '');
    const n = countEvents(opts.eventDir);
    return n === 0 ? warn('目录在，但一张卡也没有') : ok(`${n} 张卡`);
  }));

  checks.push(check('chain', 'chain 源（可选）', () => {
    if (!opts.chainFile) return ok('已关闭，只做本地索引');
    if (!existsSync(opts.chainFile)) return warn('没找到 chain 库，片段归档不会跑', `期望位置：${opts.chainFile}；不用 chain 的话把 chainFile 设成 false。`);
    const recs = readChainRecords(opts.chainFile, { limit: 1000 });
    return ok(`${recs.length} 条可用记录`);
  }));

  checks.push(check('digest', '片段归档', () => {
    const policy = opts.mergePolicy === 'conservative' ? '保守并卡' : '拿不准先问';
    if (opts.digestMode === 'off' || opts.digestEvery === 0) return ok(`已关闭（${opts.digestMode}/${opts.digestEvery}）`);
    if (!opts.chainFile) return ok(`没有片段源，只能手动 event_log（${policy}）`);
    if (!existsSync(opts.stateFile)) return warn('还没跑过（第一次攒够片段才写状态）', `策略是${policy}。`);
    const st = statSync(opts.stateFile);
    const days = (Date.now() - st.mtimeMs) / 86_400_000;
    return days > 14
      ? warn(`状态文件 ${days.toFixed(1)} 天没更新`, `可能是 chain 源断了，或片段一直不够 ${opts.digestEvery} 段。策略是${policy}。`)
      : ok(`最近 ${days.toFixed(1)} 天内有更新（${policy}）`);
  }));

  checks.push(check('settings', '设置页', () => {
    if (settingsSchemaReady) return ok(`schema 可用（当前 ${opts.digestMode}/${opts.mergePolicy}）`);
    return warn('没装 @deepseek-ai/schemastery，设置页不会出现',
      `插件照常工作，全部用默认值；想让用户点按钮就在 profile 里装一次 schemastery。`);
  }));

  checks.push(check('inject', '注入体积', () => {
    const m = measureInjection(loc, opts);
    if (m.totalRows === 0) return warn('索引为空，注入为空');
    return ok(`${m.rows} 行 / ${m.chars} 字符（上限 ${opts.injectMaxChars}）`);
  }));

  const counts = { ok: 0, warn: 0, fail: 0 };
  for (const c of checks) counts[c.level] += 1;
  return { ok: counts.fail === 0, counts, checks, paths: opts };
}

/** 人读文本，CLI 与 tool 共用。 */
export function formatReport(result) {
  const lines = ['dsh-memory-map 自检', ''];
  for (const c of result.checks) {
    const mark = c.level === 'ok' ? 'OK  ' : (c.level === 'warn' ? 'WARN' : 'FAIL');
    lines.push(`${mark}  ${c.title}：${c.detail}`);
    if (c.hint) lines.push(`      ↳ ${c.hint}`);
  }
  lines.push('');
  lines.push(`结果：${result.counts.ok} 正常 / ${result.counts.warn} 警告 / ${result.counts.fail} 失败`);
  lines.push(`目录：${result.paths.memoryDir}`);
  return lines.join('\n');
}
