/**
 * dsh-memory-atlas · 本地日期
 *
 * 一条教训：**不要用 `toISOString().slice(0, 10)` 取"今天"**。那给的是 UTC 日期，
 * 在 UTC+8 的凌晨 00:00–07:59，写进去的是昨天；每月 1 号的这个时段建卡，
 * 卡会落到上个月的目录。地图上的日期错了，比没有日期更糟。
 *
 * 这里所有函数都用本地时区（用户机器所在的时区），按"日历日"计算，
 * 不用毫秒差，避免夏令时把一天算成 23 或 25 小时。
 * @module time
 */

export const DAY_MS = 86_400_000;

const pad = (n) => String(n).padStart(2, '0');

/** 本地日历日 `YYYY-MM-DD`。 */
export function localDay(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 本地年月 `YYYY-MM`。 */
export function localMonth(d = new Date()) {
  return localDay(d).slice(0, 7);
}

/** 只认 `YYYY-MM-DD`；非法值返回空串，由调用方决定回落。 */
export function validDay(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim()) ? value.trim() : '';
}

/** 把日期落到"第几天"，用来比较先后（跨时区/夏令时都稳）。 */
export function dayNumber(d) {
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY_MS;
}

/** 相差几天：正数表示 latter 更晚。 */
export function dayDiff(former, latter) {
  return dayNumber(latter) - dayNumber(former);
}

/** 本地日期的零点。 */
export function localMidnight(d = new Date()) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

/** 加减天数，按日历日走（不会因为夏令时得到 23/25 小时）。 */
export function addDays(d, n) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
}
