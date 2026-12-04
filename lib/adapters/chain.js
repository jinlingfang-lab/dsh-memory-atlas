/**
 * dsh-memory-atlas · chain 适配器
 *
 * 只读对方写出来的 JSONL，**不 import 对方的代码、不改对方的库**。
 * 这样对方升级、改名、换存储都不影响这边；格式对不上最多是少几条，
 * 不会把插件搞崩。
 *
 * 约定（按 dsh-chain 公开的记录格式）：
 *   { id, ts, judgement, conclusion, evidence, hesitation, weight, tags }
 *   tags[0] 是它自己的分档名（核心 / 事实 / 海马体…），不是事件类别，所以只放进 kind。
 */
import { existsSync, readFileSync } from 'node:fs';
import { addRow, cleanWord, plainText } from '../store.js';

const NOISE = /^\s*(MNEMON RUNTIME|RUNTIME MEMORY SNAPSHOT|\{|\[|<\w+)/;

/** 只读扫描：返回可用于建索引的记录，按时间倒序。 */
export function readChainRecords(chainFile, { sinceDays = 0, limit = 500 } = {}) {
  if (!chainFile || !existsSync(chainFile)) return [];
  const since = sinceDays > 0 ? Date.now() - sinceDays * 86_400_000 : 0;
  const out = [];
  for (const line of readFileSync(chainFile, 'utf8').split('\n')) {
    const s = line.trim();
    if (s === '') continue;
    let o;
    try { o = JSON.parse(s); } catch { continue; }
    if (typeof o?.id !== 'string' || typeof o?.judgement !== 'string') continue;
    // 「片段：」是未加工的原文缓冲，只该进事件卡，不该占地图格子
    if (o.judgement.startsWith('片段：')) continue;
    const j = plainText(o.judgement);
    if (j === '' || NOISE.test(j)) continue;
    const ts = String(o.ts ?? '');
    const at = Date.parse(ts);
    if (since > 0 && Number.isFinite(at) && at < since) continue;
    out.push({
      id: o.id,
      ts,
      judgement: j,
      conclusion: plainText(o.conclusion ?? ''),
      tag: Array.isArray(o.tags) && typeof o.tags[0] === 'string' ? o.tags[0] : '',
    });
  }
  out.sort((a, b) => b.ts.localeCompare(a.ts));
  return out.slice(0, Math.max(1, limit));
}

/**
 * 把 chain 记录灌进索引：一行一条指针，出处写 `chain:<id>`。
 * 同词已在索引里就合并（store 的规则），所以可以反复跑。
 */
export function importChainRows(loc, chainFile, { sinceDays = 0, limit = 500, dryRun = false } = {}) {
  const records = readChainRecords(chainFile, { sinceDays, limit });
  let added = 0;
  let merged = 0;
  let skipped = 0;
  for (const r of records) {
    const word = cleanWord(r.judgement, 16);
    if (word === '') { skipped += 1; continue; }
    if (dryRun) { added += 1; continue; }
    const summary = cleanWord(r.conclusion || r.judgement, 80);
    const res = addRow(loc, {
      word,
      summary,
      source: `chain:${r.id}`,
      kind: r.tag || 'chain',
      date: /^\d{4}-\d{2}-\d{2}/.test(r.ts) ? r.ts.slice(0, 10) : undefined,
    });
    if (res.added) added += 1;
    else if (res.merged) merged += 1;
    else skipped += 1;
  }
  return { scanned: records.length, added, merged, skipped, dryRun };
}
