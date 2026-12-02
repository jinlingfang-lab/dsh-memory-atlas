/**
 * dsh-memory-kit · 片段筛选与事件归并
 *
 * 这一层只做"值不值得成卡"的判断，不写盘、不调模型，纯函数，便于测试。
 *
 * 四条规则：
 *   1. **闲聊先筛掉**：纯应答、寒暄、太短、只有标点 —— 这类片段连候选都不进；
 *   2. **情绪不记**：只表达态度、撒娇、晚安这类的，不进地图（人格/情绪系统另有通道）；
 *   3. **按时间断句**：相邻片段超过 90 分钟、或话题词完全不重合，就另起一段；
 *   4. **事件要有锚**：一件事可以散在好几天，也可以只提一次 —— 只要它带时间锚
 *      （上个月/下周/明天）和动作（吃饭/见/做/交…），照样成候选。
 *
 * 为什么不用模型：分类错误会被写进长库，代价比漏记高。这里只筛"能不能当候选"，
 * 真正的标题和一句话由模型（或人）在 event_file 时给。
 */
import { addDays, dayDiff, localDay, localMidnight } from './time.js';

const WEEK_CN = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0 };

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
  '顺便', '一起', '反正', '大概', '差不多', '可能', '主要', '直接', '基本', '暂时',
]);

const ACK_RE = /^(好|好的|好嘞|行|可以|嗯+|哦+|谢谢|多谢|收到|继续|没问题|对的|是啊|ok|OK|晚安|早安|在吗|在么|哈哈+|笑死|牛|厉害|绝了|太强|辛苦了|拜拜|再见|稍等|马上|懂了|明白了|知道了|没事|没事的)+$/;

const CAT_RULES = [
  ['系统', /插件|dsh|报错|索引|脚本|部署|权限|配置|安装|运行时|快照|仓库|提交|推送|版本|编译|端口|接口|日志/i],
  ['学习', /课|作业|考试|论文|笔记|雅思|刷题|复习|高数|线代|概率|英语|申请|学校/i],
];

/** 动作词：有它才像"发生过 / 要发生"的事，而不是纯态度。 */
const ACTION_RE = /(吃饭|聚餐|聚会|约|见|去|回|来|买|卖|做|写|改|修|装|搬|交|报|考|面试|开会|出差|旅行|徒步|爬|体检|挂号|住院|生日|纪念|请客|下单|订|付款|转账|发货|退货|上线|发布|提交|部署|开始|完成|结束|启动|推进|健身|游泳|打球|跑步|上课|下课)/;

/** 情绪/态度词：单独出现不算事，归人格通道。 */
const EMOTION_RE = /(晚安|早安|萌|可爱|开心|难过|伤心|想你|抱抱|亲亲|么么|撒娇|呜呜|嘤|害羞|喜欢你|爱你|辛苦|乖|宝贝|贴贴|好耶|太棒|心疼|委屈|生气|难受|幸福|感动|哈哈|笑死)/;

/** 长期做的事：没有时间锚也能成为"项目"卡。 */
const PROJECT_RE = /(项目|工程|开发|重构|方案|系统|插件|论文|设计|迭代|上线|重构)/;

const TIME_WORD_RE = /^(今天|明天|后天|大后天|昨天|前天|今晚|明晚|上周|这周|本周|下周|下下周|上个?月|这个?月|下个?月|年初|年底|明年|今年)/;

/** 常见"事件短语"：命中就直接当标题，比关键词投票稳。 */
const EVENT_PHRASES = [
  '出去吃饭', '出门吃饭', '聚餐', '请客', '上课', '下课', '考试', '补考', '交作业', '写作业',
  '做项目', '写论文', '开会', '面试', '出差', '旅行', '徒步', '体检', '挂号', '去医院',
  '搬家', '修电脑', '装机', '买菜', '取快递', '看电影', '看演出', '办签证', '订机票',
  '考雅思', '考托福', '考研', '考公', '报名', '复习', '刷题', '背单词',
  '健身', '游泳', '打球', '跑步', '看病', '复诊', '住院', '搬家',
];

const phraseTitle = (text) => {
  const s = stripFragment(text);
  // "做一个项目" / "做一次体检" 这种口语量词，去掉后再匹配短语表。
  const normalized = s.replace(/做(一?个|一?次)?/g, '做');
  let best = '';
  for (const p of EVENT_PHRASES) {
    if ((s.includes(p) || normalized.includes(p)) && p.length > best.length) best = p;
  }
  return best;
};

/**
 * 把"上个月 / 下周 / 明天 / 11月5号"落到具体日期。
 * 以片段自己的时间为基准 —— 不然隔了半个月再归档，"明天"就错了。
 *
 * 全部按**本地日历日**算：片段时间是本地时间戳，用户嘴里的"明天"也是本地明天。
 * 早先版本用 UTC 日做基准，凌晨说的"明天"会被算成本地今天。
 */
export function parseWhen(text, ts) {
  const s = stripFragment(text);
  const base = new Date(ts || Date.now());
  if (!Number.isFinite(base.getTime())) return null;
  const b = localMidnight(base);
  const finish = (target, label) => {
    const diff = dayDiff(b, target);
    return { label, date: localDay(target), kind: diff > 0 ? 'future' : (diff < 0 ? 'past' : 'now') };
  };
  const plusDays = (n) => addDays(b, n);
  const plusMonths = (n) => new Date(b.getFullYear(), b.getMonth() + n, 1);
  /** 本周一（本地），周一=0。 */
  const mondayOf = (off) => addDays(b, -((b.getDay() + 6) % 7) + off * 7);

  if (/大后天/.test(s)) return finish(plusDays(3), '大后天');
  if (/后天/.test(s)) return finish(plusDays(2), '后天');
  if (/明天|明日/.test(s)) return finish(plusDays(1), '明天');
  if (/前天/.test(s)) return finish(plusDays(-2), '前天');
  if (/昨天|昨日/.test(s)) return finish(plusDays(-1), '昨天');
  if (/今天|今晚|今早/.test(s)) return finish(b, '今天');

  // 「周末」必须排在本周的「周一」之前判断：否则 `周` 已经被周锚点吃掉了。
  const we = /(下下|下|这|本|上)?(?:个)?(?:周|星期)末/.exec(s);
  if (we) {
    const pre = we[1] ?? '';
    if (pre === '上') {
      // "上周末"是**已经过去**的那个周六：周一说的是前天（还是本周），周日说的是昨天。
      let sat = addDays(mondayOf(0), 5);
      while (dayDiff(b, sat) >= 0) sat = addDays(sat, -7);
      return finish(sat, we[0]);
    }
    const off = pre === '下' ? 1 : (pre === '下下' ? 2 : 0);
    let sat = addDays(mondayOf(off), 5); // 周六
    if (off === 0 && dayDiff(b, sat) < 0) sat = addDays(sat, 7); // 本周六已过 → 说的是下周六
    return finish(sat, we[0]);
  }

  const wm = /(下下|下|这|本|上)(?:个)?(?:周|星期)([一二三四五六日天])?/.exec(s);
  if (wm) {
    const off = wm[1] === '下' ? 1 : (wm[1] === '下下' ? 2 : (wm[1] === '上' ? -1 : 0));
    const monday = mondayOf(off);
    if (wm[2]) {
      const dayOff = (WEEK_CN[wm[2]] + 6) % 7;
      return finish(addDays(monday, dayOff), `${wm[1]}周${wm[2]}`);
    }
    return finish(monday, wm[0]);
  }

  // 光说「周末」、不带前缀：算最近的那个周六（今天就是周六则算今天）。
  if (/周末|礼拜末/.test(s)) {
    let sat = addDays(mondayOf(0), 5);
    if (dayDiff(b, sat) < 0) sat = addDays(sat, 7);
    return finish(sat, '周末');
  }

  const mm = /(上上|上|这|本|下)(?:个)?月/.exec(s);
  if (mm) {
    const off = mm[1] === '下' ? 1 : (mm[1] === '上上' ? -2 : (mm[1] === '上' ? -1 : 0));
    return finish(plusMonths(off), mm[0]);
  }

  const dm = /(\d{1,2})月(\d{1,2})[号日]/.exec(s);
  if (dm) {
    let year = b.getFullYear();
    let target = new Date(year, Number(dm[1]) - 1, Number(dm[2]));
    if (dayDiff(b, target) < -180) {
      year += 1;
      target = new Date(year, Number(dm[1]) - 1, Number(dm[2]));
    }
    return finish(target, dm[0]);
  }

  if (/明年/.test(s)) return finish(new Date(b.getFullYear() + 1, 0, 1), '明年');
  if (/年底|年末/.test(s)) return finish(new Date(b.getFullYear(), 11, 31), '年底');
  return null;
}


/** 有动作词，才算"事"，而不是"感受"。 */
export function eventSignal(text) {
  return ACTION_RE.test(stripFragment(text));
}

/** 去掉 chain 的「片段：」前缀，压掉空白。 */
export function stripFragment(text) {
  return String(text ?? '').replace(/^片段：/, '').replace(/\s+/g, ' ').trim();
}

/** 闲聊 / 应答 / 太短 / 日志行 / 纯情绪：直接不进候选。 */
export function isNoise(text, ts) {
  const raw = stripFragment(text);
  // 工具输出、日志行不是"经历"，抄进事件卡只会让地图变脏
  if (/^\d{4}[/-]\d{2}[/-]\d{2}[ T]\d{2}:\d{2}/.test(raw)) return true;
  if (/^(background job|\[?MNEMON|at |import |from |\$ |PS [A-Z]:)/i.test(raw)) return true;
  const t = raw.replace(/[\s，。！？、,.!?~～…：:；;“”"'()（）\[\]【】—-]/g, '');
  if (t === '') return true;
  if (t.length < 5) return true;
  if (ACK_RE.test(t)) return true;
  if (!/[\u4e00-\u9fa5]/.test(t) && !/[A-Za-z]/.test(t)) return true;
  // 只有情绪、没有动作、也没有时间锚：这是人格通道的原料，不进地图
  if (EMOTION_RE.test(t) && !ACTION_RE.test(t) && parseWhen(t, ts) === null) return true;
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
    t = t.replace(/^(上上?个?月|下下?个?月|这个?月|这周|本周|下周|上周|明天|后天|今天|昨天|前天)/, '');
    t = t.replace(/^(.*?)(怎么|为什么|为何|如何).*$/, '$1');
    t = t.replace(/[放被看做说写弄用了吧呢啊]$/, '').trim();
    return t.length >= 2 ? t : '';
  };
  // 词池空就返回空串，交给 fallbackTitle 从句子里取 4–8 字；
  // 早先返回 top（一个二元组），于是地图上出现「午三」「完牙」这种半截词。
  return (polish(pool[0] ?? '') || '').slice(0, 16);
}

/** 没有词池时，直接从句子取一段像人话的标题：去掉时间与句首虚词/动词，截 4–8 字。 */
const CLOCK_RE = /(上午|下午|中午|晚上|凌晨|早上|半夜|傍晚)\s*(\d{1,2}|[一二三四五六七八九十]{1,3})(点|时|点半|点钟)?/;
const LEAD_RE = /^(那个|这个|就是|然后|所以|但是|不过|而且|我|我们|你|你们|他|她|它|咱们|刚刚|刚才|现在|今天|明天|昨天|前天|这边|那边)/;
/** 句首引导动词：去掉「去/要/准备…」，但「做/写/改/修」这类本身就是动作的留着。 */
const LEAD_VERB_RE = /^(去|来|要|得|准备|打算|开始|继续|顺便|一起|已经|还是|就|也|都|还|又)/;

export function fallbackTitle(texts) {
  const cleaned = texts
    .map((t) => stripTimeWords(t).replace(CLOCK_RE, ''))
    .join('，');
  const clauses = cleaned
    .split(/[，。！？；,.!?;、]/)
    .map((s) => s.trim())
    .filter((s) => s !== '');
  if (clauses.length === 0) return '';
  const chosen = clauses.find((c) => c.replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '').length >= 4) ?? clauses[0];
  const core = chosen
    .replace(LEAD_RE, '')
    .replace(LEAD_VERB_RE, '')
    .replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '')
    .replace(/[的了吧呢啊嘛呀]+$/g, '');
  const title = core.slice(0, 10);
  return title.length >= 4 ? title : '';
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

const intersects = (a, b, min = 1) => {
  let n = 0;
  for (const t of a) if (b.has(t)) n += 1;
  return n >= min;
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
    if (isNoise(f.text, f.ts)) { noise += 1; continue; }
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
    // 至少两个共同二元组才算"还在聊同一件事"；只共享"澜姐"这种称呼不合并
    const overlap = cur ? intersects(new Set(bigrams(f.text)), cur.terms, 2) : false;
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

/** 去掉时间词，标题才不会被"上个月/下周"占掉。 */
const TIME_PHRASE_RE = /(上上?个?月|下下?个?月|这个?月|本月|上上?周|下下?周|这周|本周|(上|下|这|本)?个?(星期|礼拜)|星期[一二三四五六日天]|周[一二三四五六日天]|大后天|后天|明天|昨天|前天|今天|今晚|明晚|\d{1,2}月\d{1,2}[号日])/g;

/** 时间词的碎片（"个星""星期"这种切出来也没用的二元组）。 */
const TIME_FRAGMENT_RE = /(星期|礼拜|周[一二三四五六日天]|个月|月底|年初|年底|上上?|下下?)/;

/**
 * 切出来是"半截词"的二元组：以虚词/量词开头，或以量词结尾。
 * "做一""一个""个项"这种当标签毫无信息量，宁可标签少一个。
 */
const JUNK_TERM_RE = /^(的|地|得|把|被|给|在|跟|和|要|想|先|再|就|也|都|还|又|一|个|这|那|是|有|没|做|去|来)|(一|个|次|些|点|下|上|吧|呢|啊|了|的|写|出|来|去|做|说|看|想|要|会|能|完|过|着|成|掉)$/;

export function stripTimeWords(text) {
  return stripFragment(text).replace(TIME_PHRASE_RE, '').replace(/\s+/g, ' ').trim();
}

/** 一段候选值不值得成卡：要么成团，要么单条带时间锚。 */
export function judgeEpisode(episode, categories) {
  const items = episode.items;
  const chars = items.reduce((n, it) => n + it.text.length, 0);
  const joined = items.map((it) => it.text).join('，');
  const clean = items.map((it) => stripTimeWords(it.text)).join('，');
  const when = parseWhen(joined, items[0].ts);
  const signal = eventSignal(joined);
  const isProject = PROJECT_RE.test(clean);
  const ranked = rankTerms(items.map((it, i) => ({ text: stripTimeWords(it.text) })))
    .filter((t) => !TIME_WORD_RE.test(t.term)
      && !TIME_FRAGMENT_RE.test(t.term)
      && !JUNK_TERM_RE.test(t.term)
      && !GENERIC.has(t.term)
      && !/^(上个|下个|这个|本月)/.test(t.term));
  const top = ranked[0] ?? null;

  // 既没有动作、也没有时间、也不是长期项目：只是聊天/感受
  if (!signal && !isProject && when === null) return null;

  if (items.length === 1) {
    // 单句只有当它自己说清了"什么时候 + 做了什么"才算事；
    // "这样子改完""重启好啦"这种过程播报，哪怕带动作词也不收。
    if (when === null || !signal) return null;
    if (items[0].text.length < 8) return null;
  } else {
    // 两句话合计 32 字才算"聊出了内容"；40 字会漏掉"先改方案再算成本"这种短对话。
    if (chars < 32) return null;
    if (top === null) return null;
  }

  const type = when !== null && when.kind === 'future'
    ? '计划'
    : (when !== null && when.kind === 'past' ? '事件' : (isProject ? '项目' : '事件'));

  const phrase = phraseTitle(joined);
  const title = phrase
    || expandTitle(items.map((it) => stripTimeWords(it.text)), top?.term ?? '')
    || fallbackTitle(items.map((it) => it.text));
  const head = items[0].text;
  const line = head.length <= 110 ? head : `${head.slice(0, 109)}…`;
  // 标签优先用短语（"出去吃饭"比"友出"更像给人看的词），再补高频词；
  // 短语的子串不重复占位，时间碎片一律不进标签。
  const topics = [];
  if (phrase !== '') topics.push(phrase);
  for (const t of ranked) {
    // 有短语时只再补一个词：多补的那几个往往是"目方"这种跨词碎片。
    if (topics.length >= (phrase !== '' ? 2 : 3)) break;
    // 多句成团时，只出现过一次的二元组基本是撞出来的半截词（午三/完牙），不当标签。
    if (items.length >= 2 && t.df < 2) continue;
    if (phrase !== '' && phrase.includes(t.term)) continue;
    if (topics.includes(t.term)) continue;
    topics.push(t.term);
  }
  return {
    title: (title || clean).slice(0, 16),
    category: categoryOf(items, categories),
    type,
    when: when?.label ?? '',
    whenDate: when?.date ?? '',
    line,
    topics,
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
