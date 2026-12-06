import { AlertEvent } from '../types';

export const DEFAULT_ALERT_HISTORY_LIMIT = 80;

export function appendAlertHistory(
  previous: AlertEvent[],
  nextAlert: AlertEvent,
  limit: number = DEFAULT_ALERT_HISTORY_LIMIT,
): AlertEvent[] {
  const safePrev = Array.isArray(previous) ? previous : [];
  if (!nextAlert || !nextAlert.id) {
    return safePrev;
  }
  const deduplicated = safePrev.filter((item) => item && item.id !== nextAlert.id);
  const maxItems = Math.max(1, Math.round(limit));
  return [nextAlert, ...deduplicated].slice(0, maxItems);
}
