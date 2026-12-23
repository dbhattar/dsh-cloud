/** UTC calendar windows for quota accounting. */
export function windows(now) {
  const d = new Date(now);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const day = d.toISOString().slice(0, 10);
  return {
    day,
    month: day.slice(0, 7),
    dayResetsAt: Date.UTC(y, m, d.getUTCDate() + 1),
    monthResetsAt: Date.UTC(y, m + 1, 1),
  };
}

/** The usage report shared by the admin API, the gateway and the 429 message. */
export function usageReport(userId, used, cfg, now) {
  const w = windows(now);
  const cap = (n) => (n > 0 ? n : null);
  const dayLimit = cap(cfg.dailyTokenQuota);
  const monthLimit = cap(cfg.monthlyTokenQuota);
  const dayOver = dayLimit !== null && used.day >= dayLimit;
  const monthOver = monthLimit !== null && used.month >= monthLimit;
  return {
    userId,
    day: { used: used.day, limit: dayLimit, resetsAt: new Date(w.dayResetsAt).toISOString() },
    month: { used: used.month, limit: monthLimit, resetsAt: new Date(w.monthResetsAt).toISOString() },
    exhausted: dayOver || monthOver,
    // Which window blocks the user, and when it clears (the later one if both do).
    blockedBy: monthOver ? 'month' : dayOver ? 'day' : null,
  };
}

/** The scan budgets of a user: what their scans used today against the daily scan allowance. */
export function scanReport(usedToday, cfg, now) {
  const limit = cfg.scanDailyTokenQuota > 0 ? cfg.scanDailyTokenQuota : null;
  return { used: usedToday, limit, exhausted: limit !== null && usedToday >= limit, resetsAt: new Date(windows(now).dayResetsAt).toISOString(), jobLimit: cfg.scanJobTokenBudget > 0 ? cfg.scanJobTokenBudget : null };
}
