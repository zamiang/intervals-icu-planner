import type { Zone } from "./zones.js";
import type { ReadinessSignal } from "./readiness.js";

// --- Config ---

export interface WorkoutDefinition {
  name: string;
  duration_minutes: number;
  description: string;
}

export interface SchedulingConfig {
  tsb_fresh: number; // default 5
  tsb_fatigued: number; // default -10
  tsb_very_fatigued: number; // default -20 — below this, drop sweet-spot and reduce weights
  weight_sessions: number; // default 2
  weight_sessions_very_fatigued: number; // default 1 — weight sessions when TSB < tsb_very_fatigued
  weight_sessions_taper: number; // default 1 — weight sessions/week during the race taper
  min_weight_gap_days: number; // default 2
  max_weekly_ramp_pct: number; // default 7 — CTL ramp above this triggers an easy-bias guard
  hard_cycling_days: number; // default 1 — max hard interval rides/week (beyond the sweet-spot day); the 80/20 cap. Remaining days fill easy.
  hard_zone_focus: HardZone | null; // default null — pin hard-cycling days to this zone (e.g. a VO2max block) instead of the most-deficient zone
  weekday_max_minutes: number | null; // default null — cap on any easy/long ride Mon-Fri; the long ride moves to a weekend day
}

// The zones a hard-cycling day can target. Sweet spot has its own weekly
// session, so it is deliberately not one of them.
export type HardZone = "threshold" | "vo2" | "anaerobic";

// Planned-load targets the scheduler attaches to each generated workout so the
// calendar shows TSS/duration/IF and Intervals.icu folds them into planned CTL.
// TSS is derived as (minutes / 60) * IF^2 * 100.
export interface LoadTargetsConfig {
  easy_if: number; // default 0.62 — intensity factor for easy Zone 2 fills
  easy_minutes: number; // default 75 — duration of a standard easy ride
  easy_max_minutes: number; // default 120 — ceiling a block's CTL floor may stretch an easy ride to
  long_minutes: number; // default 180 — the one weekly long endurance ride (century durability)
  long_max_minutes: number; // default = long_minutes — ceiling a progressing block may grow the long ride to (+15 min per step)
  hard_if: number; // default 0.88 — IF for an unzoned "Hard Ride" (zoned days are sized from their structured session)
  hard_minutes: number; // default 75 — duration of an unzoned "Hard Ride"
}

// A date-ranged stretch of the season (see src/blocks.ts). Every field beyond
// the name and dates is optional; an omitted one leaves the top-level setting
// in force while the block runs.
export interface TrainingBlock {
  name: string;
  start_date: string; // YYYY-MM-DD, inclusive
  end_date: string; // YYYY-MM-DD, inclusive
  hard_zone_focus?: HardZone | null; // overrides scheduling.hard_zone_focus; null = deficit pick for this block
  secondary_zone?: HardZone; // fresh weeks ride this zone in the slot that otherwise rides sweet spot (moderate weeks keep the focus, fatigued weeks keep sweet spot)
  ctl_floor?: number; // minimum CTL to defend: easy rides lengthen when the planned week would end below it
  progression?: boolean | "continue"; // climb the quality-session ladders and long ride one step every two block weeks; "continue" keeps climbing from the block just before instead of restarting
  weight_sessions?: number; // overrides scheduling.weight_sessions (e.g. 2 in a winter strength block, 1 in season)
  strength_routine?: StrengthRoutine; // "maintenance" uses weight_training_maintenance instead of weight_training
  bike_floor_hours?: number; // weekly ride hours that outrank the second lift: below it, the week gets one lift and the day goes to a ride
}

// Which routine a block's ordinary weeks use. The cut and taper routines still
// take over inside their own windows.
export type StrengthRoutine = "build" | "maintenance";

export interface PeriodizationConfig {
  taper_weeks: number; // default 4 — fewer weeks-to-race than this → taper phase
  taper_zero_weeks: number; // default 1 — fewer weeks-to-race than this → no strength
  race_date: string | null; // default null — ISO date fallback when no RACE_A event exists
}

// Readiness from the HRV / resting-HR trend in Intervals.icu wellness. A short
// trailing window is compared to a longer rolling baseline; a meaningful drop
// downgrades the week one fatigue tier (it never upgrades). Defaults are the
// "conservative" preset — only react to a clear, sustained drop.
export interface ReadinessConfig {
  enabled: boolean; // default true — when false the scheduler ignores HRV/RHR entirely
  recent_days: number; // default 4 — trailing window averaged as "today's" readiness
  baseline_days: number; // default 28 — window preceding the recent one used as the baseline
  min_baseline_samples: number; // default 14 — need this many baseline readings or we abstain
  hrv_drop_sd: number; // default 1.5 — recent HRV ≤ baseline_mean − this·SD ⇒ suppressed
  rhr_rise_bpm: number; // default 7 — recent resting HR ≥ baseline_median + this ⇒ suppressed
  rhr_artifact_bpm: number; // default 25 — resting HR ≥ baseline_median + this is a sensor artifact (e.g. a ride file's bogus "resting HR" overwriting the wellness value), not physiology, and is dropped before the median. Well above rhr_rise_bpm so a real alarm still fires.
  // Non-bike load: TSB/CTL see only logged activity TSS, so a walking-heavy
  // trip (hiking, a city holiday) reads as "fresh" while the legs are anything
  // but. A sustained run of high-step days suppresses the week exactly like an
  // HRV drop does — one tier, never more, and it abstains when steps are sparse.
  steps_enabled: boolean; // default true — when false, steps are ignored and readiness runs on HRV/RHR alone
  step_threshold: number; // default 12000 — a day at or above this many steps counts as a high non-bike-load day
  step_lookback_days: number; // default 7 — trailing window (ending at the newest wellness entry) scanned for those days
  step_days_required: number; // default 4 — this many high-step days in the window ⇒ suppressed. Requiring several days is what makes this a *sustained* load signal rather than a reaction to one big walk.
  min_step_samples: number; // default 5 — need this many days carrying a step count in the lookback window or the step signal abstains (Intervals.icu leaves today's steps null until the source syncs, and drops the odd day entirely)
  // Ventilatory efficiency (Tymewear): endurance-band watts per unit of minute
  // ventilation, per ride (the `VentEff` custom field). Tired legs need more air
  // for the same power, so a sustained drop flags fatigue that HRV can miss and
  // TSB can't see. Like the other inputs it can only suppress, and it abstains
  // without enough strap rides.
  vent_enabled: boolean; // default true — when false, ventilation is ignored
  vent_recent_days: number; // default 7 — trailing window (ending at the newest wellness entry) whose rides form "now"
  vent_baseline_days: number; // default 42 — window before the recent one used as the baseline
  vent_min_recent_rides: number; // default 2 — rides with a value needed in the recent window (one ride is too noisy to act on)
  vent_min_baseline_rides: number; // default 5 — rides needed in the baseline or the signal abstains
  vent_drop_pct: number; // default 12 — recent median ≥ this % below the baseline median ⇒ suppressed. Ride-to-ride spread is ~7%, so a 12% drop in a median of several rides is well outside noise.
  vent_epoch_start: string | null; // default null — ignore rides before this date (YYYY-MM-DD). Set it whenever the strap's scale shifts (strap/module swap, firmware) so the baseline never mixes two scales.
}

// HOLIDAY-awareness: when a HOLIDAY calendar event overlaps the planning
// window, the covered days are blocked out instead of scheduled. "skip" leaves
// them empty; "placeholder" pushes a zero-load optional cross-training entry so
// the calendar shows the planner saw the trip rather than silently thinning.
export interface HolidaysConfig {
  enabled: boolean; // default true — when false, HOLIDAY events are treated like any other calendar event
  mode: "skip" | "placeholder"; // default "skip"
  lookback_days: number; // default 60 — how far before the window to search for HOLIDAY events that started earlier (the events API only returns events *starting* in the queried range, not ones overlapping it)
}

// eFTP auto-sync: pull Intervals.icu's rolling FTP estimate from the latest
// ride and write it to the Ride sport-settings FTP, so `% FTP` workout steps
// and rendered watt callouts track fitness without hand edits after each test.
export interface FtpSyncConfig {
  enabled: boolean; // default true — when false, settings FTP is read but never written
  max_change_pct: number; // default 10 — refuse a single eFTP jump bigger than this (bad-data guard)
}

// Yoga / mobility: a low-load recovery session the planner adds on top of the
// week rather than giving it a day of its own. It goes on rest days first,
// then easy-ride days (as the evening session), never on a lift or quality
// day, and never the day before a quality ride — a long hold-heavy or vinyasa
// class can leave hamstrings and hips flat for intervals the next morning.
// Pushed with no planned TSS: Intervals.icu scores the completed session from
// heart rate, and a planned load would only inflate the projected CTL.
export interface YogaConfig {
  enabled: boolean; // default false — opt in
  sessions_per_week: number; // default 2 — target count; fewer when the week has no eligible day
  name: string; // default "Yoga"
  duration_minutes: number; // default 45
  description: string; // default a short mobility-focused note
}

// Daily fuelling targets rendered onto the calendar as a NOTE per planned day —
// "what should I eat today", derived from the sessions actually scheduled.
// The deficit is periodized: the week averages to `daily_deficit_kcal`, but
// quality and long days give some of it back (`fuel_day_addback_kcal`) and the
// remaining days carry the difference (`deficit_day_extra_kcal`), so no single
// day sits deeply under-fuelled. `start_date`/`end_date` bound the block so a
// finished cut stops writing notes on its own instead of running forever.
export interface FuelingConfig {
  enabled: boolean; // default false — opt in; the weekly push runs unattended
  start_date: string | null; // default null — no lower bound
  end_date: string | null; // default null — no upper bound
  daily_deficit_kcal: number; // default 550 — the week's average deficit
  fuel_day_addback_kcal: number; // default 400 — deficit returned on quality/long days
  deficit_day_extra_kcal: number; // default 150 — extra deficit on rest/easy days
  min_kcal: number; // default 1800 — hard floor; below this is under-eating, not a deficit
  protein_g_per_kg: number; // default 2.2 — held constant every day, deficit or not
  fat_g_per_kg: number; // default 0.8 — hormonal floor
  non_exercise_multiplier: number; // default 1.35 — RMR -> maintenance before training
  weights_kcal_per_hour: number; // default 300 — strength sessions have no power model
  avg_power_factor: number; // default 0.9 — planned IF is normalized power; scale to average
  low_carb_max_minutes: number; // default 90 — easy rides at/under this ride low-carb
  hard_min_if: number; // default 0.75 — IF at/above this is a quality session
  long_min_minutes: number; // default 150 — at/above this, full long-ride fuelling
  hard_carb_g_per_hour: [number, number]; // default [30, 60]
  moderate_carb_g_per_hour: [number, number]; // default [60, 75]
  long_carb_g_per_hour: [number, number]; // default [60, 90]
  caffeine_mg_per_kg: number; // default 0 (off) — pre-session caffeine cue on quality days, mg per kg bodyweight
  meals: MealTemplates; // default all empty — suggested meals printed in the fuel note
}

// Suggested meals for the fuel note, one line each. Which list prints is
// decided by the same classification that sets the day's calories, so the
// meals and the number can't disagree. Empty lists print nothing.
export interface MealTemplates {
  deficit_day: string[]; // rest and easy days
  fuel_day: string[]; // quality and long-ride days
  fuelled_ride: string[]; // extra lines on any day with an on-bike carb target (bottle recipe, recovery)
}

export interface Config {
  weight_training: WorkoutDefinition;
  weight_training_taper?: WorkoutDefinition; // optional; falls back to weight_training
  weight_training_cut?: WorkoutDefinition; // optional; used inside the fueling block window, falls back to weight_training
  weight_training_maintenance?: WorkoutDefinition; // optional; used in a block with strength_routine: maintenance, falls back to weight_training
  sweet_spot: WorkoutDefinition;
  scheduling: SchedulingConfig;
  load_targets: LoadTargetsConfig;
  periodization: PeriodizationConfig;
  readiness: ReadinessConfig;
  ftp_sync: FtpSyncConfig;
  holidays: HolidaysConfig;
  fueling: FuelingConfig;
  yoga: YogaConfig;
  blocks?: TrainingBlock[]; // season blocks, sorted and non-overlapping; absent ⇒ no season layer
}

// --- Intervals.icu ---

export interface IntervalsEvent {
  id?: number;
  start_date_local: string; // we write YYYY-MM-DD; the API returns it with a time component (e.g. "2026-04-21T00:00:00") on read — normalize before comparing
  end_date_local?: string; // multi-day events (e.g. HOLIDAY) carry an exclusive midnight end: a holiday shown Aug 2-14 reads back "2026-08-15T00:00:00"
  name: string;
  category?: string; // "WORKOUT", "NOTE", "RACE_A", etc. (read for race detection)
  description?: string;
  type?: string; // "Ride", "WeightTraining", etc.
  // Planned-load targets. When set, Intervals.icu shows the workout's target
  // TSS/duration/IF on the calendar and folds it into the planned CTL/ATL curve.
  icu_training_load?: number; // planned TSS
  moving_time?: number; // planned duration, seconds
  icu_intensity?: number; // planned intensity factor (IF), e.g. 0.75
}

export interface TrainingLoad {
  ctl: number; // chronic training load (fitness)
  atl: number; // acute training load (fatigue)
  tsb: number; // training stress balance (form)
}

export interface WellnessEntry extends TrainingLoad {
  date: string; // YYYY-MM-DD (from the wellness `id` field)
  hrvSDNN?: number; // ms (Intervals.icu `hrvSDNN`); absent on days with no morning reading
  restingHR?: number; // bpm (Intervals.icu `restingHR`); absent on days with no morning reading
  steps?: number; // daily step count (Intervals.icu `steps`); absent until the wellness source syncs the day — today's entry routinely has none
  weight?: number; // kg (Intervals.icu `weight`); absent on days with no weigh-in. Source for fuelling targets, so they track the live weight rather than a hand-edited constant.
}

export interface Activity {
  id: string;
  start_date_local: string; // ISO timestamp from the API; we don't trim it
  start_date: string; // UTC ISO timestamp ("...Z"); used to match against external logs (e.g. Hevy) without timezone guesswork
  type: string; // "Ride", "VirtualRide", "Run", etc.
  name?: string; // activity title; absent when the API sends none
  icu_training_load: number; // TSS
  moving_time?: number; // seconds
  icu_intensity: number | null; // IF as a fraction, e.g. 0.89 (the API returns a percentage; normalized on read)
  icu_zone_times: number[] | null; // seconds in Z1..Z7 (normalized from the API's object form on read)
  icu_ss_time: number | null; // seconds in the native sweet-spot ("SS") band; overlaps Z3/Z4, so not part of icu_zone_times
  icu_rolling_ftp?: number | null; // Intervals.icu's rolling eFTP estimate as of this activity; source for ftp_sync
  vent_eff?: number | null; // the `VentEff` custom field (src/customItems.ts): endurance-band watts per unit Tymewear ventilation; null on rides without a usable strap stream. Source for the readiness ventilation signal.
}

// --- Scheduler ---

// "travel" is the zero-load holiday placeholder (holidays.mode: placeholder) —
// pushed to the calendar like a workout, but carries no TSS/IF. "yoga" is the
// recovery/mobility add-on (config.yoga); it shares a day with a ride or rest
// day and likewise carries no planned TSS/IF.
export type WorkoutType = "cycling" | "sweet_spot" | "weights" | "rest" | "travel" | "yoga";

export type CyclingIntensity = "easy" | "moderate" | "hard";

export interface PlannedWorkout {
  date: string; // YYYY-MM-DD
  type: WorkoutType;
  name: string;
  description: string;
  intensity: CyclingIntensity | "hard"; // weights and sweet_spot are always "hard"
  targetZone?: Zone; // set on hard cycling days when zone distribution is supplied
  progressionStep?: number; // ladder rung for sweet-spot / interval sessions (src/workout.ts); absent ⇒ rung 0
  // Where the session sits in the cutting order when the week runs short:
  // 1 = keep first, higher = drop first (see PRIORITY_LABELS in src/scheduler.ts).
  // Absent on rest days and travel placeholders. Yoga carries the last rung
  // (6): it is added after the cutting pass and is always the first to go.
  priority?: number;
  // Planned-load targets, attached by the scheduler and pushed to Intervals.icu.
  load?: number; // planned TSS (icu_training_load)
  durationMin?: number; // planned duration in minutes (pushed as moving_time seconds)
  intensityFactor?: number; // planned IF (icu_intensity); omitted for weights
}

export interface SchedulerInput {
  startDate: string; // YYYY-MM-DD, first day of planning window
  existingEvents: IntervalsEvent[];
  trainingLoad: TrainingLoad;
  config: Config;
  zoneDistribution?: Record<Zone, number>; // trailing TSS-weighted zone mix
  rampRatePct?: number; // trailing-week CTL ramp; triggers guard above threshold
  completedDates?: string[]; // dates with a logged activity; locked like existing events. Callers pass YYYY-MM-DD, but the scheduler normalizes to the date prefix so timestamps are accepted too
  weeksToRace?: number; // whole weeks until the A race; undefined when no race is known
  readiness?: ReadinessSignal; // HRV/RHR readiness; absent ⇒ scheduler behaves exactly as before
  followingEvents?: IntervalsEvent[]; // calendar events on the day after the window; only a quality ride there is read (no yoga the evening before it)
  completedYogaDates?: string[]; // dates in the window with a completed yoga activity; count toward config.yoga.sessions_per_week without locking the day
  holidayDates?: string[]; // dates covered by HOLIDAY calendar events; blocked out per config.holidays.mode. Absent ⇒ scheduler behaves exactly as before
  recentRideHours?: number; // average weekly ride hours over the trailing 14 days; input to a block's bike_floor_hours. Absent ⇒ that half of the gate abstains
}
