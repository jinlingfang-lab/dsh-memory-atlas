/**
 * dsh-memory-atlas · 自检
 *
 * 发布版最怕的不是功能少，是"装上了但没生效"：
 * 路径写错、目录没权限、chain 源不存在、索引是空的 —— 这些都不会报错，
 * 只会安安静静地什么都不做。所以自检必须能一眼看出"哪一环是断的"。
 *
 * 每项返回 ok / warn / fail 三档，`fail` 才算真的不能用；`warn` 是能用但有隐患。
 * 所有文案走 i18n，跟随 opts.lang。
 */
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspectRows, readRows } from './store.js';
import { countEvents } from './events.js';
import { measureInjection } from './inject.js';
import { readChainRecords } from './adapters/chain.js';
import { sessionStats } from './adapters/session.js';
import { settingsSchemaReady } from './config.js';
import { makeT } from './i18n.js';

export function runDoctor(opts) {
  const t = makeT(opts.lang ?? 'zh');
  const loc = { indexFile: opts.indexFile, storeFile: opts.storeFile };
  const checks = [];

  const check = (id, titleKey, fn) => {
    try {
      return { id, title: t(titleKey), ...fn(t) };
    } catch (err) {
      return { id, title: t(titleKey), level: 'fail', detail: (err && err.message) || String(err), hint: t('doc.threw') };
    }
  };
  const ok = (detail) => ({ level: 'ok', detail });
  const warn = (detail, hint = '') => ({ level: 'warn', detail, hint });
  const fail = (detail, hint = '') => ({ level: 'fail', detail, hint });

  checks.push(check('node', 'doc.node.title', () => {
    // 会话档用 node:zlib 的 zstd，需要 22.15 起；只判 major>=20 会放过 20/21 的机器。
    const [major, minor] = process.versions.node.split('.').map(Number);
    const enough = major > 22 || (major === 22 && minor >= 15);
    return enough
      ? ok(t('doc.node.ok', { v: process.versions.node }))
      : fail(`v${process.versions.node}`, t('doc.node.fail'));
  }));

  checks.push(check('memoryDir', 'doc.memoryDir.title', () => {
    mkdirSync(opts.memoryDir, { recursive: true });
    const probe = join(opts.memoryDir, '.doctor-probe');
    writeFileSync(probe, 'ok', 'utf8');
    rmSync(probe, { force: true });
    return ok(opts.memoryDir);
  }));

  checks.push(check('index', 'doc.index.title', () => {
    const s = inspectRows(loc);
    if (!s.exists) return warn(t('doc.index.none'), t('doc.index.noneHint'));
    if (s.rows === 0) return warn(t('doc.index.empty'), t('doc.index.emptyHint'));
    return ok(t('doc.index.ok', { rows: s.rows, kb: (s.bytes / 1024).toFixed(1) }));
  }));

  checks.push(check('badLines', 'doc.bad.title', () => {
    const s = inspectRows(loc);
    if (s.bad === 0) return ok(t('doc.bad.ok'));
    return warn(t('doc.bad.warn', { n: s.bad }), t('doc.bad.hint'));
  }));

  checks.push(check('duplicates', 'doc.dup.title', () => {
    const rows = readRows(loc);
    const seen = new Map();
    let dup = 0;
    for (const r of rows) {
      seen.set(r.word, (seen.get(r.word) ?? 0) + 1);
      if (seen.get(r.word) > 1) dup += 1;
    }
    return dup === 0 ? ok(t('doc.dup.ok')) : warn(t('doc.dup.warn', { n: dup }), t('doc.dup.hint'));
  }));

  checks.push(check('stale', 'doc.stale.title', () => {
    const s = inspectRows(loc);
    if (s.stale === 0) return ok(t('doc.stale.ok'));
    return warn(t('doc.stale.warn', { n: s.stale }), t('doc.stale.hint'));
  }));

  checks.push(check('events', 'doc.events.title', () => {
    if (!existsSync(opts.eventDir)) return warn(t('doc.events.none'), '');
    const n = countEvents(opts.eventDir);
    return n === 0 ? warn(t('doc.events.empty')) : ok(t('doc.events.ok', { n }));
  }));

  checks.push(check('chain', 'doc.chain.title', () => {
    if (!opts.chainFile) return ok(t('doc.chain.off'));
    if (!existsSync(opts.chainFile)) {
      // 默认 chainFile 是"如果装了 chain 就在这里"。没装 chain 的新用户不该看到警告，
      // 只有真的把 chain 当主源（fragmentSource: "chain"）时才算一环是断的。
      return opts.fragmentSource === 'chain'
        ? warn(t('doc.chain.missing'), t('doc.chain.missingHint', { path: opts.chainFile }))
        : ok(t('doc.chain.optional'));
    }
    const recs = readChainRecords(opts.chainFile, { limit: 1000 });
    return ok(t('doc.chain.ok', { n: recs.length }));
  }));

  checks.push(check('session', 'doc.session.title', () => {
    if (opts.fragmentSource === 'chain' || opts.fragmentSource === 'off') return ok(t('doc.session.off'));
    const s = sessionStats({ sessionsDir: opts.sessionsDir, sinceDays: opts.sessionScanDays });
    if (!s.exists) return warn(t('doc.session.missing'), t('doc.session.missingHint', { path: opts.sessionsDir }));
    if (s.total === 0) return warn(t('doc.session.none'), '');
    if (s.files === 0) return warn(t('doc.session.stale', { days: opts.sessionScanDays }), '');
    const at = String(s.newestAt).replace('T', ' ').slice(0, 19);
    return ok(t('doc.session.ok', { n: s.files, days: opts.sessionScanDays, at }));
  }));

  checks.push(check('digest', 'doc.digest.title', () => {
    const policy = t(opts.mergePolicy === 'conservative' ? 'doc.policy.conservative' : 'doc.policy.ask');
    if (opts.digestMode === 'off' || opts.digestEvery === 0) {
      return ok(t('doc.digest.off', { mode: opts.digestMode, every: opts.digestEvery }));
    }
    const sessionLive = opts.fragmentSource !== 'chain' && opts.fragmentSource !== 'off'
      && sessionStats({ sessionsDir: opts.sessionsDir, sinceDays: opts.sessionScanDays }).files > 0;
    const chainLive = opts.fragmentSource !== 'session' && opts.fragmentSource !== 'off'
      && !!opts.chainFile && existsSync(opts.chainFile);
    if (!sessionLive && !chainLive) return ok(t('doc.digest.noSource', { policy }));
    if (!existsSync(opts.stateFile)) return warn(t('doc.digest.never'), t('doc.digest.neverHint', { policy }));
    const st = statSync(opts.stateFile);
    const days = (Date.now() - st.mtimeMs) / 86_400_000;
    return days > 14
      ? warn(t('doc.digest.stale', { days: days.toFixed(1) }),
        t('doc.digest.staleHint', { every: opts.digestEvery, policy }))
      : ok(t('doc.digest.ok', { days: days.toFixed(1), policy }));
  }));

  checks.push(check('settings', 'doc.settings.title', () => {
    if (settingsSchemaReady) return ok(t('doc.settings.ok', { mode: opts.digestMode, policy: opts.mergePolicy }));
    return warn(t('doc.settings.warn'), t('doc.settings.hint'));
  }));

  checks.push(check('inject', 'doc.inject.title', () => {
    const m = measureInjection(loc, opts);
    if (m.totalRows === 0) return warn(t('doc.inject.empty'));
    // 超预算要报警：装配层已经按整段算过，走到这里还超，就是配置或语言文案的问题。
    if (m.chars > opts.injectMaxChars) {
      return warn(t('doc.inject.over', { chars: m.chars, cap: opts.injectMaxChars }));
    }
    return ok(t('doc.inject.ok', { rows: m.rows, chars: m.chars, cap: opts.injectMaxChars }));
  }));

  const counts = { ok: 0, warn: 0, fail: 0 };
  for (const c of checks) counts[c.level] += 1;
  return { ok: counts.fail === 0, counts, checks, paths: opts };
}

/** 人读文本，CLI 与 tool 共用。 */
export function formatReport(result) {
  const opts = result.paths ?? {};
  const t = makeT(opts.lang ?? 'zh');
  const lines = [t('doc.head'), ''];
  for (const c of result.checks) {
    const mark = c.level === 'ok' ? 'OK  ' : (c.level === 'warn' ? 'WARN' : 'FAIL');
    lines.push(`${mark}  ${c.title}${t('doc.titleSep')}${c.detail}`);
    if (c.hint) lines.push(`      ↳ ${c.hint}`);
  }
  lines.push('');
  lines.push(t('doc.result', { ok: result.counts.ok, warn: result.counts.warn, fail: result.counts.fail }));
  lines.push(t('doc.dir', { path: opts.memoryDir ?? '' }));
  if (opts.lang) {
    const source = t(`doc.lang.${opts.langSource ?? 'auto'}`);
    lines.push(t('doc.lang', { lang: opts.lang, source }));
  }
  return lines.join('\n');
}
