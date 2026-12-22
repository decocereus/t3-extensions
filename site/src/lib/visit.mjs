import { v7 as uuidv7 } from "uuid";

// PostHog session aggregation requires UUIDv7 and a session under 24 hours.
/**
 * @param {{id: string, start: number, last: number} | null | undefined} previous
 * @param {number} now
 */
export function currentVisit(previous, now) {
  if (
    previous?.id &&
    now >= previous.last &&
    now - previous.last < 30 * 60 * 1000 &&
    now - previous.start < 24 * 60 * 60 * 1000
  ) {
    return { ...previous, last: now };
  }
  return { id: uuidv7({ msecs: now }), start: now, last: now };
}
