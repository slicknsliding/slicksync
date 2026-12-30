/**
 * When an episode airs, as a local Date. Metadata often gives only a calendar
 * day, written as midnight UTC (with a few seconds on top for episodes that
 * came out together); read as a moment, that lands on the evening before for
 * anyone west of UTC. Those become midnight of that day here, and local
 * midnight is how the upcoming lists recognize a date with no time.
 * server/utils/dateUtils.js airedAt reads dates the same way.
 */
export function airMoment(iso: string): Date {
  const day = /^(\d{4})-(\d{2})-(\d{2})(?:T00:00(?::\d{2}(?:\.\d+)?)?(?:Z|\+00:00))?$/.exec(iso || '');
  return day ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])) : new Date(iso);
}

export const hasAirTime = (at: Date): boolean => at.getHours() !== 0 || at.getMinutes() !== 0;

/** "Out now" / "in 5 h" / "in 3 days"; whole days when only the day is known. */
export function untilAir(at: Date, now: number): string {
  const ms = at.getTime() - now;
  if (ms <= 0) return 'Out now';
  const inDays = (n: number) => `in ${n} ${n === 1 ? 'day' : 'days'}`;
  if (!hasAirTime(at)) {
    const days = Math.round((at.getTime() - new Date(now).setHours(0, 0, 0, 0)) / 86400000);
    return days === 1 ? 'Tomorrow' : inDays(days);
  }
  const h = Math.round(ms / 3600000);
  return h < 24 ? `in ${Math.max(1, h)} h` : inDays(Math.round(ms / 86400000));
}
