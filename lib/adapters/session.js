/**
 * dsh-memory-atlas · 会话存档适配器
 *
 * 这是「不装别的插件也能自动提炼」的那条输入。
 * 直接读 DSH 自己落的会话档，**不订阅别人的工具、不 import 别人的包**：
 *
 *   $DSH_HOME/sessions/<工作区>/<会话 id>/session.v4.jsonl.zstd
 *
 * 文件格式（实测）：
 *   - 追加写；每条记录一个独立的 zstd 帧，一个帧里一行 JSON；
 *   - 记录 `type: 'user/message' | 'assistant/message'`，`time` 是毫秒；
 *   - 正文在 `data.content`，文本片段形如 `{ type: 'text', text }`。
 *
 * 三个必须处理的坑：
 *   1. 帧头魔数可能恰好出现在压缩数据里 → 切错帧。这里用"切短了再往后试"的
 *      贪婪回退，假帧头最多丢一帧，不会毁掉整个文件；
 *   2. 用户消息里混着宿主注入的 `<system-reminder>`、运行时快照、别人的
 *      委派提示 → 一律当噪声丢掉，它们不是"经历"；
 *   3. 粘贴的代码、日志、长文一次几百行 → 截到一句/一段，别让一段长文
 *      把整次归档的字符预算吃掉。
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

const FRAME_MAGIC = [0x28, 0xb5, 0x2f, 0xfd];
const SESSION_FILE_RE = /^session[^\\/]*\.jsonl(?:\.zstd)?$/i;
const MESSAGE_TYPES = new Set(['user/message', 'assistant/message']);

/** 宿主/别的插件塞进对话里的东西，不是用户说过的话。 */
const INJECTED_RE = new RegExp([
  '^<system-reminder',
  '^<agent-',
  '^<mcp-',
  '^Current runtime context',
  '^Instructions from:',
  '^Time sampled while preparing',
  '^\\[MNEMON',
  '^MNEMON RUNTIME',
  '^\\[SCHEDULE REMINDER',
  '^\\[dsh-mnem',
  '^\\[tool/result',
  '^\\[checkpoint',
  '^\\[user/message',
  '^\\[assistant/message',
  '^Base directory for this skill',
  '^The following skills are available',
  '^This session is being continued',
].join('|'), 'i');

/** zstd 支持是本适配器的前提；没有就安静地不生产片段。 */
export const zstdReady = typeof zstdDecompressSync === 'function';

/* ---------------- 帧解析 ---------------- */

/** 找出所有候选帧起点（可能是假帧头，后面解码会筛掉）。 */
function frameOffsets(buf, from = 0) {
  const out = [];
  for (let i = Math.max(0, from); i + 3 < buf.length; i += 1) {
    if (buf[i] === FRAME_MAGIC[0] && buf[i + 1] === FRAME_MAGIC[1]
      && buf[i + 2] === FRAME_MAGIC[2] && buf[i + 3] === FRAME_MAGIC[3]) out.push(i);
  }
  return out;
}

/**
 * 按 zstd 帧头 + 块头算出这一帧真正的结束位置。
 *
 * 为什么需要：`zstdDecompressSync` 一次只解**第一帧**，拿"下一个魔数"切帧
 * 又会把压缩数据里恰好出现的魔数当真。只有走块头才知道边界在哪。
 * 返回 -1 表示这不是一个完整帧（假帧头，或文件正在写、尾巴还没落盘）。
 */
function frameEnd(buf, start) {
  let p = start + 4;
  if (p >= buf.length) return -1;
  const fhd = buf[p];
  p += 1;
  const fcsFlag = (fhd >> 6) & 3;
  const single = (fhd >> 5) & 1;
  const checksum = (fhd >> 2) & 1;
  const dictFlag = fhd & 3;
  if (single === 0) p += 1; // Window_Descriptor
  p += [0, 1, 2, 4][dictFlag]; // Dictionary_ID
  if (fcsFlag === 0) {
    if (single === 1) p += 1; // 只有单段帧才自带 1 字节内容长度
  } else {
    p += [0, 2, 4, 8][fcsFlag];
  }
  if (p + 3 > buf.length) return -1;
  for (;;) {
    if (p + 3 > buf.length) return -1;
    const h = buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16);
    p += 3;
    const last = h & 1;
    const type = (h >> 1) & 3;
    const size = h >> 3;
    if (type === 3) return -1; // 保留块类型：说明切错了
    if (type === 1) p += 1; // RLE 块只占 1 字节
    else p += size; // 原始块 / 压缩块的长度就是 size
    if (p > buf.length) return -1;
    if (last === 1) break;
  }
  if (checksum === 1) p += 4;
  return p <= buf.length ? p : -1;
}

/**
 * 解一段会话缓冲，返回 `{ records, next }`。
 * `next` 是最后一个成功解出的帧尾，下次可以从这里续读——长会话不必每轮重解。
 */
export function decodeSessionBuffer(buf, { from = 0 } = {}) {
  if (!zstdReady) return { records: [], next: from };
  const offsets = frameOffsets(buf, from);
  const records = [];
  const take = (text) => {
    for (const line of text.split('\n')) {
      const s = line.trim();
      if (s === '') continue;
      try {
        const o = JSON.parse(s);
        if (o !== null && typeof o === 'object') records.push(o);
      } catch { /* 单行坏掉不影响其它记录 */ }
    }
  };

  let next = from;
  for (const off of offsets) {
    const end = frameEnd(buf, off);
    if (end < 0) continue; // 假帧头 / 半帧：跳过，等下一次写全再说
    try {
      take(zstdDecompressSync(buf.subarray(off, end)).toString('utf8'));
      next = end;
    } catch { /* 解不开就留着，下次重读 */ }
  }
  return { records, next };
}

/* ---------------- 文件发现 ---------------- */

function walk(dir, depth, out, budget) {
  if (depth < 0 || out.length >= budget) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (out.length >= budget) return;
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, depth - 1, out, budget);
    else if (e.isFile() && SESSION_FILE_RE.test(e.name)) out.push(p);
  }
}

/**
 * 列出最近的会话档：按修改时间倒序，只保留最近 `sinceDays` 天。
 * 会话目录是 `sessions/<工作区>/<会话 id>/session.v*.jsonl.zstd`，层级不固定，所以递归。
 */
export function listSessionFiles(sessionsDir, { sinceDays = 7, limit = 60, now = Date.now() } = {}) {
  if (!sessionsDir || !existsSync(sessionsDir)) return [];
  const all = [];
  // 目录树是「工作区 / 会话」，一条机器上几百个会话档，全收再按时间筛，别让遍历顺序决定取舍。
  walk(sessionsDir, 3, all, 5000);
  const since = now - Math.max(1, sinceDays) * 86_400_000;
  const withTime = [];
  for (const file of all) {
    try {
      const st = statSync(file);
      if (st.mtimeMs >= since) withTime.push({ file, mtimeMs: st.mtimeMs, size: st.size });
    } catch { /* 文件被并发替换：跳过 */ }
  }
  withTime.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return withTime.slice(0, Math.max(1, limit));
}

/* ---------------- 正文抽取 ---------------- */

/** 把 `data.content` 里的文本片段拼起来；图片、思考、工具块一律不算。 */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const p of content) {
    if (p === null || typeof p !== 'object') continue;
    if (p.type !== 'text') continue;
    if (typeof p.text === 'string' && p.text.trim() !== '') parts.push(p.text);
  }
  return parts.join('\n');
}

/**
 * 归一一条消息：压掉空白 → 丢掉宿主注入 → 截到一句/一段。
 * 返回 '' 表示这条不值得进候选。
 */
export function cleanMessage(text, { maxText = 280 } = {}) {
  const s = String(text ?? '').replace(/\r\n?/g, '\n').trim();
  if (s === '') return '';
  if (INJECTED_RE.test(s)) return '';
  const flat = s.replace(/\s+/g, ' ').trim();
  if (flat.length < 8) return '';
  if (flat.length <= maxText) return flat;
  const head = flat.slice(0, maxText);
  const cut = Math.max(
    head.lastIndexOf('。'), head.lastIndexOf('！'), head.lastIndexOf('？'),
    head.lastIndexOf('.'), head.lastIndexOf('!'), head.lastIndexOf('?'),
  );
  if (cut >= maxText * 0.4) return head.slice(0, cut + 1);
  return `${head.slice(0, maxText - 1)}…`;
}

/**
 * 从一个会话文件里抽出片段（`{ts, text}`，ts 是 ISO 字符串）。
 * `includeAssistant` 默认关：计划与经历几乎都在用户话里，助手的解释只会加噪。
 * 返回 `{frags, next}`；`next` 是续读位置，长会话下次只解新增的帧。
 */
export function sessionFragments(file, { includeAssistant = false, maxText = 280, from = 0 } = {}) {
  let records = [];
  let next = from;
  try {
    const raw = readFileSync(file);
    // 现在的档都是 `.jsonl.zstd`；万一哪天换成明文 JSONL，也照样能读。
    if (file.endsWith('.zstd')) {
      const decoded = from > 0 && from <= raw.length
        ? decodeSessionBuffer(raw, { from })
        : decodeSessionBuffer(raw);
      records = decoded.records;
      next = decoded.next;
    } else {
      records = raw.toString('utf8').split('\n')
        .filter((l) => l.trim() !== '')
        .map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter((o) => o !== null);
      next = raw.length;
    }
  } catch {
    return { frags: [], next: from };
  }
  const out = [];
  for (const r of records) {
    if (!MESSAGE_TYPES.has(r?.type)) continue;
    if (!includeAssistant && r.type === 'assistant/message') continue;
    const ms = Number(r.time);
    if (!Number.isFinite(ms) || ms <= 0) continue;
    const text = cleanMessage(contentText(r?.data?.content), { maxText });
    if (text === '') continue;
    out.push({ ts: new Date(ms).toISOString(), text, role: r.type === 'user/message' ? 'user' : 'assistant' });
  }
  return { frags: out, next };
}

/**
 * 汇总最近若干会话档里的片段，按时间升序、去重、截断到最近 N 段。
 * 只读；不改任何文件。`cursors` 是上次各文件的帧尾偏移，传进来就只解新增部分。
 * 返回 `{frags, cursors}`；`cursors` 直接交给下一次调用即可。
 */
export function readSessionFragments({
  sessionsDir,
  sinceDays = 7,
  sinceTs = '',
  includeAssistant = false,
  maxText = 280,
  limitFiles = 100,
  limitFragments = 240,
  cursors = {},
  baseline = false,
  now = Date.now(),
} = {}) {
  const files = listSessionFiles(sessionsDir, { sinceDays, limit: limitFiles, now });
  const sinceMs = Number.isFinite(Date.parse(sinceTs)) ? Date.parse(sinceTs) : 0;
  const seen = new Set();
  let frags = [];
  const nextCursors = {};
  for (const f of files) {
    const from = Number(cursors[f.file]) > 0 && Number(cursors[f.file]) <= f.size ? Number(cursors[f.file]) : 0;
    const r = sessionFragments(f.file, { includeAssistant, maxText, from });
    nextCursors[f.file] = r.next;
    if (baseline) continue; // 首次只记游标：过去的聊天不翻出来，避免一次灌几十张旧卡
    for (const frag of r.frags) {
      const ms = Date.parse(frag.ts);
      if (sinceMs > 0 && ms <= sinceMs) continue;
      const key = `${frag.role}|${frag.text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      frags.push(frag);
    }
  }
  frags.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  if (frags.length > limitFragments) frags = frags.slice(-limitFragments);
  return { frags, cursors: nextCursors };
}

/** 给 doctor 用的轻量统计：不解析正文，只看文件数与最新时间。 */
export function sessionStats({ sessionsDir, sinceDays = 7, now = Date.now() } = {}) {
  if (!sessionsDir || !existsSync(sessionsDir)) {
    return { dir: sessionsDir ?? '', exists: false, files: 0, newestAt: '', newestMs: 0 };
  }
  const files = listSessionFiles(sessionsDir, { sinceDays: 90, limit: 500, now });
  if (files.length === 0) return { dir: sessionsDir, exists: true, files: 0, newestAt: '', newestMs: 0 };
  const recent = listSessionFiles(sessionsDir, { sinceDays, limit: 500, now });
  const newest = files[0];
  return {
    dir: sessionsDir,
    exists: true,
    files: recent.length,
    total: files.length,
    newestAt: new Date(newest.mtimeMs).toISOString(),
    newestMs: newest.mtimeMs,
  };
}
