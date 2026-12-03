/** Claude's wall-clock reset, with an explicit zone. Never assume the server's zone. */
export function parseResetTime(text: string, now = Date.now()): string | undefined {
  const match = /resets\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*\(([^)]+)\)/i.exec(text);
  if (!match) return undefined;
  let hour = Number(match[1]);
  const minute = Number(match[2] ?? 0);
  const period = match[3]?.toLowerCase();
  if (minute > 59 || hour > (period ? 12 : 23) || (period && hour < 1)) return undefined;
  if (period) hour = (hour % 12) + (period === "pm" ? 12 : 0);
  const zone = match[4]?.trim();
  try {
    const format = new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    // Search UTC minutes rather than adding 24 hours in a zone: this also handles DST folds and gaps.
    for (let at = Math.floor(now / 60000) * 60000 + 60000; at <= now + 49 * 3600000; at += 60000) {
      const parts = Object.fromEntries(format.formatToParts(at).map((p) => [p.type, p.value]));
      if (Number(parts.hour) === hour && Number(parts.minute) === minute) return new Date(at).toISOString();
    }
  } catch {
    /* Unknown zones cannot safely schedule a reset. */
  }
  return undefined;
}
