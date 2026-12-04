// The hour choices for the notification digest: 0-23, shown as "12 AM" ... "11 PM".
export const DIGEST_HOUR_DEFAULT = 9;

export const DIGEST_HOURS: { value: number; label: string }[] = Array.from({ length: 24 }, (_, h) => ({
  value: h,
  label: `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? 'AM' : 'PM'}`,
}));

/** The saved hour, or 9 AM when none was saved (or it is out of range). */
export function digestHourOf(v: unknown): number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 23 ? v : DIGEST_HOUR_DEFAULT;
}
