import { config as loadEnv } from "dotenv";
loadEnv({ quiet: true });
import { loadConfig } from "./config.js";
import { IntervalsClient } from "./intervals.js";
import {
  schedule,
  classifyFatigue,
  effectiveFatigue,
  rampGuardTriggered,
  PRIORITY_LABELS,
  isYoga,
} from "./scheduler.js";
import {
  computeReadiness,
  readinessActivityLookbackDays,
  readinessLookbackDays,
  type ReadinessSignal,
} from "./readiness.js";
import { todayLocal, addLocalDays } from "./dates.js";
import { computeDistribution, POLARIZED_TARGETS, ZONES, zoneLabel } from "./zones.js";
import { structuredWorkoutFor } from "./workout.js";
import { latestEftp, renderTargets, syncFtp } from "./ftp.js";
import { ageOn, fuelNoteEvents, latestWeightKg } from "./fueling.js";
import type { Sex } from "./fueling.js";
import { ATHLETE_FILE, isCompleteProfile, loadLocalAthlete, mergeAthlete } from "./athlete.js";
import { holidayDatesInWindow } from "./holidays.js";
import { computeWeeklyRampPct, recentRideHours, weeksUntil } from "./load.js";
import {
  forecastSeason,
  formatForecast,
  FORECAST_DEFAULT_WEEKS,
  FORECAST_MAX_WEEKS,
  nextMonday,
} from "./forecast.js";
import {
  activeBlock,
  blockWeek,
  hardZoneFocusOn,
  progressionStep,
  projectCtl,
  secondLiftGate,
  weightSessionsOn,
  windowTss,
} from "./blocks.js";
import type { AthleteProfile } from "./intervals.js";
import type {
  Activity,
  Config,
  PlannedWorkout,
  IntervalsEvent,
  WellnessEntry,
  WorkoutType,
  TrainingLoad,
} from "./types.js";

export { computeWeeklyRampPct, recentRideHours, weeksUntil };

// Earliest future A-priority race date (YYYY-MM-DD) from calendar events, else
// the configured race_date fallback, else undefined when no race is known.
export function resolveRaceDate(
  events: IntervalsEvent[],
  today: string,
  raceDateFallback: string | null,
): string | undefined {
  const races = events
    .filter((e) => e.category === "RACE_A")
    .map((e) => e.start_date_local.slice(0, 10))
    .filter((d) => d >= today)
    .sort();
  if (races.length > 0) return races[0];
  if (raceDateFallback && raceDateFallback.slice(0, 10) >= today) {
    return raceDateFallback.slice(0, 10);
  }
  return undefined;
}

// Training load for planning decisions. Intervals.icu recomputes *today's*
// wellness entry throughout the day as activities and planned loads sync, so its
// CTL/ATL/TSB jitter until the day settles — reading it can flip the fatigue
// tier (e.g. across tsb_fresh) on sync timing alone, not on any real change.
// Prefer the most recent *fully-settled* day (strictly before `today`) so the
// tier decision is stable across the sync window. Fall back to today's
// provisional entry only when no earlier day has populated data (new athlete or
// a sync gap), and to zeros when nothing is populated at all.
export function latestTrainingLoad(range: WellnessEntry[], today: string): TrainingLoad {
  const populated = range.filter((e) => e.ctl > 0).sort((a, b) => a.date.localeCompare(b.date));
  const settled = populated.filter((e) => e.date < today);
  const pick = settled[settled.length - 1] ?? populated[populated.length - 1];
  if (!pick) return { ctl: 0, atl: 0, tsb: 0 };
  return { ctl: pick.ctl, atl: pick.atl, tsb: pick.tsb };
}

export type Command = "plan" | "status" | "check" | "forecast";

interface ParsedArgs {
  command: Command;
  apply: boolean;
  json: boolean;
  weeks?: number; // forecast only
}

const VALID_COMMANDS: Command[] = ["plan", "status", "check", "forecast"];
// --dry-run is the default and accepted only so old invocations keep working.
const VALID_FLAGS = ["--apply", "--dry-run", "--json"];

// Every write command in this repo previews by default and writes only with
// --apply, so a forgotten or mistyped flag can never touch the calendar.
export function parseArgs(args: string[]): ParsedArgs {
  if (args.length === 0) {
    throw new Error(
      "No command provided. Usage: intervals-icu-planner <plan|status|check|forecast>",
    );
  }

  const command = args[0] as Command;
  if (!VALID_COMMANDS.includes(command)) {
    throw new Error(
      `Unknown command: ${command}. Usage: intervals-icu-planner <plan|status|check|forecast>`,
    );
  }

  if (command === "forecast") return parseForecastArgs(args.slice(1));

  const flags = args.slice(1);
  const unknown = flags.find((f) => !VALID_FLAGS.includes(f));
  if (unknown) throw new Error(`Unknown flag: ${unknown}. Valid: ${VALID_FLAGS.join(", ")}`);
  const apply = flags.includes("--apply");
  if (apply && flags.includes("--dry-run")) {
    throw new Error("--apply and --dry-run are mutually exclusive");
  }
  return { command, apply, json: flags.includes("--json") };
}

// The forecast never writes, so it takes no --apply: accepting one would suggest
// the weeks it prints had been pushed.
function parseForecastArgs(flags: string[]): ParsedArgs {
  let weeks = FORECAST_DEFAULT_WEEKS;
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] !== "--weeks") {
      throw new Error(`Unknown flag: ${flags[i]}. forecast is read-only and takes only --weeks N`);
    }
    weeks = Number(flags[++i]);
    if (!Number.isInteger(weeks) || weeks < 1 || weeks > FORECAST_MAX_WEEKS) {
      throw new Error(`--weeks must be a whole number from 1 to ${FORECAST_MAX_WEEKS}`);
    }
  }
  return { command: "forecast", apply: false, json: false, weeks };
}

// One-line season summary: the active block, its week, its zone focus, and —
// when it defends a CTL floor — where CTL stands against it. `weekTss` is the
// planned week (plan command) so the line can show the projected end-of-week
// CTL; status passes none and shows the current value only.
export function formatBlock(today: string, config: Config, ctl: number, weekTss?: number): string {
  const block = activeBlock(today, config.blocks);
  if (!block) {
    const next = (config.blocks ?? []).find((b) => b.start_date > today);
    return next ? `none — next: ${next.name} from ${next.start_date}` : "none";
  }
  const { week, of } = blockWeek(today, block);
  const parts = [`${block.name} (week ${week} of ${of}, ends ${block.end_date})`];
  const focus = hardZoneFocusOn(today, config);
  if (focus) {
    const second = block.secondary_zone
      ? ` + ${zoneLabel(block.secondary_zone)} on fresh weeks`
      : "";
    parts.push(`${zoneLabel(focus)} focus${second}`);
  }
  // The calendar step, before any back-off week drops it by one.
  if (block.progression) parts.push(`progression step ${progressionStep(today, config)}`);
  if (block.ctl_floor !== undefined) {
    const now = `CTL ${ctl.toFixed(1)} vs floor ${block.ctl_floor}`;
    parts.push(
      weekTss === undefined
        ? now
        : `${now}, ${projectCtl(ctl, weekTss).toFixed(1)} projected after this week`,
    );
  }
  return parts.join(" — ");
}

function requireEnv(name: string): string {
  const val = process.env[name];
  if (!val) throw new Error(`Missing environment variable: ${name}`);
  return val;
}

// Start of the activity fetch: the 28-day window the zone distribution, eFTP
// and completed-day checks use, widened when the readiness ventilation signal
// needs a longer ride history. One fetch serves both; `sinceDate` slices the
// 28-day consumers back so their numbers don't change with the readiness config.
function activityHistoryStart(today: string, lookbackStr: string, config: Config): string {
  const ventStart = addLocalDays(today, -readinessActivityLookbackDays(config));
  return ventStart < lookbackStr ? ventStart : lookbackStr;
}

function sinceDate(activities: Activity[], start: string): Activity[] {
  return activities.filter((a) => a.start_date_local.slice(0, 10) >= start);
}

// One-line readiness summary for the status dashboard. "n/a" when there isn't
// enough HRV/RHR/step history to judge, so the line is never silently misleading.
export function formatReadiness(r: ReadinessSignal): string {
  if (r.status === "suppressed") {
    return `suppressed — ${r.reason} (planner downgrades the week one tier)`;
  }
  if (r.status === "normal") {
    // Surface each signal even when it isn't firing: a trend toward a threshold
    // is exactly the context TSB alone can't show, and an absent value means
    // that signal isn't reaching the guard at all.
    const bits: string[] = [];
    if (r.hrvDeviationSd !== undefined) {
      bits.push(`HRV ${r.hrvDeviationSd >= 0 ? "+" : ""}${r.hrvDeviationSd.toFixed(1)}σ`);
    }
    if (r.rhrDeltaBpm !== undefined) {
      const delta = Math.round(r.rhrDeltaBpm);
      bits.push(`resting HR ${delta >= 0 ? "+" : ""}${delta} bpm`);
    }
    if (r.highStepDays !== undefined) bits.push(`${r.highStepDays} high-step days in window`);
    if (r.ventDeltaPct !== undefined) {
      const delta = Math.round(r.ventDeltaPct);
      bits.push(`vent efficiency ${delta >= 0 ? "+" : ""}${delta}%`);
    }
    return bits.length > 0 ? `normal (${bits.join(", ")})` : "normal";
  }
  return "n/a (insufficient HRV/resting-HR/step/ventilation history)";
}

export function formatPlan(workouts: PlannedWorkout[]): string {
  const lines = workouts.map((w) => {
    const day = new Date(w.date + "T00:00:00").toLocaleDateString("en-US", {
      weekday: "short",
    });
    const icon =
      w.type === "rest"
        ? "  "
        : w.type === "weights"
          ? "WT"
          : w.type === "sweet_spot"
            ? "SS"
            : w.type === "travel"
              ? "XT"
              : w.type === "yoga"
                ? "YG"
                : "CY";
    const zoneTag = w.targetZone ? ` (${zoneLabel(w.targetZone)})` : "";
    const priorityTag = typeof w.priority === "number" ? `P${w.priority}` : "  ";
    const loadTag =
      typeof w.load === "number"
        ? `  ·  ${w.load} TSS${w.durationMin ? ` / ${w.durationMin}min` : ""}`
        : typeof w.durationMin === "number"
          ? `  ·  ${w.durationMin}min`
          : "";
    return `${w.date} (${day})  [${icon}] ${priorityTag}  ${w.name}  — ${w.intensity}${zoneTag}${loadTag}`;
  });
  return lines.join("\n");
}

export const PRIORITY_NOTE_NAME = "Week priorities";

// One calendar NOTE listing the week's sessions in cutting order, so what to
// drop when the week runs short is decided on Monday rather than on the day.
// Lands on the first planned session's date (a day that is already taken, so
// the note never locks an open one). Empty when the plan carries no priorities
// or the window already holds the note — a NOTE doesn't lock its day, so
// nothing else stops a re-run from stacking a duplicate.
export function buildPriorityNote(
  planned: PlannedWorkout[],
  existing: IntervalsEvent[],
): IntervalsEvent[] {
  const ranked = planned
    .filter((w) => typeof w.priority === "number")
    .sort((a, b) => a.priority! - b.priority! || a.date.localeCompare(b.date));
  if (ranked.length === 0) return [];
  const first = [...ranked].sort((a, b) => a.date.localeCompare(b.date))[0].date;
  const noted = existing.some(
    (e) =>
      e.category === "NOTE" &&
      e.name === PRIORITY_NOTE_NAME &&
      e.start_date_local.slice(0, 10) >= first,
  );
  if (noted) return [];
  const day = (d: string): string =>
    new Date(d + "T00:00:00").toLocaleDateString("en-US", { weekday: "short" });
  const lines = ranked.map(
    (w) => `${w.priority}. ${day(w.date)} — ${w.name} (${PRIORITY_LABELS[w.priority!]})`,
  );
  return [
    {
      start_date_local: `${first}T00:00:00`,
      name: PRIORITY_NOTE_NAME,
      category: "NOTE",
      description: [
        "If the week runs short, drop sessions from the bottom of this list and keep the top.",
        "Shorten a lift by cutting sets and accessories, never the load.",
        "Covers the sessions planned in this run; anything already on the calendar is not listed.",
        "",
        ...lines,
      ].join("\n"),
    },
  ];
}

// Sum of planned TSS across a week's workouts — shown under the plan so the
// weekly load budget is visible at a glance.
export function weeklyPlannedTss(workouts: PlannedWorkout[]): number {
  return workouts.reduce((sum, w) => sum + (w.load ?? 0), 0);
}

// Keyed by WorkoutType so adding a new variant is a compile error until the
// mapping is updated.
const WORKOUT_TYPE_TO_EVENT_TYPE: Record<WorkoutType, string> = {
  cycling: "Ride",
  sweet_spot: "Ride",
  weights: "WeightTraining",
  rest: "Note",
  travel: "Workout", // generic activity type — a holiday placeholder is not a ride
  yoga: "Yoga",
};

export function workoutToEvent(w: PlannedWorkout): IntervalsEvent {
  // When the workout has a deterministic structure, write it as an Intervals.icu
  // plain-text workout so the calendar shows target power (from FTP) / HR (from
  // stored HR zones); otherwise fall back to the prose description.
  const structured = structuredWorkoutFor(w);
  const event: IntervalsEvent = {
    // Intervals.icu's event API rejects a bare YYYY-MM-DD with a 422
    // ("could not be parsed at index 10") — it needs a time component.
    start_date_local: `${w.date}T00:00:00`,
    name: w.name,
    category: w.type === "rest" ? "NOTE" : "WORKOUT",
    type: WORKOUT_TYPE_TO_EVENT_TYPE[w.type],
    description: structured ? structured.text : w.description,
  };
  // Planned-load targets: shown on the calendar and folded into planned CTL/ATL.
  // A structured workout's step durations are the source of truth for its
  // duration; recompute moving_time (and TSS from IF) so the three stay
  // consistent with what the athlete will actually ride. For a single-effort
  // structured workout we use the IF the steps actually encode (rounded to the
  // whole percent written into the step), so the submitted TSS matches what
  // Intervals.icu re-computes from the step power rather than the raw plan IF.
  const durationMin = structured ? structured.minutes : w.durationMin;
  const effectiveIf = structured?.intensityFactor ?? w.intensityFactor;
  if (typeof durationMin === "number") event.moving_time = Math.round(durationMin * 60);
  if (structured && typeof durationMin === "number" && typeof effectiveIf === "number") {
    event.icu_training_load = Math.round((durationMin / 60) * effectiveIf ** 2 * 100);
  } else if (typeof w.load === "number") {
    event.icu_training_load = w.load;
  }
  if (typeof effectiveIf === "number") event.icu_intensity = effectiveIf;
  return event;
}

export interface PushResult {
  created: string[];
  failed: { date: string; name: string; error: string }[];
}

// Push every non-rest workout, recording outcomes instead of aborting on the
// first failure. Re-running re-creates a fully-failed day (it stays empty and
// gets re-planned). CAVEAT — stacked days: when the scheduler co-locates two
// sessions on one day (e.g. hard ride + weights) and one lands while the other
// fails, the created event now locks that day, so the failed session is NOT
// regenerated on re-run. It has to be re-added by hand (see push-week).
export async function pushPlan(
  intervals: { createEvent: (e: IntervalsEvent) => Promise<unknown> },
  planned: PlannedWorkout[],
  log: (msg: string) => void = console.log,
): Promise<PushResult> {
  const created: string[] = [];
  const failed: PushResult["failed"] = [];
  for (const w of planned) {
    if (w.type === "rest") continue; // don't push rest days
    try {
      await intervals.createEvent(workoutToEvent(w));
      created.push(`${w.date} — ${w.name}`);
      log(`  Created: ${w.date} — ${w.name}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      failed.push({ date: w.date, name: w.name, error: msg });
      log(`  FAILED:  ${w.date} — ${w.name} — ${msg}`);
    }
  }
  return { created, failed };
}

// Daily fuelling notes for the planned week.
//
// Returns [] rather than throwing when an input is missing: a fuelling note is
// an accessory to the week, and a missing weigh-in must never take down the
// plan push that the Monday automation depends on. The reason is logged so a
// silently-absent note is still diagnosable.
export function buildFuelNotes(
  config: Config,
  planned: PlannedWorkout[],
  wellnessRange: WellnessEntry[],
  athlete: AthleteProfile | null,
  ftp: number | null,
  opts: { today: string; existing: IntervalsEvent[] },
  log: (msg: string) => void = console.log,
): IntervalsEvent[] {
  const cfg = config.fueling;
  if (!cfg.enabled) return [];

  const weightKg = latestWeightKg(wellnessRange);
  const heightCm = athlete?.heightCm ?? null;
  const dob = athlete?.dateOfBirth ?? null;
  // Normalized on the way in by both sources, but the profile endpoint can
  // return anything, so anything other than M/F is treated as absent rather
  // than silently costed as male.
  const raw = athlete?.sex?.toUpperCase();
  const sex: Sex | null = raw === "M" || raw === "F" ? raw : null;
  const source = `${ATHLETE_FILE} or the Intervals.icu profile`;
  const missing: string[] = [];
  if (weightKg === null) missing.push("no logged weight in the wellness window");
  if (heightCm === null) missing.push(`no height in ${source}`);
  if (dob === null) missing.push(`no date of birth in ${source}`);
  if (sex === null) missing.push(`no sex in ${source}`);
  if (ftp === null || ftp <= 0) missing.push("no FTP in the Ride sport settings");
  if (
    missing.length > 0 ||
    weightKg === null ||
    heightCm === null ||
    dob === null ||
    !sex ||
    !ftp
  ) {
    log(`Fuelling: skipped — ${missing.join("; ")}`);
    return [];
  }

  const notes = fuelNoteEvents(
    planned,
    { weightKg, heightCm, ageYears: ageOn(dob, opts.today), sex, ftp },
    cfg,
  );
  // A NOTE doesn't lock its day the way a workout does, so re-running `plan`
  // would stack duplicates without this.
  const alreadyNoted = new Set(
    opts.existing
      .filter((e) => e.category === "NOTE" && e.name.startsWith("Fuel "))
      .map((e) => e.start_date_local.slice(0, 10)),
  );
  return notes.filter((n) => !alreadyNoted.has(n.start_date_local.slice(0, 10)));
}

// Push the fuelling notes, recording rather than throwing on failure: the
// week's workouts have already landed by this point and a failed note must not
// mark the whole run as failed.
export async function pushFuelNotes(
  intervals: { createEvent: (e: IntervalsEvent) => Promise<unknown> },
  notes: IntervalsEvent[],
  log: (msg: string) => void = console.log,
): Promise<{ created: number; failed: number }> {
  let created = 0;
  let failed = 0;
  for (const note of notes) {
    try {
      await intervals.createEvent(note);
      created++;
    } catch (err) {
      failed++;
      const msg = err instanceof Error ? err.message : String(err);
      log(`  FAILED:  ${note.start_date_local.slice(0, 10)} — fuelling note — ${msg}`);
    }
  }
  if (created > 0) log(`  Created: ${created} fuelling note(s).`);
  return { created, failed };
}

// The slice of IntervalsClient the commands use. Commands take this rather than
// the concrete client so tests can drive them end to end with a fake.
export type PlannerClient = Pick<
  IntervalsClient,
  | "getEvents"
  | "getActivities"
  | "getTrainingLoadRange"
  | "getTrainingLoad"
  | "getRideSportSettings"
  | "updateSportSettings"
  | "getAthlete"
  | "createEvent"
>;

// Shared by every command: `today` is injected so a run is reproducible, and
// all output goes through `log` so tests can assert on it.
export interface CommandOptions {
  today: string;
  log?: (msg: string) => void;
}

export async function runCheck(intervals: PlannerClient, opts: CommandOptions): Promise<number> {
  const { today } = opts;
  const log = opts.log ?? console.log;
  let failures = 0;
  const step = async (label: string, fn: () => Promise<unknown>): Promise<void> => {
    try {
      await fn();
      log(`  ok    ${label}`);
    } catch (err) {
      failures++;
      const msg = err instanceof Error ? err.message : String(err);
      log(`  FAIL  ${label} — ${msg}`);
    }
  };

  log("=== Pre-flight check ===");
  await step("Intervals.icu wellness fetch", () => intervals.getTrainingLoad(today));
  await step("Intervals.icu ride sport-settings", () => intervals.getRideSportSettings());
  log(failures === 0 ? "All checks passed." : `${failures} check(s) failed.`);
  return failures === 0 ? 0 : 1;
}

export async function runStatus(
  intervals: PlannerClient,
  config: Config,
  opts: CommandOptions & { json: boolean },
): Promise<void> {
  const { today, json } = opts;
  const log = opts.log ?? console.log;
  const lookbackStr = addLocalDays(today, -28);
  const weekAgoStr = addLocalDays(today, -7);
  // Fetch the wider readiness window so status shows the same readiness state
  // the planner will act on; the ramp is still a trailing-7-day measure.
  const wellnessStr = addLocalDays(today, -readinessLookbackDays(config));

  const [activityHistory, wellnessRange, rideSettings] = await Promise.all([
    intervals.getActivities(activityHistoryStart(today, lookbackStr, config), today),
    intervals.getTrainingLoadRange(wellnessStr, today),
    intervals.getRideSportSettings(),
  ]);
  const activities = sinceDate(activityHistory, lookbackStr);
  const ftp = rideSettings?.ftp ?? null;
  const eftp = latestEftp(activities);
  const load = latestTrainingLoad(wellnessRange, today);
  const distribution = computeDistribution(activities);
  const rampRatePct = computeWeeklyRampPct(wellnessRange.filter((e) => e.date >= weekAgoStr));
  const readiness = computeReadiness(wellnessRange, config, activityHistory);

  if (json) {
    const deficits = Object.fromEntries(
      ZONES.map((z) => [z, POLARIZED_TARGETS[z] - distribution[z]]),
    );
    const out = {
      training_load: load,
      icu_ftp: ftp,
      icu_eftp: eftp ?? null,
      readiness,
      block: activeBlock(today, config.blocks) ?? null,
      zones: { distribution, targets: POLARIZED_TARGETS, deficits },
      ramp: {
        weekly_pct: rampRatePct ?? null,
        threshold_pct: config.scheduling.max_weekly_ramp_pct,
        exceeds: rampGuardTriggered(rampRatePct, config),
      },
    };
    log(JSON.stringify(out, null, 2));
    return;
  }

  log("=== Training Status ===");
  log(`CTL (Fitness):  ${load.ctl}`);
  log(`ATL (Fatigue):  ${load.atl}`);
  log(`TSB (Form):     ${load.tsb}`);
  log(`Readiness:      ${formatReadiness(readiness)}`);
  log(`Block:          ${formatBlock(today, config, load.ctl)}`);
  log("");
  log(`FTP:    ${ftp !== null ? `${ftp}W` : "not set"}  (Intervals.icu)`);
  log(
    `eFTP:   ${eftp !== undefined ? `${Math.round(eftp)}W` : "n/a"}  (rolling estimate${config.ftp_sync.enabled ? "; plan auto-applies" : ""})`,
  );
}

// The season ahead, week by week, at full and realistic completion. Read-only:
// the client type has no write methods, and FTP sync is not run.
export async function runForecast(
  intervals: Pick<PlannerClient, "getEvents" | "getActivities" | "getTrainingLoadRange">,
  config: Config,
  opts: CommandOptions & { weeks: number },
): Promise<void> {
  const { today, weeks } = opts;
  const log = opts.log ?? console.log;
  const lookbackStr = addLocalDays(today, -28);
  const endStr = addLocalDays(nextMonday(today), weeks * 7 - 1);
  // One events fetch covers the holiday lookback, the horizon and (for the
  // taper) any A race up to a year out.
  const [events, activities, wellness] = await Promise.all([
    intervals.getEvents(
      addLocalDays(today, -config.holidays.lookback_days),
      [endStr, addLocalDays(today, 364)].sort()[1],
    ),
    intervals.getActivities(lookbackStr, today),
    intervals.getTrainingLoadRange(lookbackStr, today),
  ]);
  const input = {
    today,
    weeks,
    config,
    events,
    activities,
    wellness,
    zoneDistribution: computeDistribution(activities),
    raceDate: resolveRaceDate(events, today, config.periodization.race_date),
  };
  log(formatForecast([1, 0.85].map((completion) => forecastSeason({ ...input, completion }))));
}

// Returns the process exit code: 1 when any workout failed to push.
export async function runPlan(
  intervals: PlannerClient,
  config: Config,
  opts: CommandOptions & {
    dryRun: boolean;
    // Read by the caller (main) so tests don't pick up the developer's own file.
    localAthlete: Partial<AthleteProfile> | null;
  },
): Promise<number> {
  const { today, dryRun, localAthlete } = opts;
  const log = opts.log ?? console.log;
  const endStr = addLocalDays(today, 6);
  const dayAfterStr = addLocalDays(today, 7);
  const raceHorizonStr = addLocalDays(today, 364);
  const lookbackStr = addLocalDays(today, -28);
  const weekAgoStr = addLocalDays(today, -7);
  // The readiness baseline needs ~a month of wellness, well past the 7 days the
  // ramp uses. Fetch the wider window once and slice the ramp back to 7 days.
  const wellnessStr = addLocalDays(today, -readinessLookbackDays(config));
  // Fetch events from just before the window too: a hard session yesterday
  // must block a hard placement today (back-to-back) and a strength session
  // within min_weight_gap_days must push this week's first one out. The
  // scheduler gives pre-window events a negative day index — they constrain
  // spacing without locking any window day or consuming weekly quotas.
  const eventLookbackStr = addLocalDays(
    today,
    -Math.max(1, config.scheduling.min_weight_gap_days - 1),
  );

  // Holiday detection needs its own, much deeper lookback: the events API
  // filters on *start* date only, so a holiday that began weeks ago and still
  // covers this week would be invisible to the planning-window fetch.
  const holidayLookbackStr = addLocalDays(today, -config.holidays.lookback_days);

  const [
    events,
    activityHistory,
    wellnessRange,
    raceEvents,
    rideSettings,
    holidayEvents,
    followingEvents,
    remoteAthlete,
  ] = await Promise.all([
    intervals.getEvents(eventLookbackStr, endStr),
    intervals.getActivities(activityHistoryStart(today, lookbackStr, config), today),
    intervals.getTrainingLoadRange(wellnessStr, today),
    intervals.getEvents(today, raceHorizonStr),
    intervals.getRideSportSettings(),
    config.holidays.enabled ? intervals.getEvents(holidayLookbackStr, endStr) : Promise.resolve([]),
    // The day after the window, fetched apart so nothing that reads `events`
    // sees an eighth day: only the yoga placement looks at it.
    config.yoga.enabled ? intervals.getEvents(dayAfterStr, dayAfterStr) : Promise.resolve([]),
    // The local profile covers this outright in the normal case. When it
    // doesn't, the account is asked — but a fuelling input must never take
    // down the plan push the Monday automation depends on, so a failure here
    // resolves to null and `buildFuelNotes` reports it as a missing input.
    config.fueling.enabled && !isCompleteProfile(localAthlete)
      ? intervals.getAthlete().catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          log(`Fuelling: could not read the Intervals.icu profile — ${msg}`);
          return null;
        })
      : Promise.resolve(null),
  ]);
  const activities = sinceDate(activityHistory, lookbackStr);
  const athlete = mergeAthlete(localAthlete, remoteAthlete);
  const load = latestTrainingLoad(wellnessRange, today);

  // eFTP sync before planning: the applied FTP is what Intervals.icu will
  // resolve this week's `% FTP` steps against, and what prose watt/HR
  // placeholders render with. Dry runs preview the update without writing.
  const renderValues = await syncFtp(intervals, rideSettings, activities, config.ftp_sync, {
    dryRun,
    log,
  });

  const zoneDistribution = computeDistribution(activities);
  // Ramp is a trailing-7-day measure, so slice the wider readiness window back
  // down — computeWeeklyRampPct compares the range's endpoints.
  const rampRatePct = computeWeeklyRampPct(wellnessRange.filter((e) => e.date >= weekAgoStr));
  const readiness = computeReadiness(wellnessRange, config, activityHistory);
  // Activities already logged inside the planning window (typically today) lock
  // their day so the planner doesn't schedule on top of a completed session.
  const completedDates = [
    ...new Set(
      activities
        // Yoga done this morning leaves the day open: it is an add-on, not
        // the day's session (see isYoga in src/scheduler.ts).
        .filter((a) => !isYoga(a))
        .map((a) => a.start_date_local.slice(0, 10))
        .filter((d) => d >= today && d <= endStr),
    ),
  ];
  const completedYogaDates = activities
    .filter(isYoga)
    .map((a) => a.start_date_local.slice(0, 10))
    .filter((d) => d >= today && d <= endStr);

  const raceDate = resolveRaceDate(raceEvents, today, config.periodization.race_date);
  const weeksToRace = raceDate ? weeksUntil(today, raceDate) : undefined;

  const holidaySet = holidayDatesInWindow(holidayEvents, today, endStr);
  const rideHours = recentRideHours(activities, today);

  const planned = schedule({
    startDate: today,
    existingEvents: events,
    trainingLoad: load,
    config,
    zoneDistribution,
    rampRatePct,
    completedDates,
    completedYogaDates,
    followingEvents,
    weeksToRace,
    readiness,
    holidayDates: [...holidaySet],
    recentRideHours: rideHours,
  }).map((w) => ({ ...w, description: renderTargets(w.description, renderValues) }));

  // Match the scheduler: suppressed readiness downgrades the displayed tier too,
  // so the status line never contradicts the plan it printed.
  const fatigue = effectiveFatigue(classifyFatigue(load.tsb, config), readiness);
  const fatigueLabel: Record<string, string> = {
    fresh: "fresh — scheduling hard rides",
    moderate: "moderate — mixed intensity",
    fatigued: "fatigued — cycling kept easy",
    very_fatigued: "very fatigued — dropped sweet-spot, reduced weights",
  };

  log("=== Weekly Plan ===");
  log(`TSB ${load.tsb.toFixed(1)} (${fatigueLabel[fatigue] ?? fatigue})`);
  log(`Block: ${formatBlock(today, config, load.ctl, windowTss(planned, events, today))}`);
  if (readiness.status === "suppressed") {
    log(`READINESS: ${readiness.reason} — week downgraded one fatigue tier`);
  }
  if (rampGuardTriggered(rampRatePct, config) && rampRatePct !== undefined) {
    log(
      `WARNING: CTL ramp +${rampRatePct.toFixed(1)}%/wk > ${config.scheduling.max_weekly_ramp_pct}% threshold — hard rides downgraded`,
    );
  }
  const liftGate = secondLiftGate(today, config, rideHours);
  // Only worth saying when the block asked for more than one lift to begin with.
  if (!liftGate.open && weightSessionsOn(today, config) > 1) {
    log(
      `BIKE FLOOR: ${rideHours.toFixed(1)} h/wk ridden over the last 14 days vs the block's ` +
        `${liftGate.floorHours} h floor — at most one strength session this week`,
    );
  }
  if (holidaySet.size > 0) {
    // Name only the holidays actually overlapping this week — the lookback
    // fetch also returns long-finished ones.
    const names = [
      ...new Set(
        holidayEvents
          .filter((e) => holidayDatesInWindow([e], today, endStr).size > 0)
          .map((e) => e.name),
      ),
    ].join(", ");
    log(
      `HOLIDAY: ${names} — ${holidaySet.size} day(s) this week ${
        config.holidays.mode === "placeholder"
          ? "get a cross-training placeholder"
          : "left unplanned"
      }`,
    );
  }
  log("");
  log(formatPlan(planned));
  log(`\nWeekly planned load: ${weeklyPlannedTss(planned)} TSS`);
  log("");

  // Daily fuelling notes. Built from the same `planned` week so the
  // prescription can't drift from the plan, and skipped entirely when the block
  // is off or its window has passed. Days that already carry a fuel note are
  // dropped so re-running `plan` is idempotent — unlike workouts, a NOTE
  // doesn't lock its day, so nothing else prevents a duplicate.
  const fuelNotes = buildFuelNotes(
    config,
    planned,
    wellnessRange,
    athlete,
    renderValues.ftp,
    { today, existing: events },
    log,
  );
  if (fuelNotes.length > 0) {
    log(`Fuelling: ${fuelNotes.length} daily note(s) — ${fuelNotes[0].name}`);
  }
  const priorityNote = buildPriorityNote(planned, events);

  if (dryRun) {
    log("(dry run — nothing pushed to Intervals.icu; re-run with --apply to push)");
    return 0;
  }

  log("Pushing to Intervals.icu...");
  const { created, failed } = await pushPlan(intervals, planned, log);
  await pushFuelNotes(intervals, fuelNotes, log);
  for (const note of priorityNote) {
    // An accessory to the week, like the fuel notes: a failure here must not
    // mark a run whose workouts all landed as failed.
    try {
      await intervals.createEvent(note);
      log(`  Created: ${note.name} note.`);
    } catch (err) {
      log(`  FAILED:  ${note.name} note — ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (failed.length === 0) {
    log(`Done. Created ${created.length} event(s).`);
  } else {
    log(
      `Created ${created.length}, failed ${failed.length}. ` +
        `Re-run to retry fully-failed days. A failed session on a day that ` +
        `partially landed won't regenerate — re-add it by hand (see push-week).`,
    );
    return 1;
  }
  return 0;
}

async function main() {
  const { command, apply, json, weeks } = parseArgs(process.argv.slice(2));
  const intervals = new IntervalsClient(requireEnv("INTERVALS_API_KEY"));
  const today = todayLocal();

  if (command === "check") {
    process.exit(await runCheck(intervals, { today }));
  }

  const config = await loadConfig("config.yaml");

  if (command === "status") {
    await runStatus(intervals, config, { today, json });
    return;
  }

  if (command === "forecast") {
    await runForecast(intervals, config, { today, weeks: weeks ?? FORECAST_DEFAULT_WEEKS });
    return;
  }

  // Read before the fan-out: whether the profile endpoint is called at all
  // depends on what the local file already supplies.
  const localAthlete = await loadLocalAthlete();
  process.exitCode = await runPlan(intervals, config, { today, dryRun: !apply, localAthlete });
}

// Only run main when executed directly (not when imported by tests)
const isMain =
  typeof process !== "undefined" &&
  process.argv[1] != null &&
  (process.argv[1].endsWith("/cli.js") || process.argv[1].endsWith("/cli.ts"));

if (isMain) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
