/**
 * The one place the daily YouTube unit budget is read. The worker, the route handlers,
 * the admin area (via DEFAULT_BUDGETS in ./sync) and the admin meter all use these.
 *
 * ENCORE_UNITS_BUDGET (optional, .env.local): whole units per Pacific quota day that this
 * app lets itself spend from Google's 10,000. Default 9,000. Read when this module first
 * loads, so import it from server code (in a client bundle it is always the default).
 */

export const DEFAULT_UNITS_BUDGET = 9000;
/** Google's default daily pool; a budget above it is a typo. */
export const GOOGLE_DAILY_UNITS = 10_000;

export function parseUnitsBudget(raw: string | undefined): number {
  const s = raw?.trim();
  if (!s) return DEFAULT_UNITS_BUDGET;
  const n = Number(s);
  if (!/^\d+$/.test(s) || n < 100 || n > GOOGLE_DAILY_UNITS)
    throw new Error(
      `Invalid ENCORE_UNITS_BUDGET: expected a whole number from 100 to ${GOOGLE_DAILY_UNITS}. See .env.example.`,
    );
  return n;
}

/** Daily unit budget for everything this app does (worker, routes, admin). */
export const DAILY_UNITS_BUDGET: number = parseUnitsBudget(process.env.ENCORE_UNITS_BUDGET);

/**
 * The guest-facing routes stop at this day total, so the worker and admin imports always
 * keep headroom: 6,000 of the default 9,000 (two thirds of a lower budget).
 */
export function routeUnitsStop(budget: number): number {
  return Math.min(6000, Math.floor((budget * 2) / 3));
}
export const ROUTE_UNITS_STOP: number = routeUnitsStop(DAILY_UNITS_BUDGET);

/** Live search stops at this many of Google's 100 searches a day. */
export const SEARCH_BUCKET_STOP = 90;
