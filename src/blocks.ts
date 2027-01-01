import { addLocalDays } from "./dates.js";
import type { Config, HardZone, IntervalsEvent, PlannedWorkout, TrainingBlock } from "./types.js";

// Season layer. The weekly planner decides *how hard this week* from TSB and
// readiness; blocks decide *what this stretch of the season is for* — a
// date-ranged focus that switches on and off by itself instead of living as a
// hand-edited config value with a "revisit around <date>" comment.

// CTL is a 42-day exponentially weighted average of daily TSS, so one week
// moves it this fraction of the way toward the week's average daily load.
export const CTL_WEEK_RESPONSE = 1 - Math.exp(-7 / 42);

// The block covering `date` (inclusive on both ends). Blocks are validated as
// non-overlapping at load time, so at most one matches.
export function activeBlock(
  date: string,
  blocks: TrainingBlock[] | undefined,
): TrainingBlock | undefined {
  return (blocks ?? []).find((b) => date >= b.start_date && date <= b.end_date);
}

// A block that sets hard_zone_focus (null included — "no focus this block")
// overrides scheduling.hard_zone_focus; one that leaves it out inherits it.
export function hardZoneFocusOn(date: string, config: Config): HardZone | null {
  const block = activeBlock(date, config.blocks);
  if (block && block.hard_zone_focus !== undefined) return block.hard_zone_focus;
  return config.scheduling.hard_zone_focus;
}

// Strength sessions a normal week asks for: the active block's weight_sessions
// when it sets one, else scheduling.weight_sessions. Taper and fatigue caps are
// applied on top by the scheduler.
export function weightSessionsOn(date: string, config: Config): number {
  return activeBlock(date, config.blocks)?.weight_sessions ?? config.scheduling.weight_sessions;
}

// Whether recent riding has earned the week's second lift. A block's
// bike_floor_hours ranks ride time above that lift: when the trailing average
// is under the floor the week gets one strength session. Abstains (open) when the block sets no floor or the caller has
// no ride history to judge by.
export function secondLiftGate(
  date: string,
  config: Config,
  recentRideHours: number | undefined,
): { open: boolean; floorHours?: number } {
  const floorHours = activeBlock(date, config.blocks)?.bike_floor_hours;
  if (floorHours === undefined) return { open: true };
  return { open: recentRideHours === undefined || recentRideHours >= floorHours, floorHours };
}

// 1-based week of the block that `date` falls in, and the block's total weeks.
export function blockWeek(date: string, block: TrainingBlock): { week: number; of: number } {
  const days = (a: string, b: string): number =>
    Math.round((new Date(b).getTime() - new Date(a).getTime()) / 86_400_000);
  return {
    week: Math.floor(days(block.start_date, date) / 7) + 1,
    of: Math.ceil((days(block.start_date, block.end_date) + 1) / 7),
  };
}

// CTL a week from now if `weeklyTss` is what gets ridden.
export function projectCtl(ctl: number, weeklyTss: number): number {
  return ctl + CTL_WEEK_RESPONSE * (weeklyTss / 7 - ctl);
}

// Weekly TSS that lands end-of-week CTL on `floor`, capped at the load the
// ramp guard would allow — climbing back after a break still respects
// max_weekly_ramp_pct rather than prescribing a crash rebuild. This is the
// week's total, not a top-up: callers compare it against their planned week.
// With CTL 0 (no wellness data at all) the ramp cap is 0 too, so the floor
// abstains rather than prescribe load from nothing.
export function floorTargetTss(ctl: number, floor: number, maxRampPct: number): number {
  const reachFloor = ctl + (floor - ctl) / CTL_WEEK_RESPONSE;
  const rampCap = ctl * (1 + maxRampPct / 100 / CTL_WEEK_RESPONSE);
  return Math.max(0, Math.round(7 * Math.min(reachFloor, rampCap)));
}

// Planned TSS the week will carry: the generated workouts plus whatever
// already sits on the calendar inside the 7-day window (a hand-added ride
// counts toward the floor as much as a generated one).
export function windowTss(
  planned: PlannedWorkout[],
  existing: IntervalsEvent[],
  startDate: string,
  days = 7,
): number {
  const end = new Date(startDate);
  end.setUTCDate(end.getUTCDate() + days - 1);
  const endStr = end.toISOString().slice(0, 10);
  const existingTss = existing
    .filter((e) => {
      const d = e.start_date_local.slice(0, 10);
      return d >= startDate && d <= endStr && e.category !== "HOLIDAY";
    })
    .reduce((s, e) => s + (e.icu_training_load ?? 0), 0);
  return planned.reduce((s, w) => s + (w.load ?? 0), 0) + existingTss;
}

// Weeks per ladder rung. Two weeks on a rung is enough to complete it a couple
// of times before it grows; one would outrun the ~6-week adaptation horizon of
// a 10-12 week block by its midpoint.
export const WEEKS_PER_STEP = 2;

// Where a block's progression counts from: its own start, or for a block with
// `progression: continue`, the start of the run of blocks it carries on from.
// Config validation guarantees the block before it is adjacent and progressing;
// a config built by hand without one throws rather than restarting the ladders.
function progressionAnchor(block: TrainingBlock, blocks: TrainingBlock[] | undefined): string {
  let first = block;
  while (first.progression === "continue") {
    const { name, start_date } = first;
    const prev = (blocks ?? []).find((b) => addLocalDays(b.end_date, 1) === start_date);
    if (!prev?.progression) {
      throw new Error(`block "${name}" has progression: continue but nothing to continue from`);
    }
    first = prev;
  }
  return first.start_date;
}

// Progression step for the week starting `date`: 0 outside a block that sets
// `progression`, otherwise one step per WEEKS_PER_STEP weeks since its anchor.
// Time-based on purpose — the planner keeps no state between weeks, and the
// guards already own "this week is too much". A back-off week (fatigue tier,
// suppressed readiness, ramp guard) drops one step so a tired week repeats the
// previous rung instead of attempting a new one.
// The whole planning week takes the step (and block membership) of its first
// day: a week straddling a block edge is judged by where it starts. Block
// dates that fall on week boundaries avoid the ambiguity.
export function progressionStep(date: string, config: Config, backOff = false): number {
  const block = activeBlock(date, config.blocks);
  if (!block?.progression) return 0;
  const start_date = progressionAnchor(block, config.blocks);
  const step = Math.floor((blockWeek(date, { ...block, start_date }).week - 1) / WEEKS_PER_STEP);
  return Math.max(0, backOff ? step - 1 : step);
}

// The weekly long ride at `step`: +15 min per step from load_targets.long_minutes,
// capped at long_max_minutes (which defaults to long_minutes — no growth).
export function longRideMinutes(step: number, config: Config): number {
  const lt = config.load_targets;
  return Math.min(lt.long_max_minutes, lt.long_minutes + 15 * step);
}
