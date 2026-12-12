import type { PlannedWorkout } from "./types.js";
import type { Zone } from "./zones.js";

// Intervals.icu renders per-interval targets — and pushes them to the Companion
// app — only when an event's description is written in its plain-text workout
// syntax. Given that syntax, it computes **target watts** from the athlete's
// stored FTP (power steps, written as `% FTP`) and **target heart rate** from
// their stored HR zones (HR steps, written as `Z<n> HR` or `% LTHR`). Free-text
// descriptions are shown verbatim and yield no targets, which is why the prose
// descriptions we used before never surfaced power or HR on the calendar.
//
// Steps pace the quality work by power (sweet spot) and the aerobic base by
// heart rate (easy/long Z2). Crucially, the endurance steps carry BOTH a power
// target and an HR-zone target: Intervals.icu cannot estimate power for an
// HR-only planned step (normalized_power stays 0), so it can't forecast load —
// the power target gives it something to compute from while the HR zone is what
// the athlete actually paces to. All targets derive from the athlete's own
// stored zones.
export interface StructuredWorkout {
  text: string; // plain-text workout for the event description
  minutes: number; // total step duration, so callers can keep planned load consistent
  // The IF the steps encode, so callers compute planned load (and fuelling)
  // from the session the athlete will actually ride rather than a config
  // constant. Exact for a single steady effort (endurance: the integer power %
  // written into the step); estimated for mixed sessions as normalized power
  // over the band midpoints (see estimateIntensityFactor).
  intensityFactor: number;
}

// One step of a structured workout: a duration and a `% FTP` power band.
interface Step {
  min: number;
  lo: number; // % FTP
  hi: number; // % FTP
  label: string; // step label, plus any cadence cue placed before it
}

// A titled group of steps, repeated `reps` times (Intervals.icu's "Main Set 3x").
// `smooth` marks micro-intervals (30/15s) whose on/off steps are shorter than
// NP's 30-s rolling window: the window averages them, so the IF estimate
// treats one on+off cycle as its time-weighted mean rather than 4th-power
// weighting each step, which would overstate the session by ~10 IF points.
interface StepGroup {
  title: string;
  reps: number;
  steps: Step[];
  smooth?: boolean;
}

// Normalized power over the steps, each held at its band midpoint, as a
// fraction of FTP. NP weights hard efforts by the 4th power, which is what
// makes a 3x12 sweet-spot ride (~0.80) read easier than its 88-94% main set
// and a short 5x3 VO2 ride (~0.87) read harder than its average power.
// Ignoring NP's 30-s smoothing over step edges is a negligible error at these
// step lengths. Rounded to two places; Intervals.icu's own NP from the steps
// can differ by a point or so of TSS, which is noise for planning.
export function estimateIntensityFactor(groups: StepGroup[]): number {
  let minutes = 0;
  let weighted = 0;
  for (const g of groups) {
    if (g.smooth) {
      const cycleMin = g.steps.reduce((t, st) => t + st.min, 0);
      // NP's 30-s window only averages away cycles about its own length; a
      // longer on/off cycle must be weighted step by step.
      if (cycleMin > 1) throw new Error(`smooth group "${g.title}" has a ${cycleMin}-min cycle`);
      const mean = g.steps.reduce((t, st) => t + st.min * ((st.lo + st.hi) / 200), 0) / cycleMin;
      minutes += g.reps * cycleMin;
      weighted += g.reps * cycleMin * mean ** 4;
      continue;
    }
    for (const st of g.steps) {
      const mid = (st.lo + st.hi) / 200;
      minutes += g.reps * st.min;
      weighted += g.reps * st.min * mid ** 4;
    }
  }
  return minutes > 0 ? Math.round((weighted / minutes) ** 0.25 * 100) / 100 : 0;
}

function fmtDuration(min: number): string {
  return min < 1 ? `${Math.round(min * 60)}s` : `${min}m`;
}

function renderSteps(groups: StepGroup[]): StructuredWorkout {
  const text = groups
    .map((g) =>
      [
        g.reps > 1 ? `${g.title} ${g.reps}x` : g.title,
        ...g.steps.map((st) => `- ${fmtDuration(st.min)} ${st.lo}-${st.hi}% ${st.label}`),
      ].join("\n"),
    )
    .join("\n\n");
  const minutes = groups.reduce(
    (sum, g) => sum + g.reps * g.steps.reduce((s, st) => s + st.min, 0),
    0,
  );
  return { text, minutes, intensityFactor: estimateIntensityFactor(groups) };
}

// A steady Zone 2 endurance ride carrying BOTH a power target and an HR-zone
// target. The power target is what Intervals.icu uses to compute planned
// load/CTL — an HR-only step leaves normalized_power at 0, so it can't
// forecast TSS and falls back to a broken ~33% estimate. `Z2 HR` then pins the
// heart-rate target so the athlete still sees the stored-zone bpm band.
//
// The power target is written as a band around the planned IF, not an exact
// percent: downstream integrations (Garmin, Zwift) render the step's target
// literally, and an exact watt target is unrideable outdoors — in practice it
// gets ignored wholesale and easy rides drift ~10% hot. The band gives the
// rider something they can actually hold on open roads while still bounding
// the effort. Intervals.icu derives planned load from the band midpoint, which
// is the planned IF, so the returned intensityFactor (and the TSS callers
// compute from it) still matches what Intervals.icu re-derives from the step.
const EASY_BAND_HALF_WIDTH_PCT = 6;

export function easyEnduranceWorkout(minutes: number, ftpPct: number): StructuredWorkout {
  const lo = ftpPct - EASY_BAND_HALF_WIDTH_PCT;
  const hi = ftpPct + EASY_BAND_HALF_WIDTH_PCT;
  return {
    text: `- ${minutes}m ${lo}-${hi}% Z2 HR Steady Zone 2 endurance`,
    minutes,
    intensityFactor: ftpPct / 100,
  };
}

// Rep target for the main lifts, rendered into a routine's `{reps}`
// placeholder. Outside a progressing block the routine sits at the heavy end
// (the last rung). Inside one the block walks down to it: higher reps first to
// groove the lift at a load that can be progressed, then fewer reps at more
// load, the shape the strength-for-cyclists trials used. A rung lasts four
// weeks (two progression steps): strength loads move more slowly than interval
// minutes. The ladder stops at 5-6 rather than a true 4RM because band and
// home setups can't be loaded finely enough for very low reps to mean much.
export const STRENGTH_REP_LADDER: readonly string[] = ["8-10", "6-8", "5-6"];
const STEPS_PER_STRENGTH_RUNG = 2;

export function strengthReps(step: number, progressing: boolean): string {
  const last = STRENGTH_REP_LADDER.length - 1;
  if (!progressing) return STRENGTH_REP_LADDER[last];
  const i = Math.floor(Math.max(0, step) / STEPS_PER_STRENGTH_RUNG);
  return STRENGTH_REP_LADDER[Math.min(i, last)];
}

// Main-set ladders. A block with `progression: true` climbs one rung every two
// weeks (src/blocks.ts progressionStep); outside one, rung 0 is the session.
// Each rung adds work time — progressive overload — and the last rung holds.
// Rungs keep the work band fixed until the volume has grown, then nudge it.
interface MainSet {
  reps: number;
  onMin: number;
  lo: number; // % FTP
  hi: number;
  offMin: number;
}

// 36 → 45 → 40 min longer reps → 40 at the top of the band, the sequence the
// sweet_spot rationale in config.yaml describes.
export const SWEET_SPOT_LADDER: readonly MainSet[] = [
  { reps: 3, onMin: 12, lo: 88, hi: 94, offMin: 5 },
  { reps: 3, onMin: 15, lo: 88, hi: 94, offMin: 5 },
  { reps: 2, onMin: 20, lo: 88, hi: 94, offMin: 5 },
  { reps: 2, onMin: 20, lo: 90, hi: 95, offMin: 5 },
];

// Work-interval ladders per hard zone. VO2 has its own 30/15 ladder below.
export const INTERVAL_LADDERS: Record<"threshold" | "anaerobic", readonly MainSet[]> = {
  threshold: [
    { reps: 4, onMin: 8, lo: 95, hi: 102, offMin: 4 },
    { reps: 3, onMin: 12, lo: 95, hi: 102, offMin: 4 },
    { reps: 4, onMin: 10, lo: 95, hi: 102, offMin: 4 },
    { reps: 2, onMin: 20, lo: 95, hi: 100, offMin: 5 },
    { reps: 3, onMin: 15, lo: 95, hi: 100, offMin: 5 },
  ],
  anaerobic: [
    { reps: 8, onMin: 1, lo: 125, hi: 140, offMin: 2 },
    { reps: 10, onMin: 1, lo: 125, hi: 140, offMin: 2 },
    { reps: 12, onMin: 1, lo: 125, hi: 140, offMin: 2 },
  ],
};

// VO2 sessions are Rønnestad-style 30/15s: sets of 30 s hard / 15 s easy with
// 3 min between sets. In trained cyclists 3x13 30/15 raised VO2max and
// power more than 4x5 min reps at matched effort (Rønnestad 2015, 2020), and
// the short reps are easier to finish than long VO2 reps. Climbs from 2x10
// (10 min of work) to 3x13 (19.5 min), the usual VO2-dose range.
export interface ThirtyFifteenSet {
  sets: number;
  reps: number; // 30/15 cycles per set
}
export const VO2_30_15_LADDER: readonly ThirtyFifteenSet[] = [
  { sets: 2, reps: 10 },
  { sets: 3, reps: 10 },
  { sets: 3, reps: 12 },
  { sets: 3, reps: 13 },
];
const SET_RECOVERY_MIN = 3;

// The rung for `step`, holding at the top of the ladder (and at the bottom for
// a negative or fractional step).
export function rung<T>(ladder: readonly T[], step = 0): T {
  const i = Math.min(ladder.length - 1, Math.max(0, Math.floor(step)));
  return ladder[i];
}

// The weekly sweet-spot session, paced by power off stored FTP: an easy warmup
// with threshold openers, the main set for this progression step (3x12 min at
// 88-94% FTP at rung 0), and an easy cooldown. The full coaching rationale
// lives in config.yaml / docs; the event carries the executable structure plus
// short per-step labels.
export function sweetSpotWorkout(step = 0): StructuredWorkout {
  const m = rung(SWEET_SPOT_LADDER, step);
  return renderSteps([
    {
      title: "Warmup",
      reps: 1,
      steps: [{ min: 10, lo: 55, hi: 70, label: "90rpm Easy Zone 2 spin" }],
    },
    {
      title: "Openers",
      reps: 3,
      steps: [
        { min: 0.5, lo: 95, hi: 100, label: "95rpm Threshold opener" },
        { min: 0.5, lo: 50, hi: 55, label: "Easy spin" },
      ],
    },
    {
      title: "Main Set",
      reps: m.reps,
      steps: [
        { min: m.onMin, lo: m.lo, hi: m.hi, label: "Sweet spot" },
        { min: m.offMin, lo: 50, hi: 55, label: "Easy recovery spin" },
      ],
    },
    {
      title: "Cooldown",
      reps: 1,
      steps: [{ min: 8, lo: 45, hi: 55, label: "Easy Zone 1 spin" }],
    },
  ]);
}

// A hard interval session, one per zone the scheduler targets. Each is a
// classic prescription for its energy system, written as power steps off stored
// FTP so Intervals.icu renders per-interval target watts and pushes them to the
// Companion app. This is what makes a hard day self-constructed rather than
// dependent on an external workout-of-the-day.
interface IntervalSpec extends MainSet {
  label: string; // step label + shown in the calendar
}

function intervalSession(s: IntervalSpec): StructuredWorkout {
  return renderSteps([
    {
      title: "Warmup",
      reps: 1,
      steps: [{ min: 12, lo: 55, hi: 70, label: "90rpm Easy Zone 2 spin" }],
    },
    {
      title: "Openers",
      reps: 2,
      steps: [
        { min: 0.5, lo: 100, hi: 105, label: "95rpm Threshold opener" },
        { min: 0.5, lo: 50, hi: 55, label: "Easy spin" },
      ],
    },
    {
      title: "Main Set",
      reps: s.reps,
      steps: [
        { min: s.onMin, lo: s.lo, hi: s.hi, label: s.label },
        { min: s.offMin, lo: 50, hi: 55, label: "Easy recovery spin" },
      ],
    },
    { title: "Cooldown", reps: 1, steps: [{ min: 8, lo: 45, hi: 55, label: "Easy Zone 1 spin" }] },
  ]);
}

export function vo2ThirtyFifteenWorkout(step = 0): StructuredWorkout {
  const r = rung(VO2_30_15_LADDER, step);
  const sets: StepGroup[] = [];
  for (let i = 1; i <= r.sets; i++) {
    sets.push({
      title: `Set ${i}`,
      reps: r.reps,
      smooth: true,
      steps: [
        { min: 0.5, lo: 115, hi: 125, label: "VO2 Max 30s hard" },
        { min: 0.25, lo: 50, hi: 55, label: "15s easy" },
      ],
    });
    if (i < r.sets) {
      sets.push({
        title: "Set recovery",
        reps: 1,
        steps: [{ min: SET_RECOVERY_MIN, lo: 50, hi: 55, label: "Easy recovery spin" }],
      });
    }
  }
  return renderSteps([
    {
      title: "Warmup",
      reps: 1,
      steps: [{ min: 12, lo: 55, hi: 70, label: "90rpm Easy Zone 2 spin" }],
    },
    {
      title: "Openers",
      reps: 2,
      steps: [
        { min: 0.5, lo: 100, hi: 105, label: "95rpm Threshold opener" },
        { min: 0.5, lo: 50, hi: 55, label: "Easy spin" },
      ],
    },
    {
      title: "Settle",
      reps: 1,
      steps: [{ min: 3, lo: 55, hi: 65, label: "Easy spin" }],
    },
    ...sets,
    { title: "Cooldown", reps: 1, steps: [{ min: 8, lo: 45, hi: 55, label: "Easy Zone 1 spin" }] },
  ]);
}

export function hardIntervalWorkout(zone: Zone, step = 0): StructuredWorkout {
  // Exhaustive over Zone (no `default`) so adding a zone is a compile error here
  // rather than a silent fallback to the wrong session. The scheduler only ever
  // targets threshold / vo2 / anaerobic on hard-cycling days (sweet_spot is
  // handled by its own phase), but the remaining zones map to sane sessions so
  // any caller stays correct.
  switch (zone) {
    case "threshold":
      return intervalSession({ label: "Threshold", ...rung(INTERVAL_LADDERS.threshold, step) });
    case "vo2":
      return vo2ThirtyFifteenWorkout(step);
    case "anaerobic":
      return intervalSession({ label: "Anaerobic", ...rung(INTERVAL_LADDERS.anaerobic, step) });
    // A legitimately different structured session (3x12 min @ 88-94%), not a
    // short-interval format — its own case, not a shared fallback.
    case "sweet_spot":
      return sweetSpotWorkout(step);
    // Not hard-day zones (see HARD_ZONES) and unreachable from the scheduler,
    // but the type permits them; a steady sweet-spot session is the safe map.
    case "endurance":
    case "tempo":
      return sweetSpotWorkout(step);
  }
}

// Map a scheduler-planned workout to a structured workout, when one can be
// generated deterministically. Hard cycling days build the interval session for
// their target zone, at the progression step the scheduler stamped on them; weights (no power/HR model) and rest days return null and
// keep their prose descriptions.
export function structuredWorkoutFor(w: PlannedWorkout): StructuredWorkout | null {
  if (w.type === "sweet_spot") return sweetSpotWorkout(w.progressionStep);
  if (w.type === "cycling" && w.intensity === "hard" && w.targetZone) {
    return hardIntervalWorkout(w.targetZone, w.progressionStep);
  }
  if (
    w.type === "cycling" &&
    w.intensity === "easy" &&
    typeof w.durationMin === "number" &&
    typeof w.intensityFactor === "number"
  ) {
    return easyEnduranceWorkout(w.durationMin, Math.round(w.intensityFactor * 100));
  }
  return null;
}
