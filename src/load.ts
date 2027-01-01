// Trailing-load measures shared by the weekly planner (src/cli.ts) and the
// season forecast (src/forecast.ts), so both judge a week the same way.
import { addLocalDays } from "./dates.js";
import type { Activity, WellnessEntry } from "./types.js";

// Whole weeks from `today` until `raceDate`, rounded up (a partial week counts).
export function weeksUntil(today: string, raceDate: string): number {
  const dayMs = 24 * 60 * 60 * 1000;
  const diff = new Date(raceDate + "T00:00:00").getTime() - new Date(today + "T00:00:00").getTime();
  return Math.ceil(diff / (7 * dayMs));
}

// CTL ramp = (newest - oldest) / oldest * 100 over the populated wellness days.
// Entries with ctl <= 0 are dropped first — Intervals.icu may return today's
// entry zeroed before activities sync, and using it as the newest endpoint would
// report a spurious ~-100% ramp. Needs at least two real datapoints; returns
// undefined otherwise (new athlete, gap in syncing, or only today present).
export function computeWeeklyRampPct(range: WellnessEntry[]): number | undefined {
  const populated = range.filter((e) => e.ctl > 0).sort((a, b) => a.date.localeCompare(b.date));
  if (populated.length < 2) return undefined;
  const oldest = populated[0];
  const newest = populated[populated.length - 1];
  return ((newest.ctl - oldest.ctl) / oldest.ctl) * 100;
}

// Average weekly ride hours over the 14 days before `today` — the input to a
// block's bike_floor_hours. Today is left out: a Monday-morning run would
// otherwise count a day that has barely started.
export function recentRideHours(
  activities: Pick<Activity, "type" | "start_date_local" | "moving_time">[],
  today: string,
): number {
  const start = addLocalDays(today, -14);
  const seconds = activities
    .filter((a) => /ride/i.test(a.type))
    .filter((a) => {
      const d = a.start_date_local.slice(0, 10);
      return d >= start && d < today;
    })
    .reduce((sum, a) => sum + (a.moving_time ?? 0), 0);
  return seconds / 3600 / 2;
}
