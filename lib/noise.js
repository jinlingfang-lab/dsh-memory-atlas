/**
 * dsh-memory-kit · 片段筛选与事件归并
 *
 * 这一层只做"值不值得成卡"的判断，不写盘、不调模型，纯函数，便于测试。
 *
 * 三条规则：
 *   1. **闲聊先筛掉**：纯应答、寒暄、太短、只有标点 —— 这类片段连候选都不进；
 *   2. **按时间断句**：相邻片段超过 90 分钟、或话题词完全不重合，就另起一段；
 *   3. **事件要成团**：至少两段、或有实质内容的一段，且有一个反复出现的名词，
 *      才算"一件事"；否则归为"零星对话"，丢弃。
 *
 * 为什么不用模型：分类错误会被写进长库，代价比漏记高。这里只筛"能不能当候选"，
 * 真正的标题和一句话由模型（或人）在 event_file 时给。
 */

const PARTICLES = [
  '的', '了', '是', '在', '我', '你', '他', '她', '它', '这', '那', '就', '都', '也', '还',
  '要', '会', '能', '把', '给', '和', '与', '然后', '因为', '所以', '但是', '如果', '已经',
  '一下', '现在', '今天', '明天', '昨天', '起来', '出来', '进去', '一个', '这个', '那个',
];

/** 太泛、不能当标题的词。 */
const GENERIC = new Set([
  '东西', '事情', '时候', '问题', '感觉', '真的', '其实', '然后', '因为', '所以', '但是',
  '可以', '需要', '应该', '还是', '就是', '不是', '没有', '什么', '怎么', '为什么', '这样',
  '那样', '一点', '有点', '比较', '非常', '特别', '一直', '已经', '现在', '今天', '明天',
]);

const ACK_RE = /^(好|好的|好嘞|行|可以|嗯+|哦+|谢谢|多谢|收到|继续|没问题|对的|是啊|ok|OK|晚安|早安|在吗|在么|哈哈+|笑死|牛|厉害|绝了|太强|辛苦了|拜拜|再见|稍等|马上|懂了|明白了|知道了|没事|没事的)+$/;

const CAT_RULES = [
  ['系统', /插件|dsh|报错|索引|脚本|部署|权限|配置|安装|运行时|快照|仓库|提交|推送|版本|编译|端口|接口|日志/i],
  ['学习', /课|作业|考试|论文|笔记|雅思|刷题|复习|高数|线代|概率|英语|申请|学校/i],
];

/** 去掉 chain 的「片段：」前缀，压掉空白。 */
export function stripFragment(text) {
  return String(text ?? '').replace(/^片段：/, '').replace(/\s+/g, ' ').trim();
}

/** 闲聊 / 应答 / 太短 / 日志行：直接不进候选。 */
export function isNoise(text) {
  const raw = stripFragment(text);
  // 工具输出、日志行不是"经历"，抄进事件卡只会让地图变脏
  if (/^\d{4}[/-]\d{2}[/-]\d{2}[ T]\d{2}:\d{2}/.test(raw)) return true;
  if (/^(background job|\[?MNEMON|at |import |from |\$ |PS [A-Z]:)/i.test(raw)) return true;
  const t = raw.replace(/[\s，。！？、,.!?~～…：:；;“”"'()（）\[\]【】—-]/g, '');
  if (t === '') return true;
  if (t.length < 5) return true;
  if (ACK_RE.test(t)) return true;
  if (!/[\u4e00-\u9fa5]/.test(t) && !/[A-Za-z]/.test(t)) return true;
  return false;
}

/** 抽词：英文词 + 中文连续段（长段按虚词切，保留 2–6 字）。 */
export function terms(text) {
  const s = stripFragment(text);
  const out = [];
  for (const m of s.matchAll(/[A-Za-z][A-Za-z0-9_.-]{2,}/g)) out.push(m[0].toLowerCase());
  const runs = s.split(/[^\u4e00-\u9fa5]+/u);
  for (const run of runs) {
    if (run === '' || run.length < 2) continue;
    if (run.length <= 6) { out.push(run); continue; }
    let cur = run;
    for (const p of PARTICLES) cur = cur.split(p).join('|');
    for (const seg of cur.split('|')) {
      if (seg.length >= 2 && seg.length <= 6) out.push(seg);
    }
  }
  return out.filter((t) => t.length >= 2 && !GENERIC.has(t));
}

/** 虚词/代词组成的二元组不当主题。 */
const STOP_CHARS = new Set([...'的了是在我你他她它这那就都也还要会能把给和与很太更最真']);

/** 二元组：中文相邻两字 + 英文词。用于判断"在聊同一件事"和挑主题。 */
export function bigrams(text) {
  const s = stripFragment(text);
  const out = [];
  for (const m of s.matchAll(/[A-Za-z][A-Za-z0-9_.-]{2,}/g)) out.push(m[0].toLowerCase());
  const runs = s.split(/[^\u4e00-\u9fa5]+/u);
  for (const run of runs) {
    for (let i = 0; i < run.length - 1; i += 1) {
      const pair = run.slice(i, i + 2);
      if (STOP_CHARS.has(pair[0]) || STOP_CHARS.has(pair[1])) continue;
      out.push(pair);
    }
  }
  return out;
}

/** 一段里"二元组"的出现次数（挑标题用）。 */
export function rankTerms(items) {
  const tf = new Map();
  const df = new Map();
  for (const it of items) {
    const once = new Set();
    for (const t of bigrams(it.text)) {
      tf.set(t, (tf.get(t) ?? 0) + 1);
      if (!once.has(t)) { once.add(t); df.set(t, (df.get(t) ?? 0) + 1); }
    }
  }
  return [...tf.entries()]
    .map(([term, count]) => ({ term, count, df: df.get(term) ?? 0 }))
    .sort((a, b) => (b.count - a.count) || (b.df - a.df) || (b.term.length - a.term.length));
}

/** 把主题二元组扩成更像标题的词：优先 3–5 字、去掉疑问词与动词尾巴。 */
export function expandTitle(itemTexts, top) {
  const pool = [...new Set(itemTexts.flatMap((t) => terms(t)))]
    .filter((t) => t.includes(top) && t.length >= 2)
    .sort((a, b) => {
      const score = (w) => Math.abs(w.length - 4) * 2 + (/^[改把做看说写弄给加删建跑装测修]/.test(w) ? 2 : 0);
      return score(a) - score(b) || b.length - a.length;
    });
  const polish = (w) => {
    let t = w.replace(/^(有关|关于|这个|那个|这些|那些)/, '');
    t = t.replace(/^(.*?)(怎么|为什么|为何|如何).*$/, '$1');
    t = t.replace(/[放被看做说写弄用了吧呢啊]$/, '').trim();
    return t.length >= 2 ? t : '';
  };
  return (polish(pool[0] ?? '') || top).slice(0, 16);
}

/** 类别：按关键词投票，全不中落到最后一个类别。 */
export function categoryOf(items, categories) {
  const vote = new Map();
  for (const it of items) {
    const text = stripFragment(it.text);
    // 没有关键词命中的，落到"日常"那一档（默认类别表的第二项）
    let cat = categories[1] ?? categories[categories.length - 1];
    for (const [name, re] of CAT_RULES) {
      if (categories.includes(name) && re.test(text)) { cat = name; break; }
    }
    vote.set(cat, (vote.get(cat) ?? 0) + 1);
  }
  return [...vote.entries()].sort((a, b) => b[1] - a[1])[0][0];
}

const MINUTES = 60_000;
const DEFAULT_GAP_MIN = 90;

const intersects = (a, b) => {
  for (const t of a) if (b.has(t)) return true;
  return false;
};

/**
 * 把一串片段切成"事儿"的候选段。
 * @param {{ts:string, text:string}[]} frags
 * @param {{gapMinutes?:number}} options
 */
export function buildEpisodes(frags, { gapMinutes = DEFAULT_GAP_MIN } = {}) {
  const kept = [];
  let noise = 0;
  for (const f of frags) {
    if (isNoise(f.text)) { noise += 1; continue; }
    kept.push({ ts: String(f.ts ?? ''), text: stripFragment(f.text) });
  }

  const episodes = [];
  let cur = null;
  for (const f of kept) {
    const at = Date.parse(f.ts);
    const prevAt = cur ? Date.parse(cur.items[cur.items.length - 1].ts) : NaN;
    const gapOk = Number.isFinite(at) && Number.isFinite(prevAt)
      ? (at - prevAt) <= gapMinutes * MINUTES
      : true;
    const overlap = cur ? intersects(new Set(bigrams(f.text)), cur.terms) : false;
    if (cur !== null && gapOk && overlap) {
      cur.items.push(f);
      for (const t of bigrams(f.text)) cur.terms.add(t);
    } else {
      const set = new Set(bigrams(f.text));
      cur = { items: [f], terms: set };
      episodes.push(cur);
    }
  }

  return { episodes, kept, noise };
}

/** 一段候选值不值得成卡：成团、有实质、有反复出现的名词。 */
export function judgeEpisode(episode, categories) {
  const items = episode.items;
  const chars = items.reduce((n, it) => n + it.text.length, 0);
  const ranked = rankTerms(items);
  const top = ranked[0] ?? null;

  if (items.length < 2) return null;                                // 一件事至少两轮，单句留给手动
  if (chars < 50) return null;                                      // 两三句寒暄不成事
  if (top === null || top.count < 2) return null;                  // 主题至少出现两次
  const repeated = ranked.some((t) => t.count >= 3 || t.df >= 2);
  if (!repeated) return null;

  const head = items[0].text;
  const line = head.length <= 110 ? head : `${head.slice(0, 109)}…`;
  return {
    title: expandTitle(items.map((it) => it.text), top.term),
    category: categoryOf(items, categories),
    line,
    topics: ranked.slice(0, 3).map((t) => t.term),
    count: items.length,
    chars,
    start: items[0].ts,
    end: items[items.length - 1].ts,
    samples: items.slice(0, 5).map((it) => (it.text.length <= 80 ? it.text : `${it.text.slice(0, 79)}…`)),
  };
}

/**
 * 一站式：片段数组 → 候选事件 + 丢弃统计。
 * 只有通过 judgeEpisode 的段才进候选，其余算"零星对话"。
 */
export function condense(frags, { categories = ['学习', '生活', '系统'], gapMinutes = DEFAULT_GAP_MIN } = {}) {
  const { episodes, kept, noise } = buildEpisodes(frags, { gapMinutes });
  const candidates = [];
  let scattered = 0;
  for (const ep of episodes) {
    const c = judgeEpisode(ep, categories);
    if (c === null) { scattered += ep.items.length; continue; }
    candidates.push(c);
  }
  return { candidates, noise, scattered, kept: kept.length, episodes: episodes.length };
}
