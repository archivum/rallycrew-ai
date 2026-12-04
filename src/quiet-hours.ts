// Quiet hours for messages to end users: 9pm to 8am in the client's timezone.
export const QUIET_START_MIN = 21 * 60;
export const QUIET_END_MIN = 8 * 60;

function localMinutes(timezone: string, at: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return get('hour') * 60 + get('minute');
}

export function isQuietHours(timezone: string, at: Date): boolean {
  const m = localMinutes(timezone, at);
  return m >= QUIET_START_MIN || m < QUIET_END_MIN;
}

/** `at` itself outside quiet hours, otherwise the next 8:00 local. */
export function nextSendTime(timezone: string, at: Date): Date {
  if (!isQuietHours(timezone, at)) return at;
  const wait = (QUIET_END_MIN - localMinutes(timezone, at) + 1440) % 1440;
  const minuteStart = Math.floor(at.getTime() / 60_000) * 60_000;
  return new Date(minuteStart + wait * 60_000);
}

export function formatLocalTime(timezone: string, at: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, weekday: 'short', hour: 'numeric', minute: '2-digit' }).format(at);
}
