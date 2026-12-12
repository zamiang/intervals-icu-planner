import type {
  SchedulerInput,
  PlannedWorkout,
  WorkoutType,
  CyclingIntensity,
  Config,
  IntervalsEvent,
} from "./types.js";
import { mostDeficientZone, zoneLabel, type Zone } from "./zones.js";
import { holidayPlaceholderWorkout } from "./holidays.js";
import { isWithinBlock } from "./fueling.js";
import {
  activeBlock,
  floorTargetTss,
  hardZoneFocusOn,
  longRideMinutes,
  progressionStep,
  secondLiftGate,
  weightSessionsOn,
  windowTss,
} from "./blocks.js";
import type { ReadinessSignal } from "./readiness.js";
import {
  hardIntervalWorkout,
  strengthReps,
  sweetSpotWorkout,
  type StructuredWorkout,
} from "./workout.js";

function addDays(dateStr: string, days: number): string {
  // Parse and mutate in UTC throughout. A bare "YYYY-MM-DD" is parsed as UTC
  // midnight per spec, so staying in UTC keeps toISOString() on the same day —
  // mixing local parsing with a UTC string shifts the whole window by a day on
  // UTC+ hosts.
  const d = new Date(dateStr);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Whole days from `from` to `to` (both YYYY-MM-DD, parsed as UTC midnight).
// Negative when `to` precedes `from` — events just before the window get a
// negative index so adjacency/gap math still sees them.
function dayDiff(from: string, to: string): number {
  return Math.round((new Date(to).getTime() - new Date(from).getTime()) / 86_400_000);
}

// Leads the description of a strength session stacked on a ride day.
export const STACKED_LIFT_NOTE =
  "Evening session: ride this morning, lift 6+ hours later (3 hours at the very least).";

// Leads the description of the week's lower-priority strength session.
export const OPTIONAL_LIFT_NOTE =
  "Optional: this is the first session to drop if the week runs short.";

// The cutting order for a short week, by PlannedWorkout.priority: keep 1, drop
// from the bottom. Quality rides hold aerobic fitness through a volume cut only
// if intensity is kept; the long ride is the durability the season is for; one
// lift holds strength where zero loses it; then ride time; then the second lift.
export const PRIORITY_LABELS: Record<number, string> = {
  1: "quality ride",
  2: "long ride",
  3: "first lift",
  4: "easy ride",
  5: "second lift",
  6: "yoga",
};

export type FatigueLevel = "fresh" | "moderate" | "fatigued" | "very_fatigued";

export function classifyFatigue(tsb: number, config: Config): FatigueLevel {
  if (tsb < config.scheduling.tsb_very_fatigued) return "very_fatigued";
  if (tsb < config.scheduling.tsb_fatigued) return "fatigued";
  if (tsb > config.scheduling.tsb_fresh) return "fresh";
  return "moderate";
}

// Suppressed readiness (HRV/RHR) pulls the week down one fatigue tier, floored
// at "fatigued". A single low-HRV morning shouldn't fire the full very_fatigued
// protocol (day-0 rest + sweet-spot drop) on its own — TSB still owns that
// deepest tier. Mirrors the ramp guard: a real recovery signal can only ever
// make the week easier, never harder.
export function downgradeOneTier(f: FatigueLevel): FatigueLevel {
  if (f === "fresh") return "moderate";
  if (f === "moderate") return "fatigued";
  return f; // fatigued / very_fatigued unchanged
}

// Fold a readiness signal into a TSB-derived fatigue tier: a suppressed signal
// downgrades one tier, anything else (normal / unknown / absent) leaves it
// unchanged. Single source of truth so schedule() and the CLI status line never
// drift on how readiness maps to a tier.
export function effectiveFatigue(
  tsbFatigue: FatigueLevel,
  readiness?: ReadinessSignal,
): FatigueLevel {
  return readiness?.status === "suppressed" ? downgradeOneTier(tsbFatigue) : tsbFatigue;
}

export type Phase = "block" | "taper";

// Phase from weeks-to-race. `taper` once fewer than taper_weeks remain; `block`
// (the heavy 12-14 week strength block) otherwise. Undefined when no race is
// known, so the planner keeps its default (non-periodized) behavior.
export function classifyPhase(weeksToRace: number | undefined, config: Config): Phase | undefined {
  if (weeksToRace === undefined) return undefined;
  if (weeksToRace < config.periodization.taper_weeks) return "taper";
  return "block";
}

// Strength sessions/week the phase asks for (before the fatigue cap is applied).
// The final taper week (< taper_zero_weeks) drops strength entirely. Outside
// the taper, a season block covering `date` may set its own count.
export function phaseWeightSessions(
  phase: Phase | undefined,
  weeksToRace: number | undefined,
  config: Config,
  date?: string,
): number {
  if (phase === "taper") {
    if (weeksToRace !== undefined && weeksToRace < config.periodization.taper_zero_weeks) {
      return 0;
    }
    return config.scheduling.weight_sessions_taper;
  }
  return date === undefined ? config.scheduling.weight_sessions : weightSessionsOn(date, config);
}

function classifyIntensity(fatigue: FatigueLevel): CyclingIntensity {
  if (fatigue === "fresh") return "hard";
  if (fatigue === "fatigued" || fatigue === "very_fatigued") return "easy";
  return "moderate";
}

export function rampGuardTriggered(rampRatePct: number | undefined, config: Config): boolean {
  if (rampRatePct === undefined) return false;
  return rampRatePct > config.scheduling.max_weekly_ramp_pct;
}

function isHard(type: WorkoutType, intensity: CyclingIntensity | "hard"): boolean {
  if (type === "weights" || type === "sweet_spot") return true;
  return intensity === "hard";
}

// What an existing calendar event counts as for placement constraints.
export type ExistingEventKind = "weights" | "sweet_spot" | "hard_cycling" | "easy" | "other";

// Types a watch or app import may file a class under when it has no yoga
// type of its own. Only these let the name decide; anything typed as a ride,
// lift or note is that, whatever its name says ("Yoga legs ride" is a ride).
const GENERIC_TYPES = new Set(["", "Workout", "Other"]);

// A yoga / mobility session: a calendar event (planner-written or hand-added)
// or a completed activity. Matched by type, or by name when the type is
// generic, since a Garmin or Strava import can file a class named "Yoga" as
// Workout. Yoga never locks its day: it is an add-on that shares a day with a
// ride or rest day, so a day holding only yoga is still open for planning. The
// CLI's completed-activity filter uses this same check, so the two can't
// disagree.
export function isYoga(x: { type?: string; name?: string }): boolean {
  if (x.type === "Yoga") return true;
  return GENERIC_TYPES.has(x.type ?? "") && /\byoga\b/i.test(x.name ?? "");
}

// Classify an existing calendar event so locked days participate in the
// scheduler's constraints instead of being invisible. Name patterns cover
// planner-written events and hand-added ones; planned IF is the fallback for
// arbitrary names (e.g. a hand-added or third-party workout title).
export function classifyExistingEvent(e: IntervalsEvent): ExistingEventKind {
  if (e.category === "NOTE") return "other"; // rest-day notes carry no training stress
  if (e.category === "HOLIDAY") return "other"; // travel banners carry no training stress, whatever their name says
  if (isYoga(e)) return "other"; // "Recovery Yoga" is not a ride, easy or otherwise
  if (e.category?.startsWith("RACE")) return "hard_cycling";
  if (e.type === "WeightTraining" || /strength|weights/i.test(e.name)) return "weights";
  if (/sweet ?spot/i.test(e.name)) return "sweet_spot";
  if (
    /vo2|threshold|interval|over[\s-]?under|anaerobic|sprint|ftp ?test|ramp ?test/i.test(e.name)
  ) {
    return "hard_cycling";
  }
  if (/easy|endurance|recovery|long|zone ?2|\bz2\b/i.test(e.name)) return "easy";
  if (typeof e.icu_intensity === "number") {
    // Bands mirror classifyByIF/HARD_ZONES in zones.ts: sweet spot is
    // 0.83 < IF <= 0.93; threshold and above is hard; tempo and below is easy.
    if (e.icu_intensity > 0.93) return "hard_cycling";
    if (e.icu_intensity > 0.83) return "sweet_spot";
    return "easy";
  }
  return "other";
}

// The planner only ever fills cycling days as "easy" or "hard" (the ~80/20
// split deliberately avoids "moderate" grey-zone rides), so this handles just
// those two.
function buildCyclingDescription(intensity: "easy" | "hard", targetZone?: Zone): string {
  const zoneSuffix = targetZone ? ` — target zone: ${zoneLabel(targetZone)}` : "";
  switch (intensity) {
    case "easy":
      return "Easy ride — Zone 2 recovery spin";
    case "hard":
      // Prose fallback only — hard cycling days render as a structured
      // interval session (src/workout.ts) whenever a targetZone is set, which
      // is the case on the plan path. This text surfaces just when no zone is
      // available (no distribution supplied), so keep it self-contained.
      return `Hard interval ride${zoneSuffix}`;
  }
}

// Polarized placement: consolidate stress onto "hard days" (sweet-spot +
// hard-cycling target days) so weights stack with them in the same session,
// preserving full-recovery days for easy rides or rest. Within a stacked day,
// the cycling workout precedes the weights session — interval quality suffers
// most from pre-fatigue, while heavy low-rep lifting holds up after a ride.
// The routine text (config.yaml) gives the same order plus a 6+ hour gap, and
// a stacked session is named and described as the evening one so the gap is on
// the calendar itself.
//
// The weekly long ride's day is chosen before anything else is placed (the
// latest open day that fits it). No strength session goes on that day or the
// day before it: a heavy leg session costs next-day ride quality, and the long
// ride outranks the second lift when a week is short. The one exception is a
// week that would otherwise hold no strength at all.
//
// Fatigue tiers:
//   - fresh:          hard cycling targets + weights co-locate on both
//   - moderate/fatigued: only sweet-spot is a natural hard day; weights
//                        stack with it and overflow to their own day(s)
//   - very_fatigued:  day 0 reserved for rest; sweet-spot dropped; a single
//                     strength session placed mid-week
export function schedule(input: SchedulerInput): PlannedWorkout[] {
  const {
    startDate,
    existingEvents,
    trainingLoad,
    config,
    zoneDistribution,
    rampRatePct,
    completedDates,
    weeksToRace,
  } = input;
  const days = 7;
  const { scheduling, weight_training, weight_training_taper, weight_training_cut, sweet_spot } =
    config;
  const block = activeBlock(startDate, config.blocks);
  const guardOn = rampGuardTriggered(rampRatePct, config);

  // Track zones already assigned to hard rides this week so consecutive hard
  // days target different zones (highest deficit first, then second-highest).
  // Seed with "sweet_spot" so hard-cycling days never target it: the dedicated
  // sweet-spot session (Phase 1) already covers that zone, and without this
  // mostDeficientZone can hand sweet_spot back to Phase 2 — producing a second,
  // structurally identical sweet-spot workout the same week. Hard-cycling days
  // are for the short-interval zones (threshold / VO2 / anaerobic).
  const usedHardZones = new Set<Zone>(["sweet_spot"]);
  const pickHardZone = (): Zone | undefined => {
    // A configured focus (e.g. a VO2max block) claims the first hard day
    // outright, whatever the zone distribution says; any further hard days
    // fall back to the deficit-driven pick so they never duplicate it. An
    // active season block's focus wins over the top-level setting.
    const focus = hardZoneFocusOn(startDate, config);
    if (focus && !usedHardZones.has(focus)) {
      usedHardZones.add(focus);
      return focus;
    }
    if (!zoneDistribution) return undefined;
    // Undefined once every hard zone is used (e.g. a 4th hard-cycling day after
    // threshold/vo2/anaerobic are taken): the day stays an unstructured "Hard
    // Ride" rather than duplicating a session, and never recycles sweet_spot.
    const z = mostDeficientZone(zoneDistribution, undefined, usedHardZones);
    if (z) usedHardZones.add(z);
    return z;
  };

  // Lock days that already have a planned calendar event OR a completed
  // activity — the planner only fills genuinely empty days, so a session
  // already logged today shouldn't get a duplicate piled on top of it.
  // Intervals.icu returns start_date_local with a time component (e.g.
  // "2026-04-21T00:00:00"), so normalize every source to its YYYY-MM-DD prefix
  // before comparing — otherwise occupied days never match and get double-booked.
  const dayKey = (d: string): string => d.slice(0, 10);
  // Holiday days are locked too, so no phase places a workout on them. A
  // HOLIDAY event covered by holidayDates must not itself lock its start day
  // (its span is handled here, and locking would suppress the placeholder
  // below); an uncovered one — caller has holidays disabled — locks its start
  // day exactly as before this feature existed.
  const holidaySet = new Set((input.holidayDates ?? []).map(dayKey));
  const occupiedDates = new Set([
    ...existingEvents
      .filter((e) => !(e.category === "HOLIDAY" && holidaySet.has(dayKey(e.start_date_local))))
      .filter((e) => !isYoga(e))
      .map((e) => dayKey(e.start_date_local)),
    ...(completedDates ?? []).map(dayKey),
  ]);
  const lockedDates = new Set([...occupiedDates, ...holidaySet]);
  const dates: string[] = [];
  for (let i = 0; i < days; i++) dates.push(addDays(startDate, i));
  const available = dates.map((d, i) => (lockedDates.has(d) ? -1 : i)).filter((i) => i >= 0);

  // Seed constraint state from existing events so locked days aren't invisible
  // to placement: an existing sweet-spot fills this week's quota, existing hard
  // sessions block adjacent hard placement, and existing strength sessions
  // count toward weight_sessions and min_weight_gap_days. Events shortly
  // before the window get a negative index — they participate in adjacency and
  // gap math but not in this week's quotas.
  const existingHardDays = new Set<number>();
  const existingWeightDays: number[] = [];
  const existingQualityDays = new Set<number>();
  const existingYogaDays = new Set<number>();
  let existingSweetSpots = 0;
  let existingHardRides = 0;
  // A long endurance ride already on this week's calendar must suppress the
  // promotion below — otherwise the planner promotes a second easy ride to a
  // long ride and the week ends up with two. classifyExistingEvent folds "long"
  // into the "easy" bucket, so match the name directly here. Word-boundary
  // anchors avoid false positives like "Prolonged Effort" or "Longmont Crit".
  let hasExistingLongRide = false;
  let existingLongIdx: number | undefined;
  for (const e of existingEvents) {
    if (e.category === "HOLIDAY") continue; // no training stress, and "Long weekend away" must not eat the long-ride promotion
    const idx = dayDiff(startDate, dayKey(e.start_date_local));
    if (idx >= days) continue;
    if (isYoga(e)) {
      if (idx >= 0) existingYogaDays.add(idx);
      continue;
    }
    if (idx >= 0 && /\blong\b/i.test(e.name)) {
      hasExistingLongRide = true;
      existingLongIdx = idx;
    }
    const kind = classifyExistingEvent(e);
    if (kind === "easy" || kind === "other") continue;
    existingHardDays.add(idx);
    if (kind === "weights") {
      existingWeightDays.push(idx);
    } else {
      existingQualityDays.add(idx);
      if (idx >= 0) {
        if (kind === "sweet_spot") existingSweetSpots++;
        else existingHardRides++;
      }
    }
  }

  // A quality ride already on the calendar the day after the window still
  // rules out yoga on the window's last evening (placeYoga's day-before check).
  for (const e of input.followingEvents ?? []) {
    if (dayDiff(startDate, dayKey(e.start_date_local)) !== days) continue;
    const kind = classifyExistingEvent(e);
    if (kind === "sweet_spot" || kind === "hard_cycling") existingQualityDays.add(days);
  }

  // Yoga already done inside the window counts toward the quota too, whether
  // or not a calendar event was ever written for it.
  for (const d of input.completedYogaDates ?? []) {
    const idx = dayDiff(startDate, dayKey(d));
    if (idx >= 0 && idx < days) existingYogaDays.add(idx);
  }

  // TSB sets the base tier; suppressed HRV/RHR readiness downgrades it one tier
  // (floored at "fatigued"), the same easy-bias philosophy as the ramp guard.
  const fatigue = effectiveFatigue(classifyFatigue(trainingLoad.tsb, config), input.readiness);
  // When the ramp guard fires, treat the week as moderate at best — drops
  // hard cycling targets entirely and downgrades hard fills to easy. Same
  // philosophy as the TSB-driven downgrade, just driven by CTL ramp.
  const baseIntensity = classifyIntensity(fatigue);
  const intensity: CyclingIntensity =
    guardOn && baseIntensity === "hard" ? "moderate" : baseIntensity;
  const veryFatigued = fatigue === "very_fatigued";
  // A week the guards call "back off": the ramp guard fired, readiness is
  // suppressed, or the tier is fatigued or worse. Readiness is checked directly
  // since suppression only drops a tier, so a TSB-fresh suppressed week still
  // reads "moderate". Gates both the season floor and the progression step.
  const backOff =
    guardOn ||
    input.readiness?.status === "suppressed" ||
    !(fatigue === "fresh" || fatigue === "moderate");
  const step = progressionStep(startDate, config, backOff);
  const stepField = step > 0 ? { progressionStep: step } : {};
  // Polarized stacking — co-locating weights onto a hard day — only makes sense
  // when there's capacity to absorb a concentrated stress day. On recovery
  // weeks (fatigued or worse) it just piles two hard sessions together and
  // defeats the recovery intent, so weights get their own spaced-out days.
  const stackWeightsOnHardDays = fatigue === "fresh" || fatigue === "moderate";
  const phase = classifyPhase(weeksToRace, config);
  // Taper wins over the cut: race-approach volume is already the lower of the
  // two. Inside the fueling block the cut routine keeps the heavy loads but
  // trims sets, since recovery is the scarce resource in a deficit.
  const inCut = config.fueling.enabled && isWithinBlock(startDate, config.fueling);
  // Outside both, a block may ask for the maintenance routine (in season:
  // same loads, less volume).
  const baseRoutine =
    phase === "taper"
      ? (weight_training_taper ?? weight_training)
      : inCut
        ? (weight_training_cut ?? weight_training)
        : block?.strength_routine === "maintenance"
          ? (config.weight_training_maintenance ?? weight_training)
          : weight_training;
  // `{reps}` in a routine is the main-lift rep target for this week of the
  // block (src/workout.ts strengthReps); `step` already repeats the previous
  // rung on a back-off week.
  const strengthRoutine = {
    ...baseRoutine,
    description: baseRoutine.description.replaceAll(
      "{reps}",
      strengthReps(step, block?.progression === true),
    ),
  };
  // Phase asks for a session count; fatigue can only reduce it, never inflate
  // it, and so can the bike floor: riding under a block's bike_floor_hours
  // outranks the second lift, so that week gets one.
  const blockSessions = weightSessionsOn(startDate, config);
  const fatigueSessions = veryFatigued
    ? Math.min(scheduling.weight_sessions_very_fatigued, blockSessions)
    : blockSessions;
  const bikeFloorHours = block?.bike_floor_hours;
  const floorSessions = secondLiftGate(startDate, config, input.recentRideHours).open
    ? Infinity
    : 1;
  const weightSessionsTarget = Math.min(
    phaseWeightSessions(phase, weeksToRace, config, startDate),
    fatigueSessions,
    floorSessions,
  );
  // Strength sessions already on this week's calendar consume the quota;
  // pre-window ones only constrain spacing, not the count.
  const weightSessionsRemaining = Math.max(
    0,
    weightSessionsTarget - existingWeightDays.filter((i) => i >= 0).length,
  );

  // Each day can hold multiple workouts (hard cycling + weights = one stacked
  // training day, two PlannedWorkout entries).
  const plan: PlannedWorkout[][] = Array.from({ length: days }, () => []);
  const isHardDay = (idx: number): boolean =>
    existingHardDays.has(idx) ||
    (idx >= 0 && idx < days && plan[idx].some((w) => isHard(w.type, w.intensity)));
  const isEmpty = (idx: number): boolean => plan[idx].length === 0;
  const wouldCreateBackToBack = (idx: number): boolean => isHardDay(idx - 1) || isHardDay(idx + 1);
  const respectsWeightGap = (idx: number, slots: number[]): boolean =>
    [...slots, ...existingWeightDays].every(
      (s) => Math.abs(idx - s) >= scheduling.min_weight_gap_days,
    );

  // Phase H: holiday days. Locked out of every placement phase (see
  // lockedDates), so nothing below lands on them. In "placeholder" mode each
  // holiday day that isn't already occupied by a real event or a logged
  // activity gets a zero-load optional cross-training entry, so the calendar
  // shows the planner saw the trip rather than silently going blank.
  if (config.holidays.mode === "placeholder") {
    for (let i = 0; i < days; i++) {
      if (!holidaySet.has(dates[i]) || occupiedDates.has(dates[i])) continue;
      plan[i].push(holidayPlaceholderWorkout(dates[i]));
    }
  }

  // Phase 0: when very fatigued, reserve day 0 as rest before any hard placement.
  if (veryFatigued && available.includes(0)) {
    plan[0].push({
      date: dates[0],
      type: "rest",
      name: "Rest Day",
      description: "Priority recovery — starting the week very fatigued",
      intensity: "easy",
    });
  }

  // The weekly long ride takes the latest open day that fits it (with
  // weekday_max_minutes set, a weekend day). It is chosen here, before any
  // quality or strength session is placed, and held: the ride is promoted last
  // (attachLoadTargets), so without the hold a session placed earlier could
  // take its day, and a lift could land the day before it. The pick comes
  // after Phase 0, so a very fatigued week's day-0 rest is never the held day,
  // and the day promoted at the end is always this one.
  const longMinutes = longRideMinutes(step, config);
  const fitsLongRide = (i: number): boolean => dayCapMinutes(dates[i], config) >= longMinutes;
  const plannedLongIdx = hasExistingLongRide
    ? undefined
    : [...available].reverse().find((i) => isEmpty(i) && fitsLongRide(i));
  const longIdxForSpacing = existingLongIdx ?? plannedLongIdx;
  const reservedForLongRide = (i: number): boolean => i === plannedLongIdx;
  const isLongRideDay = (i: number): boolean => i === longIdxForSpacing;
  const isDayBeforeLongRide = (i: number): boolean =>
    longIdxForSpacing !== undefined && i === longIdxForSpacing - 1;

  // Phase 1: sweet-spot (mid-week), unless very fatigued or the calendar
  // already holds one this week.
  //
  // A moderate week gets no Phase 2 hard day, so this is its only quality
  // session. With a zone focus set (e.g. a VO2 block) that slot goes to the
  // focus zone instead — otherwise every moderate week of a VO2 block would
  // ride sweet spot and no VO2 at all, and with TSB hovering near zero most
  // weeks read moderate. Fresh weeks keep both sessions; fatigued weeks keep
  // the gentler sweet spot. A hard ride already on this week's calendar covers
  // the interval side, so the slot stays sweet spot as before. A sweet spot
  // already on the calendar likewise *is* the week's one quality session, so
  // a moderate week adds no focus session on top of it (see the guard below).
  //
  // A block's secondary_zone takes the same slot on a fresh week, so a
  // threshold block still gets one VO2 dose: focus on the Phase 2 hard day,
  // secondary here. Moderate weeks keep the focus; fatigued weeks keep sweet
  // spot. Like the moderate-week focus, it needs a week with no hard ride on
  // the calendar yet: an FTP test, race or hand-added interval session already
  // is the week's interval dose, so the slot stays the lighter sweet spot.
  const noExistingHard = existingHardRides === 0;
  const moderateFocus =
    intensity === "moderate" && noExistingHard ? hardZoneFocusOn(startDate, config) : null;
  const slotZone =
    moderateFocus ??
    (intensity === "hard" && noExistingHard ? (block?.secondary_zone ?? null) : null);
  let lcIdx: number | undefined;
  if (!veryFatigued && existingSweetSpots === 0) {
    const lcCandidates = available.filter(
      (i) => isEmpty(i) && !wouldCreateBackToBack(i) && !reservedForLongRide(i),
    );
    lcIdx = lcCandidates.find((i) => i >= 2 && i <= 4) ?? lcCandidates[0];
    if (lcIdx !== undefined && slotZone) {
      usedHardZones.add(slotZone);
      plan[lcIdx].push({
        date: dates[lcIdx],
        type: "cycling",
        name: `${zoneLabel(slotZone)} Intervals`,
        description: buildCyclingDescription("hard", slotZone),
        intensity: "hard",
        targetZone: slotZone,
        ...stepField,
      });
    } else if (lcIdx !== undefined) {
      plan[lcIdx].push({
        date: dates[lcIdx],
        type: "sweet_spot",
        name: sweet_spot.name,
        description: sweet_spot.description,
        intensity: "hard",
        ...stepField,
      });
    }
  }

  // Phase 2: pre-select hard cycling target days (only when fresh enough).
  // These days will get hard cycling AND become co-location sites for weights.
  // We cap at weightSessionsTarget so every target can host a strength session.
  const hardCyclingTargets = new Set<number>();
  if (intensity === "hard") {
    for (const i of available) {
      if (hardCyclingTargets.size + existingHardRides >= scheduling.hard_cycling_days) break;
      if (!isEmpty(i)) continue;
      if (wouldCreateBackToBack(i)) continue;
      if (reservedForLongRide(i)) continue;
      // Spacing: hard cycling days follow min_weight_gap_days from each other
      // and from the sweet-spot day, so co-located weights get proper rest.
      const existingHardSpots = [lcIdx, ...hardCyclingTargets].filter(
        (x): x is number => x !== undefined,
      );
      if (!respectsWeightGap(i, existingHardSpots)) continue;
      hardCyclingTargets.add(i);
      const targetZone = pickHardZone();
      plan[i].push({
        date: dates[i],
        type: "cycling",
        name: targetZone ? `${zoneLabel(targetZone)} Intervals` : "Hard Ride",
        description: buildCyclingDescription("hard", targetZone),
        intensity: "hard",
        ...(targetZone ? { targetZone, ...stepField } : {}),
      });
    }
  }

  // Phase 3: place weights, co-locating with hard days first, then overflowing.
  // Neither kind of slot may be the long-ride day or the day before it. If that
  // leaves the whole week without strength, a last pass allows the day before
  // (never the day itself): one lift a week outranks the spacing rule, since
  // one session holds strength and zero loses it.
  const hardStackOrder = stackWeightsOnHardDays
    ? [
        ...(lcIdx !== undefined ? [lcIdx] : []),
        ...[...hardCyclingTargets].sort((a, b) => a - b),
      ].sort((a, b) => a - b)
    : [];
  const pickWeightSlots = (allowDayBeforeLong: boolean, limit: number): number[] => {
    const slots: number[] = [];
    const clearOfLongRide = (i: number): boolean =>
      !isLongRideDay(i) && (allowDayBeforeLong || !isDayBeforeLongRide(i));
    for (const i of hardStackOrder) {
      if (slots.length >= limit) break;
      if (!clearOfLongRide(i)) continue;
      if (!respectsWeightGap(i, slots)) continue;
      slots.push(i);
    }
    if (slots.length < limit) {
      // Overflow: find additional days for weights. Candidates are empty days
      // (plus hard-cycling target days that weren't picked above, but those are
      // already "full" from our POV). Very_fatigued prefers mid-week.
      const overflowCandidates = available.filter((i) => isEmpty(i) && !slots.includes(i));
      const ordered = veryFatigued
        ? [...overflowCandidates].sort((a, b) => {
            const midA = a >= 2 && a <= 4 ? 0 : 1;
            const midB = b >= 2 && b <= 4 ? 0 : 1;
            return midA - midB || a - b;
          })
        : overflowCandidates;
      for (const i of ordered) {
        if (slots.length >= limit) break;
        if (!clearOfLongRide(i)) continue;
        if (wouldCreateBackToBack(i)) continue;
        if (!respectsWeightGap(i, slots)) continue;
        slots.push(i);
      }
    }
    return slots;
  };
  let weightSlots = pickWeightSlots(false, weightSessionsRemaining);
  const weekHasStrength = weightSlots.length > 0 || existingWeightDays.some((i) => i >= 0);
  if (!weekHasStrength && weightSessionsRemaining > 0) weightSlots = pickWeightSlots(true, 1);

  for (const i of weightSlots) {
    // A lift sharing its day with a ride is the evening session: ride first,
    // lift 6+ hours later (see the ordering note on schedule()).
    const stacked = plan[i].some((w) => w.type === "cycling" || w.type === "sweet_spot");
    plan[i].push({
      date: dates[i],
      type: "weights",
      name: stacked ? `${strengthRoutine.name} — PM` : strengthRoutine.name,
      description: stacked
        ? `${STACKED_LIFT_NOTE}\n\n${strengthRoutine.description}`
        : strengthRoutine.description,
      intensity: "hard",
      durationMin: strengthRoutine.duration_minutes,
    });
  }

  // Phase 4: rest day — placed after the hardest cluster. Skipped if day 0
  // rest already exists and no natural "after hard" slot is better; in that
  // case we still try to find a second rest for recovery from the weights.
  //
  // The rest never takes the long-ride day while another open day exists: it
  // moves there, or the week goes without it. A run that finds Mon-Fri already
  // filled would otherwise rest on Sunday and lose the week's biggest ride.
  // Only a very fatigued week with no day-0 rest may take that day, and only
  // when it is the last one open, since the rest would be its only one. (The
  // week then has no long ride at all, so the lift spacing above still holds.)
  const pickRestDay = (candidates: number[]): number | undefined =>
    candidates.find((i) => isHardDay(i - 1)) ?? candidates[candidates.length - 1];
  const openDays = available.filter((i) => isEmpty(i));
  const offLongDay = openDays.filter((i) => i !== plannedLongIdx);
  const mayRestOnLongDay = veryFatigued && !available.includes(0) && offLongDay.length === 0;
  const restIdx = pickRestDay(mayRestOnLongDay ? openDays : offLongDay);
  let restDay: PlannedWorkout | undefined;
  if (restIdx !== undefined) {
    restDay = {
      date: dates[restIdx],
      type: "rest",
      name: "Rest Day",
      description: "Recovery — no planned workout",
      intensity: "easy",
    };
    plan[restIdx].push(restDay);
  }

  // Phase 5: fill every remaining empty day with an easy Zone 2 ride. Hard
  // stress is deliberately concentrated into the sweet-spot session (Phase 1)
  // and the capped hard-cycling target days (Phase 2, ≤ hard_cycling_days);
  // everything else stays easy so the week holds the ~80/20 low-intensity
  // majority. Filling these days "moderate" — the old behavior — is exactly the
  // grey-zone trap the 80/20 / polarized evidence warns against, so we don't.
  for (let i = 0; i < days; i++) {
    if (!isEmpty(i) || lockedDates.has(dates[i])) continue;
    plan[i].push({
      date: dates[i],
      type: "cycling",
      name: "Easy Ride",
      description: buildCyclingDescription("easy"),
      intensity: "easy",
    });
  }

  // Flatten, preserving date order. Within a day, cycling precedes weights
  // (see the ordering note on schedule()).
  const typeRank = (t: WorkoutType): number => {
    if (t === "rest") return 0;
    if (t === "cycling" || t === "sweet_spot") return 1;
    if (t === "yoga") return 3; // the evening session, after any ride
    return 2; // weights / travel
  };
  const out: PlannedWorkout[] = [];
  for (let i = 0; i < days; i++) {
    const sorted = [...plan[i]].sort((a, b) => typeRank(a.type) - typeRank(b.type));
    out.push(...sorted);
  }

  const longIdx = attachLoadTargets(out, config, hasExistingLongRide, longMinutes);
  const easyRide = (date: string): Partial<PlannedWorkout> => {
    const lt = config.load_targets;
    const durationMin = Math.min(lt.easy_minutes, dayCapMinutes(date, config));
    return {
      type: "cycling",
      name: "Easy Ride",
      description: buildCyclingDescription("easy"),
      intensity: "easy",
      durationMin,
      intensityFactor: lt.easy_if,
      load: Math.round((durationMin / 60) * lt.easy_if * lt.easy_if * 100),
    };
  };
  const inWindow = (e: IntervalsEvent): boolean => {
    const idx = dayDiff(startDate, dayKey(e.start_date_local));
    return idx >= 0 && idx < days;
  };

  // Partial window: when earlier runs or hand-added events already fix most of
  // the week, this run can't make up a shortfall later, so the rest day has to
  // be affordable against the whole week. If existing events plus this plan fall
  // short of holding CTL (7 x CTL), ride it. Weeks that are mostly still open
  // keep their rest, and so does a back-off week, whatever the load. So does a
  // week where a fixed day's load is unknown (a ride with no planned TSS, or a
  // completed day with no event), since it would read as 0 and look short.
  // Holiday days deliberately don't count as fixed: a trip is a reason for a
  // light week, not a shortfall to ride off.
  const fixedDays = dates.filter((d) => occupiedDates.has(d));
  const loadUnknown = (d: string): boolean => {
    const onDay = existingEvents.filter((e) => dayKey(e.start_date_local) === d && !isYoga(e));
    return (
      onDay.length === 0 ||
      onDay.some(
        (e) =>
          e.category === "WORKOUT" &&
          typeof e.icu_training_load !== "number" &&
          classifyExistingEvent(e) !== "weights",
      )
    );
  };
  if (
    restDay &&
    !backOff &&
    fixedDays.length > available.length &&
    !fixedDays.some(loadUnknown) &&
    windowTss(out, existingEvents, startDate, days) < 7 * trainingLoad.ctl
  ) {
    Object.assign(restDay, easyRide(restDay.date));
  }

  // Season floor: a block's ctl_floor lengthens easy rides when the week as
  // planned would end with CTL below it. Only on weeks the guards call fresh
  // or moderate — never on a back-off week (see `backOff` above).
  const floor = activeBlock(startDate, config.blocks)?.ctl_floor;
  if (floor !== undefined && !backOff) {
    const target = floorTargetTss(trainingLoad.ctl, floor, scheduling.max_weekly_ramp_pct);
    const shortfall = target - windowTss(out, existingEvents, startDate, days);
    if (shortfall > 0) extendEasyRides(out, longIdx, shortfall, config);
  }

  // Bike floor, planned side: a second lift on a day of its own takes that day
  // from the bike. If the week's planned ride time then falls under the block's
  // bike_floor_hours, the later such lift becomes an easy ride. Stacked lifts
  // cost no ride time and are left alone. Abstains when a fixed day's ride time
  // is unknown (a completed day, or a calendar ride with no planned duration),
  // since that would read as zero hours and cut a lift the week had room for.
  // Runs after the rest-day conversion and the season floor above, which both
  // add ride time, so the week is judged by what it will actually hold; and
  // before the priority pass, so a lift turned into a ride ranks as a ride.
  if (bikeFloorHours !== undefined) {
    const fixedEvents = existingEvents.filter(
      (e) =>
        inWindow(e) &&
        e.category === "WORKOUT" &&
        !isYoga(e) &&
        classifyExistingEvent(e) !== "weights",
    );
    const unknown =
      fixedEvents.some((e) => typeof e.moving_time !== "number") ||
      (completedDates ?? []).some((d) => dates.includes(dayKey(d)));
    const isRide = (w: PlannedWorkout): boolean => w.type === "cycling" || w.type === "sweet_spot";
    const rideMinutes =
      out.filter(isRide).reduce((s, w) => s + (w.durationMin ?? 0), 0) +
      fixedEvents.reduce((s, e) => s + (e.moving_time ?? 0) / 60, 0);
    const plannedLifts = out.filter((w) => w.type === "weights");
    const ownDayLifts = plannedLifts.filter(
      (l) => !out.some((w) => w.date === l.date && isRide(w)),
    );
    const liftsThisWeek = plannedLifts.length + existingWeightDays.filter((i) => i >= 0).length;
    const dropped = ownDayLifts[ownDayLifts.length - 1];
    if (!unknown && dropped && liftsThisWeek >= 2 && rideMinutes < bikeFloorHours * 60) {
      Object.assign(dropped, easyRide(dropped.date));
    }
  }

  // Cutting order (PRIORITY_LABELS). A lift already on this week's calendar is
  // the first lift, so every one planned here is then the optional one. Lifts
  // from before the window don't count: the ranking is of the 7 days planned.
  let liftsSeen = existingWeightDays.filter((i) => i >= 0).length;
  out.forEach((w, i) => {
    if (w.type === "rest" || w.type === "travel") return;
    if (w.type === "weights") {
      w.priority = liftsSeen++ === 0 ? 3 : 5;
      if (w.priority === 5) {
        w.name = `${w.name} (optional)`;
        w.description = `${OPTIONAL_LIFT_NOTE}\n\n${w.description}`;
      }
    } else if (w.type === "sweet_spot" || w.intensity === "hard") {
      w.priority = 1;
    } else {
      w.priority = i === longIdx ? 2 : 4;
    }
  });

  // Phase Y: yoga. Runs last, on the finished week, so it sees every lift,
  // quality ride and rest day where it will actually be. Inserted after the
  // priority pass, which indexes `out` by position.
  if (config.yoga.enabled) {
    const yoga = placeYoga(out, dates, available, existingQualityDays, existingYogaDays, config);
    out.push(...yoga);
    // Stable sort: same-day entries keep their order, and yoga (pushed last)
    // stays after the day's ride, as the evening session.
    out.sort((a, b) => a.date.localeCompare(b.date));
  }
  return out;
}

// Pick the week's yoga days and build their entries. A day qualifies when it
// is open to the planner, holds no lift or quality ride (yoga is recovery, not
// a third session stacked on a hard day), is not the day before a quality
// ride, and has no yoga already. Rest days go first, then easy rides, then the
// long ride; non-adjacent days are preferred so sessions spread across the
// week, and adjacent ones are used only when the quota can't be met otherwise.
// Yoga already on the calendar this week counts toward the quota.
function placeYoga(
  out: PlannedWorkout[],
  dates: string[],
  available: number[],
  existingQualityDays: Set<number>,
  existingYogaDays: Set<number>,
  config: Config,
): PlannedWorkout[] {
  const yogaCfg = config.yoga;
  const remaining = yogaCfg.sessions_per_week - existingYogaDays.size;
  if (remaining <= 0) return [];
  const onDay = (i: number): PlannedWorkout[] => out.filter((w) => w.date === dates[i]);
  const isQuality = (w: PlannedWorkout): boolean =>
    w.type === "sweet_spot" || (w.type === "cycling" && w.intensity === "hard");
  const qualityDay = (i: number): boolean =>
    existingQualityDays.has(i) || (i >= 0 && i < dates.length && onDay(i).some(isQuality));
  const rank = (i: number): number => {
    const ws = onDay(i);
    if (ws.length === 0 || ws.every((w) => w.type === "rest")) return 0;
    if (ws.some((w) => w.priority === 2)) return 2; // the long ride
    return 1;
  };
  const candidates = available
    .filter((i) => {
      const ws = onDay(i);
      if (existingYogaDays.has(i)) return false;
      if (ws.some((w) => w.type === "weights" || w.type === "travel" || isQuality(w))) return false;
      return !qualityDay(i + 1);
    })
    .sort((a, b) => rank(a) - rank(b) || a - b);

  const chosen: number[] = [];
  const taken = (): number[] => [...chosen, ...existingYogaDays];
  for (const spread of [true, false]) {
    for (const i of candidates) {
      if (chosen.length >= remaining) break;
      if (chosen.includes(i)) continue;
      if (spread && taken().some((j) => Math.abs(i - j) < 2)) continue;
      chosen.push(i);
    }
  }
  return chosen.map((i) => ({
    date: dates[i],
    type: "yoga" as const,
    name: yogaCfg.name,
    description: yogaCfg.description,
    intensity: "easy" as const,
    durationMin: yogaCfg.duration_minutes,
    priority: 6,
  }));
}

// Longest an easy, long or unstructured hard ride may run on `date`: scheduling.weekday_max_minutes
// Mon-Fri (a work day can't fit a 3-hour ride), unlimited on the weekend or
// when unset. Bare YYYY-MM-DD parses as UTC midnight, so getUTCDay is the
// calendar weekday regardless of host timezone.
function dayCapMinutes(date: string, config: Config): number {
  const cap = config.scheduling.weekday_max_minutes;
  if (cap == null) return Infinity;
  const dow = new Date(date.slice(0, 10)).getUTCDay();
  return dow === 0 || dow === 6 ? Infinity : cap;
}

// Spread `shortfallTss` of extra load across the week's standard easy rides —
// never the long ride (its length is a durability choice, not a volume knob)
// and never by adding intensity, so the 80/20 split holds. Each ride grows
// evenly in 5-minute steps up to its ceiling: load_targets.easy_max_minutes,
// and on a work day weekday_max_minutes. Minutes a ride can't take because it
// hit its ceiling roll over to the rides that still have room (in practice the
// weekend); a shortfall bigger than every ceiling allows is left unmet rather
// than forced.
function extendEasyRides(
  out: PlannedWorkout[],
  longIdx: number,
  shortfallTss: number,
  config: Config,
): void {
  const lt = config.load_targets;
  const easy = out.filter(
    (w, i) => i !== longIdx && w.type === "cycling" && w.intensity === "easy",
  );
  if (easy.length === 0) return;
  const tssPerMin = (lt.easy_if * lt.easy_if * 100) / 60;
  const ceiling = (w: PlannedWorkout): number =>
    Math.min(lt.easy_max_minutes, dayCapMinutes(w.date, config));
  for (const w of easy) w.durationMin = Math.min(w.durationMin ?? lt.easy_minutes, ceiling(w));
  let remaining = shortfallTss / tssPerMin;
  for (;;) {
    const open = easy.filter((w) => w.durationMin! < ceiling(w));
    if (remaining <= 0 || open.length === 0) break;
    const perRide = Math.ceil(remaining / open.length / 5) * 5;
    for (const w of open) {
      const add = Math.min(perRide, ceiling(w) - w.durationMin!);
      w.durationMin! += add;
      remaining -= add;
    }
  }
  for (const w of easy) {
    w.load = Math.round((w.durationMin! / 60) * lt.easy_if * lt.easy_if * 100);
  }
}

// Attach planned-load targets (TSS / duration / IF) to each generated workout so
// the calendar shows them and Intervals.icu folds them into the planned CTL
// curve. TSS = (minutes / 60) * IF^2 * 100. The latest easy ride of the week is
// promoted to the single long endurance ride (century durability) — a longer
// duration at the same easy IF — unless one is already on the calendar
// (hasExistingLongRide), in which case no new ride is promoted so the week
// keeps exactly one long ride. Weights get a duration only (no TSS/IF), which
// matches how Intervals.icu treats WeightTraining.
//
// Sweet-spot and zoned hard days are sized from the structured session that
// will be pushed — its step minutes and estimated IF — not from config
// constants. A flat "75 min @ 0.88" stood in for every hard day, which put a
// 52-min VO2 session at ~97 TSS instead of ~66, overstating planned CTL (and
// so under-reading a ctl_floor shortfall) and over-feeding the day by ~300 kcal
// in the fuelling block. hard_if/hard_minutes remain only for an unzoned
// "Hard Ride", which has no structure to measure.
// Returns the index of the promoted long ride, or -1 when none was promoted.
function attachLoadTargets(
  out: PlannedWorkout[],
  config: Config,
  hasExistingLongRide = false,
  longMinutes = config.load_targets.long_minutes,
): number {
  const lt = config.load_targets;
  const tss = (min: number, ifv: number): number => Math.round((min / 60) * ifv * ifv * 100);
  const sizeFrom = (w: PlannedWorkout, s: StructuredWorkout): void => {
    w.durationMin = s.minutes;
    w.intensityFactor = s.intensityFactor;
    w.load = tss(s.minutes, s.intensityFactor);
  };

  // Promote the last easy cycling ride to the weekly long ride, unless the
  // calendar already holds one this week. Only a day whose cap fits the long
  // ride qualifies, so with weekday_max_minutes set it lands on the weekend;
  // a week with no such easy day gets no long ride rather than a capped one.
  let longIdx = -1;
  if (!hasExistingLongRide) {
    for (let i = 0; i < out.length; i++) {
      if (
        out[i].type === "cycling" &&
        out[i].intensity === "easy" &&
        dayCapMinutes(out[i].date, config) >= longMinutes
      )
        longIdx = i;
    }
  }

  for (let i = 0; i < out.length; i++) {
    const w = out[i];
    // Travel placeholders keep their fixed duration and stay load-free: a
    // holiday day must not count toward planned CTL.
    if (w.type === "rest" || w.type === "travel" || w.type === "yoga") continue;
    if (w.type === "weights") {
      w.durationMin = w.durationMin ?? config.weight_training.duration_minutes;
      continue;
    }
    if (w.type === "sweet_spot") {
      sizeFrom(w, sweetSpotWorkout(w.progressionStep));
      continue;
    }
    // cycling
    if (w.intensity === "easy") {
      const isLong = i === longIdx;
      w.durationMin = isLong
        ? longMinutes
        : Math.min(lt.easy_minutes, dayCapMinutes(w.date, config));
      w.intensityFactor = lt.easy_if;
      w.load = tss(w.durationMin, lt.easy_if);
      if (isLong) {
        w.name = "Long Endurance Ride";
        w.description = `Weekly long endurance ride — steady Zone 2, ~${(longMinutes / 60).toFixed(1)}h. Practice century fueling (~60-90g carb/hr). The durability anchor of the week.`;
      }
    } else if (w.targetZone) {
      sizeFrom(w, hardIntervalWorkout(w.targetZone, w.progressionStep));
    } else {
      w.durationMin = Math.min(lt.hard_minutes, dayCapMinutes(w.date, config));
      w.intensityFactor = lt.hard_if;
      w.load = tss(w.durationMin, lt.hard_if);
    }
  }
  return longIdx;
}
