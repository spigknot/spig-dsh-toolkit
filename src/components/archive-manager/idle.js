export const IDLE_MIN_DAYS = 1;
export const IDLE_MAX_DAYS = 36_500;
const DAY_MS = 86_400_000;

/**
 * Compute local-timezone midnight timestamp for YYYY-MM-DD.
 * When `nextDay` is true, returns midnight of the following local day so the
 * end date is inclusive without UTC boundary drift.
 */
export function localDayBoundary(value, nextDay = false) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return Number.NaN;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    return Number.NaN;
  }
  if (nextDay) date.setDate(date.getDate() + 1);
  return date.getTime();
}

export function validDateRange(from = '', to = '') {
  const fromOk = !from || Number.isFinite(localDayBoundary(from));
  const toOk = !to || Number.isFinite(localDayBoundary(to));
  return fromOk && toOk && (!from || !to || from <= to);
}

export function matchesDateRange(timestamp, from = '', to = '') {
  if (!validDateRange(from, to)) return false;
  if (!from && !to) return true;
  const time = typeof timestamp === 'number' ? timestamp : Date.parse(timestamp ?? '');
  if (!Number.isFinite(time)) return false;
  if (from && time < localDayBoundary(from)) return false;
  if (to && time >= localDayBoundary(to, true)) return false;
  return true;
}

/**
 * Determine whether an unarchived session is a safe candidate for idle cleanup.
 * Protects favorites, currently open mainView session, running sessions,
 * sessions with active subagents, and sessions with pending interactions.
 */
export function isIdleCandidate(session, {
  days,
  now = Date.now(),
  favorites = new Set(),
  currentId,
  protectedIds = new Set(),
} = {}) {
  if (!session || typeof session.sessionId !== 'string') return false;
  if (!Number.isInteger(days) || days < IDLE_MIN_DAYS || days > IDLE_MAX_DAYS) return false;
  if (favorites.has(session.sessionId)) return false;
  if (protectedIds.has(session.sessionId)) return false;
  if (currentId && session.sessionId === currentId) return false;
  if ((session.retainedBy?.mainView ?? 0) > 0) return false;
  if (session.running === true) return false;
  if ((session.runningSubagentCount ?? 0) > 0) return false;
  if (session.pendingInteraction != null) return false;
  if (session.activityUnknown === true) return false;
  const rawTime = session.updatedAt || session.createdAt;
  const time = typeof rawTime === 'number' ? rawTime : Date.parse(rawTime ?? '');
  return Number.isFinite(time) && time > 0 && time <= now - days * DAY_MS;
}

export function filterIdleCandidates(sessions, options) {
  if (!Array.isArray(sessions)) return [];
  return sessions.filter((session) => isIdleCandidate(session, options));
}
