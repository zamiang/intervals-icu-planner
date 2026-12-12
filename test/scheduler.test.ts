import { describe, it, expect } from "vitest";
import {
  schedule,
  classifyFatigue,
  classifyExistingEvent,
  rampGuardTriggered,
  classifyPhase,
  phaseWeightSessions,
  downgradeOneTier,
  STACKED_LIFT_NOTE,
  OPTIONAL_LIFT_NOTE,
  isYoga,
} from "../src/scheduler.js";
import { emptyDistribution, zoneLabel } from "../src/zones.js";
import { computeReadiness, type ReadinessSignal } from "../src/readiness.js";
import { projectCtl, windowTss } from "../src/blocks.js";
import { workoutToEvent } from "../src/cli.js";
import type {
  SchedulerInput,
  IntervalsEvent,
  Config,
  PlannedWorkout,
  WellnessEntry,
} from "../src/types.js";

// A lift stacked on a ride day is named as the evening session, and the
// week's second lift as optional.
const routineName = (w: PlannedWorkout): string =>
  w.name.replace(/ \(optional\)$/, "").replace(/ — PM$/, "");

function isHardEntry(w: PlannedWorkout): boolean {
  return w.type === "weights" || w.type === "sweet_spot" || w.intensity === "hard";
}

const BASE_CONFIG: Config = {
  weight_training: {
    name: "Strength",
    duration_minutes: 60,
    description: "Squat, deadlift, etc.",
  },
  sweet_spot: {
    name: "Sweet Spot Intervals",
    duration_minutes: 60,
    description: "4x10min at 60rpm",
  },
  scheduling: {
    tsb_fresh: 5,
    tsb_fatigued: -10,
    tsb_very_fatigued: -20,
    weight_sessions: 2,
    weight_sessions_very_fatigued: 1,
    weight_sessions_taper: 1,
    min_weight_gap_days: 2,
    max_weekly_ramp_pct: 7,
    hard_cycling_days: 1,
    hard_zone_focus: null,
    weekday_max_minutes: null,
  },
  fueling: {
    enabled: false,
    start_date: null,
    end_date: null,
    daily_deficit_kcal: 550,
    fuel_day_addback_kcal: 400,
    deficit_day_extra_kcal: 150,
    min_kcal: 1800,
    protein_g_per_kg: 2.2,
    fat_g_per_kg: 0.8,
    non_exercise_multiplier: 1.35,
    weights_kcal_per_hour: 300,
    avg_power_factor: 0.9,
    low_carb_max_minutes: 90,
    hard_min_if: 0.75,
    long_min_minutes: 150,
    hard_carb_g_per_hour: [30, 60],
    moderate_carb_g_per_hour: [60, 75],
    long_carb_g_per_hour: [60, 90],
    caffeine_mg_per_kg: 0,
    meals: { deficit_day: [], fuel_day: [], fuelled_ride: [] },
  },
  load_targets: {
    easy_if: 0.62,
    easy_minutes: 75,
    easy_max_minutes: 120,
    long_minutes: 180,
    long_max_minutes: 180,
    hard_if: 0.88,
    hard_minutes: 75,
  },
  periodization: {
    taper_weeks: 4,
    taper_zero_weeks: 1,
    race_date: null,
  },
  ftp_sync: {
    enabled: true,
    max_change_pct: 10,
  },
  holidays: {
    enabled: true,
    mode: "skip",
    lookback_days: 60,
  },
  yoga: {
    enabled: false,
    sessions_per_week: 2,
    name: "Yoga",
    duration_minutes: 45,
    description: "Gentle flow",
  },
  readiness: {
    enabled: true,
    recent_days: 4,
    baseline_days: 28,
    min_baseline_samples: 14,
    hrv_drop_sd: 1.5,
    rhr_rise_bpm: 7,
    rhr_artifact_bpm: 25,
    steps_enabled: true,
    step_threshold: 12000,
    step_lookback_days: 7,
    step_days_required: 4,
    min_step_samples: 5,
    vent_enabled: true,
    vent_recent_days: 7,
    vent_baseline_days: 42,
    vent_min_recent_rides: 2,
    vent_min_baseline_rides: 5,
    vent_drop_pct: 12,
    vent_epoch_start: null,
  },
};

function makeInput(overrides: Partial<SchedulerInput> = {}): SchedulerInput {
  return {
    startDate: "2026-04-20",
    existingEvents: [],
    trainingLoad: { ctl: 50, atl: 45, tsb: 5 },
    config: BASE_CONFIG,
    ...overrides,
  };
}

describe("schedule", () => {
  it("covers all 7 distinct dates in the week", () => {
    const result = schedule(makeInput());
    const distinctDates = new Set(result.map((w) => w.date));
    expect(distinctDates.size).toBe(7);
    expect(distinctDates.has("2026-04-20")).toBe(true);
    expect(distinctDates.has("2026-04-26")).toBe(true);
  });

  it("includes exactly 1 sweet-spot session", () => {
    const result = schedule(makeInput());
    const lc = result.filter((w) => w.type === "sweet_spot");
    expect(lc).toHaveLength(1);
  });

  it("includes exactly 2 weight training sessions", () => {
    const result = schedule(makeInput());
    const wt = result.filter((w) => w.type === "weights");
    expect(wt).toHaveLength(2);
  });

  it("includes at least 1 rest day", () => {
    const result = schedule(makeInput());
    const rest = result.filter((w) => w.type === "rest");
    expect(rest.length).toBeGreaterThanOrEqual(1);
  });

  it("spaces weight sessions at least 2 days apart", () => {
    const result = schedule(makeInput());
    const weightDates = result.filter((w) => w.type === "weights").map((w) => w.date);
    expect(weightDates).toHaveLength(2);
    const diffDays =
      (new Date(weightDates[1]).getTime() - new Date(weightDates[0]).getTime()) /
      (1000 * 60 * 60 * 24);
    expect(diffDays).toBeGreaterThanOrEqual(2);
  });

  it("does not schedule hard workouts on consecutive dates", () => {
    const result = schedule(makeInput());
    const hardDates = new Set(result.filter((w) => isHardEntry(w)).map((w) => w.date));
    const sorted = [...hardDates].sort();
    for (let i = 1; i < sorted.length; i++) {
      const diff =
        (new Date(sorted[i]).getTime() - new Date(sorted[i - 1]).getTime()) / (1000 * 60 * 60 * 24);
      if (diff === 1) {
        throw new Error(`Back-to-back hard dates: ${sorted[i - 1]} and ${sorted[i]}`);
      }
    }
  });

  it("respects existing events — does not overwrite them", () => {
    const existing: IntervalsEvent[] = [
      {
        id: 1,
        start_date_local: "2026-04-21",
        name: "Group Ride",
        category: "WORKOUT",
        type: "Ride",
      },
    ];
    const result = schedule(makeInput({ existingEvents: existing }));
    const tue = result.find((w) => w.date === "2026-04-21");
    // Should not be overwritten — no planned workout on that day
    expect(tue).toBeUndefined();
  });

  it("locks days when existing events carry a time suffix (T00:00:00)", () => {
    // Intervals.icu returns start_date_local with a time component, e.g.
    // "2026-04-21T00:00:00". The lock check must compare on the date prefix, or
    // it silently double-books days that already have events.
    const existing: IntervalsEvent[] = [
      {
        id: 1,
        start_date_local: "2026-04-21T00:00:00",
        name: "Group Ride",
        category: "WORKOUT",
        type: "Ride",
      },
    ];
    const result = schedule(makeInput({ existingEvents: existing }));
    const onLockedDay = result.filter((w) => w.date === "2026-04-21");
    expect(onLockedDay).toHaveLength(0);
  });

  it("locks days from completedDates that carry a time suffix", () => {
    // completedDates normally arrives pre-trimmed from the CLI, but the
    // scheduler normalizes it too — prove the timestamp path locks its day.
    const result = schedule(makeInput({ completedDates: ["2026-04-21T00:00:00"] }));
    const onLockedDay = result.filter((w) => w.date === "2026-04-21");
    expect(onLockedDay).toHaveLength(0);
  });

  it("schedules easy rides when fatigued (low TSB)", () => {
    const result = schedule(
      makeInput({
        trainingLoad: { ctl: 50, atl: 70, tsb: -15 },
      }),
    );
    const cycling = result.filter((w) => w.type === "cycling");
    for (const ride of cycling) {
      expect(ride.intensity).toBe("easy");
    }
  });

  it("returns an empty plan when every day is already locked", () => {
    const existing: IntervalsEvent[] = [];
    for (let i = 0; i < 7; i++) {
      // Stay in UTC end-to-end (bare "YYYY-MM-DD" parses as UTC midnight, and
      // toISOString formats in UTC). Parsing "T00:00:00" as *local* time here
      // shifted every date back a day on UTC+ hosts, leaving 2026-04-26
      // unlocked and the test timezone-dependent.
      const d = new Date("2026-04-20");
      d.setUTCDate(d.getUTCDate() + i);
      existing.push({
        id: i + 1,
        start_date_local: d.toISOString().slice(0, 10),
        name: "Existing",
        category: "WORKOUT",
        type: "Ride",
      });
    }
    const result = schedule(makeInput({ existingEvents: existing }));
    expect(result).toHaveLength(0);
  });

  it("fills non-quality cycling with easy Zone 2 when TSB is between thresholds", () => {
    const result = schedule(
      makeInput({
        trainingLoad: { ctl: 50, atl: 52, tsb: 0 },
      }),
    );
    const cycling = result.filter((w) => w.type === "cycling");
    expect(cycling.length).toBeGreaterThan(0);
    // 80/20 policy: a moderate-TSB week has no hard cycling targets, so every
    // filled ride is easy — never the grey-zone "moderate".
    for (const ride of cycling) {
      expect(ride.intensity).toBe("easy");
    }
  });

  it("treats TSB exactly at tsb_fresh as moderate fatigue → all-easy fills", () => {
    const result = schedule(
      makeInput({
        // tsb_fresh is 5; classifyFatigue uses strict `>`, so 5 is moderate,
        // which means no hard cycling targets and an all-easy cycling fill.
        trainingLoad: { ctl: 50, atl: 45, tsb: 5 },
      }),
    );
    const cycling = result.filter((w) => w.type === "cycling");
    expect(cycling.length).toBeGreaterThan(0);
    for (const ride of cycling) {
      expect(ride.intensity).toBe("easy");
    }
  });

  it("fills non-quality cycling days with easy Zone 2, never moderate (80/20 base)", () => {
    const result = schedule(
      makeInput({
        trainingLoad: { ctl: 50, atl: 60, tsb: -10 },
      }),
    );
    const cycling = result.filter((w) => w.type === "cycling");
    expect(cycling.length).toBeGreaterThan(0);
    for (const ride of cycling) {
      expect(ride.intensity).toBe("easy");
    }
  });

  it("degrades gracefully when most days are locked", () => {
    // Only dates[1] and dates[3] open; algorithm must not crash and must
    // return only what fits (no duplicate placements, no events on locked dates).
    const existing: IntervalsEvent[] = [
      "2026-04-20",
      "2026-04-22",
      "2026-04-24",
      "2026-04-25",
      "2026-04-26",
    ].map((d, i) => ({
      id: i + 1,
      start_date_local: d,
      name: "Existing",
      category: "WORKOUT",
      type: "Ride",
    }));

    const result = schedule(makeInput({ existingEvents: existing }));

    const distinctDates = new Set(result.map((w) => w.date));
    expect(distinctDates.size).toBeLessThanOrEqual(2);
    for (const w of result) {
      expect(["2026-04-21", "2026-04-23"]).toContain(w.date);
    }
  });

  describe("weights co-location (polarized stacking)", () => {
    const freshLoad = { ctl: 50, atl: 40, tsb: 10 };

    it("co-locates at least one weights session with the sweet-spot day", () => {
      const result = schedule(makeInput());
      const lcDate = result.find((w) => w.type === "sweet_spot")?.date;
      const weightDates = new Set(result.filter((w) => w.type === "weights").map((w) => w.date));
      expect(lcDate).toBeDefined();
      expect(weightDates.has(lcDate!)).toBe(true);
    });

    it("places cycling before weights on the same date", () => {
      const result = schedule(makeInput({ trainingLoad: freshLoad }));
      // Find a date with both cycling (any intensity) and weights
      const byDate = new Map<string, PlannedWorkout[]>();
      for (const w of result) {
        const arr = byDate.get(w.date) ?? [];
        arr.push(w);
        byDate.set(w.date, arr);
      }
      let checked = 0;
      for (const [, entries] of byDate) {
        const cyclingTypes = new Set(["cycling", "sweet_spot"]);
        const hasCycling = entries.some((w) => cyclingTypes.has(w.type));
        const hasWeights = entries.some((w) => w.type === "weights");
        if (hasCycling && hasWeights) {
          const cyclingIdx = entries.findIndex((w) => cyclingTypes.has(w.type));
          const weightsIdx = entries.findIndex((w) => w.type === "weights");
          expect(cyclingIdx).toBeLessThan(weightsIdx);
          checked++;
        }
      }
      expect(checked).toBeGreaterThan(0);
    });

    it("when fresh, both weights sessions land on hard-training days", () => {
      const result = schedule(makeInput({ trainingLoad: freshLoad }));
      const weightDates = result.filter((w) => w.type === "weights").map((w) => w.date);
      expect(weightDates).toHaveLength(2);
      for (const d of weightDates) {
        const sameDay = result.filter((w) => w.date === d);
        const hasHardPartner = sameDay.some((w) => w.type !== "weights" && isHardEntry(w));
        expect(hasHardPartner).toBe(true);
      }
    });
  });

  describe("very fatigued (TSB below tsb_very_fatigued)", () => {
    const veryFatiguedLoad = { ctl: 56, atl: 86, tsb: -30 };

    it("drops the sweet-spot session entirely", () => {
      const result = schedule(makeInput({ trainingLoad: veryFatiguedLoad }));
      expect(result.filter((w) => w.type === "sweet_spot")).toHaveLength(0);
    });

    it("reduces weight sessions to weight_sessions_very_fatigued", () => {
      const result = schedule(makeInput({ trainingLoad: veryFatiguedLoad }));
      expect(result.filter((w) => w.type === "weights")).toHaveLength(1);
    });

    it("keeps all cycling at easy intensity", () => {
      const result = schedule(makeInput({ trainingLoad: veryFatiguedLoad }));
      const cycling = result.filter((w) => w.type === "cycling");
      for (const ride of cycling) {
        expect(ride.intensity).toBe("easy");
      }
    });

    it("places rest on day 0 (starts the week with recovery)", () => {
      const result = schedule(makeInput({ trainingLoad: veryFatiguedLoad }));
      const day0 = result.find((w) => w.date === "2026-04-20");
      expect(day0?.type).toBe("rest");
    });

    it("places the weights session mid-week, not on day 0 or 1", () => {
      const result = schedule(makeInput({ trainingLoad: veryFatiguedLoad }));
      const weightsDay = result.find((w) => w.type === "weights")?.date;
      expect(weightsDay).toBeDefined();
      expect(["2026-04-22", "2026-04-23", "2026-04-24"]).toContain(weightsDay!);
    });

    it("adds a second rest day after the weights session", () => {
      const result = schedule(makeInput({ trainingLoad: veryFatiguedLoad }));
      const rests = result.filter((w) => w.type === "rest");
      expect(rests.length).toBeGreaterThanOrEqual(2);
      const weightsIdx = result.findIndex((w) => w.type === "weights");
      expect(weightsIdx).toBeGreaterThan(0);
      expect(result[weightsIdx + 1]?.type).toBe("rest");
    });

    it("skips the priority day-0 rest if day 0 is already locked", () => {
      const existing: IntervalsEvent[] = [
        {
          id: 1,
          start_date_local: "2026-04-20",
          name: "Locked Ride",
          category: "WORKOUT",
          type: "Ride",
        },
      ];
      const result = schedule(
        makeInput({ trainingLoad: veryFatiguedLoad, existingEvents: existing }),
      );
      expect(result.find((w) => w.date === "2026-04-20")).toBeUndefined();
      expect(result.filter((w) => w.type === "weights")).toHaveLength(1);
    });
  });

  describe("completed-activity awareness", () => {
    it("locks dates that already have a completed activity (not just calendar events)", () => {
      // Already trained today (e.g. a ride logged as an activity, not a planned
      // calendar event). The scheduler must not pile another session on it.
      const result = schedule(makeInput({ completedDates: ["2026-04-20"] }));
      expect(result.find((w) => w.date === "2026-04-20")).toBeUndefined();
    });

    it("locks completed dates in addition to existing calendar events", () => {
      const existing: IntervalsEvent[] = [
        {
          id: 1,
          start_date_local: "2026-04-21",
          name: "Group Ride",
          category: "WORKOUT",
          type: "Ride",
        },
      ];
      const result = schedule(
        makeInput({ existingEvents: existing, completedDates: ["2026-04-20"] }),
      );
      expect(result.find((w) => w.date === "2026-04-20")).toBeUndefined();
      expect(result.find((w) => w.date === "2026-04-21")).toBeUndefined();
    });
  });

  describe("no hard stacking on recovery weeks", () => {
    const fatiguedLoad = { ctl: 50, atl: 70, tsb: -15 };

    it("does not co-locate weights on the sweet-spot day when fatigued", () => {
      const result = schedule(makeInput({ trainingLoad: fatiguedLoad }));
      const lcDate = result.find((w) => w.type === "sweet_spot")?.date;
      expect(lcDate).toBeDefined();
      const sameDay = result.filter((w) => w.date === lcDate);
      expect(sameDay.some((w) => w.type === "weights")).toBe(false);
    });

    it("never places two hard sessions on the same day when fatigued", () => {
      const result = schedule(makeInput({ trainingLoad: fatiguedLoad }));
      const byDate = new Map<string, number>();
      for (const w of result) {
        if (isHardEntry(w)) byDate.set(w.date, (byDate.get(w.date) ?? 0) + 1);
      }
      for (const [, count] of byDate) {
        expect(count).toBeLessThanOrEqual(1);
      }
    });

    it("still places both weight sessions when fatigued", () => {
      const result = schedule(makeInput({ trainingLoad: fatiguedLoad }));
      expect(result.filter((w) => w.type === "weights")).toHaveLength(2);
    });
  });

  describe("ramp guard", () => {
    const freshLoad = { ctl: 50, atl: 40, tsb: 10 };

    it("does not fire when rampRatePct is undefined", () => {
      const result = schedule(makeInput({ trainingLoad: freshLoad }));
      const hardRides = result.filter((w) => w.type === "cycling" && w.intensity === "hard");
      expect(hardRides.length).toBeGreaterThan(0);
    });

    it("does not fire when rampRatePct is at or below threshold", () => {
      const result = schedule(makeInput({ trainingLoad: freshLoad, rampRatePct: 7 }));
      const hardRides = result.filter((w) => w.type === "cycling" && w.intensity === "hard");
      expect(hardRides.length).toBeGreaterThan(0);
    });

    it("downgrades all hard cycling to non-hard when ramp exceeds threshold", () => {
      const result = schedule(makeInput({ trainingLoad: freshLoad, rampRatePct: 9.5 }));
      const cycling = result.filter((w) => w.type === "cycling");
      expect(cycling.length).toBeGreaterThan(0);
      for (const ride of cycling) {
        expect(ride.intensity).not.toBe("hard");
      }
    });

    it("still places weight + sweet-spot sessions when guard fires", () => {
      const result = schedule(makeInput({ trainingLoad: freshLoad, rampRatePct: 9.5 }));
      // Guard only affects cycling intensity, not strength/sweet-spot cadence.
      expect(result.filter((w) => w.type === "sweet_spot")).toHaveLength(1);
      expect(result.filter((w) => w.type === "weights")).toHaveLength(2);
    });
  });

  describe("readiness downgrade", () => {
    const freshLoad = { ctl: 50, atl: 40, tsb: 12 }; // fresh

    it("drops hard cycling to non-hard when readiness is suppressed on a fresh week", () => {
      const baseline = schedule(makeInput({ trainingLoad: freshLoad }));
      expect(baseline.some((w) => w.type === "cycling" && w.intensity === "hard")).toBe(true);

      const suppressed = schedule(
        makeInput({ trainingLoad: freshLoad, readiness: { status: "suppressed" } }),
      );
      for (const ride of suppressed.filter((w) => w.type === "cycling")) {
        expect(ride.intensity).not.toBe("hard");
      }
    });

    it("suppresses a TSB-fresh week end-to-end from steps alone (the Alaska-trip case)", () => {
      // 2026-09-07: TSB +23.5 read "fresh" because a nine-day hiking trip
      // carries no logged TSS. Runs computeReadiness over a real-shaped wellness
      // range and feeds the result to schedule(), so this pins the whole path —
      // not just the scheduler's reaction to a hand-made signal.
      const wellness: WellnessEntry[] = [];
      for (let i = 0; i < 32; i++) {
        const d = new Date(Date.UTC(2026, 7, 7) + i * 86_400_000); // 2026-08-07 .. 09-07
        const date = d.toISOString().slice(0, 10);
        // HRV and resting HR held flat at baseline so only steps can fire here.
        // Steps sit at a normal ~6.5k until the trip starts on 08-30.
        wellness.push({
          date,
          ctl: 45,
          atl: 22,
          tsb: 23.5,
          hrvSDNN: i % 2 === 0 ? 55 : 61,
          restingHR: 52,
          steps: date >= "2026-08-30" ? 16000 : 6500,
        });
      }
      const readiness = computeReadiness(wellness, BASE_CONFIG);
      expect(readiness.status).toBe("suppressed");
      expect(readiness.reason).toContain("steps");

      const week = schedule(
        makeInput({ trainingLoad: { ctl: 45, atl: 22, tsb: 23.5 }, readiness }),
      );
      for (const ride of week.filter((w) => w.type === "cycling")) {
        expect(ride.intensity).not.toBe("hard");
      }
    });

    it("does not change the week when readiness is normal", () => {
      const normal = schedule(
        makeInput({ trainingLoad: freshLoad, readiness: { status: "normal" } }),
      );
      expect(normal.some((w) => w.type === "cycling" && w.intensity === "hard")).toBe(true);
    });

    it("never deepens into the very_fatigued protocol from readiness alone", () => {
      // fatigued TSB downgraded by readiness stays fatigued (floor), so a
      // sweet-spot session is still scheduled rather than dropped.
      const fatiguedLoad = { ctl: 50, atl: 65, tsb: -15 };
      const result = schedule(
        makeInput({ trainingLoad: fatiguedLoad, readiness: { status: "suppressed" } }),
      );
      expect(result.filter((w) => w.type === "sweet_spot")).toHaveLength(1);
    });

    it("does not stack with the ramp guard — a suppressed fresh+ramp week equals a plain moderate week", () => {
      // fresh TSB → suppressed downgrades to moderate; classifyIntensity is then
      // "moderate", so the ramp guard's `baseIntensity === "hard"` check is
      // already false. The two guards must not compound into something harsher
      // than a normal moderate week.
      const suppressedFreshRamp = schedule(
        makeInput({
          trainingLoad: freshLoad,
          readiness: { status: "suppressed" },
          rampRatePct: 9.5,
        }),
      );
      const plainModerate = schedule(makeInput({ trainingLoad: { ctl: 50, atl: 50, tsb: 0 } }));
      expect(suppressedFreshRamp).toEqual(plainModerate);
      expect(suppressedFreshRamp.some((w) => w.type === "cycling" && w.intensity === "hard")).toBe(
        false,
      );
    });

    it("leaves a very_fatigued week's plan byte-for-byte unchanged when suppressed", () => {
      // very_fatigued is already the floor: a suppressed signal must not deepen
      // the protocol. The whole plan (day-0 rest, single weights, no sweet-spot,
      // all-easy cycling) should match the no-readiness baseline exactly.
      const veryFatiguedLoad = { ctl: 50, atl: 75, tsb: -25 };
      const base = schedule(makeInput({ trainingLoad: veryFatiguedLoad }));
      const suppressed = schedule(
        makeInput({ trainingLoad: veryFatiguedLoad, readiness: { status: "suppressed" } }),
      );
      expect(suppressed).toEqual(base);
      // And sanity-check the very_fatigued shape itself.
      expect(suppressed[0].type).toBe("rest");
      expect(suppressed.filter((w) => w.type === "sweet_spot")).toHaveLength(0);
      expect(suppressed.filter((w) => w.type === "weights")).toHaveLength(1);
    });
  });

  describe("downgradeOneTier", () => {
    it("steps fresh→moderate and moderate→fatigued", () => {
      expect(downgradeOneTier("fresh")).toBe("moderate");
      expect(downgradeOneTier("moderate")).toBe("fatigued");
    });
    it("floors at fatigued — fatigued and very_fatigued are unchanged", () => {
      expect(downgradeOneTier("fatigued")).toBe("fatigued");
      expect(downgradeOneTier("very_fatigued")).toBe("very_fatigued");
    });
  });

  describe("rampGuardTriggered", () => {
    it("returns false for undefined or below-threshold values", () => {
      expect(rampGuardTriggered(undefined, BASE_CONFIG)).toBe(false);
      expect(rampGuardTriggered(0, BASE_CONFIG)).toBe(false);
      expect(rampGuardTriggered(7, BASE_CONFIG)).toBe(false);
    });
    it("returns true when ramp exceeds threshold", () => {
      expect(rampGuardTriggered(7.1, BASE_CONFIG)).toBe(true);
      expect(rampGuardTriggered(15, BASE_CONFIG)).toBe(true);
    });
  });

  describe("classifyFatigue", () => {
    const cfg = BASE_CONFIG;
    it("returns very_fatigued below tsb_very_fatigued", () => {
      expect(classifyFatigue(-25, cfg)).toBe("very_fatigued");
    });
    it("returns fatigued between tsb_very_fatigued and tsb_fatigued", () => {
      expect(classifyFatigue(-15, cfg)).toBe("fatigued");
    });
    it("returns moderate between tsb_fatigued and tsb_fresh", () => {
      expect(classifyFatigue(0, cfg)).toBe("moderate");
    });
    it("returns fresh above tsb_fresh", () => {
      expect(classifyFatigue(10, cfg)).toBe("fresh");
    });
  });

  describe("zone-aware hard-day placement", () => {
    const freshLoad = { ctl: 50, atl: 40, tsb: 10 };

    it("attaches a targetZone to every hard cycling ride when distribution is given", () => {
      // Distribution shows endurance over-represented, hard zones empty —
      // every hard cycling target should pick a hard zone.
      const dist = { ...emptyDistribution(), endurance: 1.0 };
      const result = schedule(makeInput({ trainingLoad: freshLoad, zoneDistribution: dist }));
      const hardRides = result.filter((w) => w.type === "cycling" && w.intensity === "hard");
      expect(hardRides.length).toBeGreaterThan(0);
      for (const ride of hardRides) {
        expect(ride.targetZone).toBeDefined();
        expect(["sweet_spot", "threshold", "vo2", "anaerobic"]).toContain(ride.targetZone);
      }
    });

    it("does not assign duplicate zones across multiple hard rides", () => {
      const dist = { ...emptyDistribution(), endurance: 1.0 };
      // The default 80/20 cap is 1 hard cycling day; raise it to 2 here so the
      // multi-hard-ride zone-distinctness behavior is exercised. A real build
      // block is where you'd bump hard_cycling_days like this.
      const cfg: Config = {
        ...BASE_CONFIG,
        scheduling: { ...BASE_CONFIG.scheduling, hard_cycling_days: 2 },
      };
      const result = schedule(
        makeInput({ trainingLoad: freshLoad, zoneDistribution: dist, config: cfg }),
      );
      const zones = result
        .filter((w) => w.type === "cycling" && w.intensity === "hard")
        .map((w) => w.targetZone);
      // Cardinal: at least 2 hard rides with distinct zones when fresh
      expect(zones.length).toBeGreaterThanOrEqual(2);
      expect(new Set(zones).size).toBe(zones.length);
    });

    it("never targets sweet_spot on a hard-cycling day, even when it is the most deficient zone", () => {
      // Distribution deficient in sweet-spot above everything else: threshold /
      // vo2 / anaerobic are all over-represented, sweet_spot is empty. Without
      // seeding usedHardZones, mostDeficientZone would hand sweet_spot to the
      // hard-cycling phase and duplicate the dedicated sweet-spot session as a
      // structurally identical "hard" ride. Raise the cap so a second hard day
      // would surface any leak.
      const dist = {
        ...emptyDistribution(),
        threshold: 0.35,
        vo2: 0.35,
        anaerobic: 0.3,
        sweet_spot: 0,
      };
      const cfg: Config = {
        ...BASE_CONFIG,
        scheduling: { ...BASE_CONFIG.scheduling, hard_cycling_days: 2 },
      };
      const result = schedule(
        makeInput({ trainingLoad: freshLoad, zoneDistribution: dist, config: cfg }),
      );
      const hardRides = result.filter((w) => w.type === "cycling" && w.intensity === "hard");
      expect(hardRides.length).toBeGreaterThan(0);
      for (const ride of hardRides) {
        expect(ride.targetZone).not.toBe("sweet_spot");
      }
      // And there is still exactly one sweet-spot session (the dedicated phase).
      expect(result.filter((w) => w.type === "sweet_spot")).toHaveLength(1);
    });

    it("does not recycle sweet_spot once all hard zones are exhausted", () => {
      // With hard_cycling_days at 4, the first three days use threshold/vo2/
      // anaerobic and usedHardZones covers every hard zone. A 4th pick must not
      // fall back to sweet_spot (the mostDeficientZone all-excluded case): the
      // day stays an unstructured "Hard Ride" with no targetZone instead.
      const dist = { ...emptyDistribution(), endurance: 1.0 };
      const cfg: Config = {
        ...BASE_CONFIG,
        scheduling: { ...BASE_CONFIG.scheduling, hard_cycling_days: 4 },
      };
      const result = schedule(
        makeInput({ trainingLoad: freshLoad, zoneDistribution: dist, config: cfg }),
      );
      const hardRides = result.filter((w) => w.type === "cycling" && w.intensity === "hard");
      for (const ride of hardRides) {
        expect(ride.targetZone).not.toBe("sweet_spot");
      }
      // Still exactly one sweet-spot session, no structural duplicate.
      expect(result.filter((w) => w.type === "sweet_spot")).toHaveLength(1);
      // Any zone-exhausted hard day is left unstructured rather than duplicated.
      const unzoned = hardRides.filter((w) => w.targetZone === undefined);
      for (const ride of unzoned) expect(ride.name).toBe("Hard Ride");
    });

    it("pins the first hard day to hard_zone_focus, overriding the deficit pick", () => {
      // Threshold is the most deficient zone here; the focus must still win.
      const dist = { ...emptyDistribution(), vo2: 0.5, anaerobic: 0.5 };
      const cfg: Config = {
        ...BASE_CONFIG,
        scheduling: { ...BASE_CONFIG.scheduling, hard_zone_focus: "vo2" },
      };
      const result = schedule(
        makeInput({ trainingLoad: freshLoad, zoneDistribution: dist, config: cfg }),
      );
      const hardRides = result.filter((w) => w.type === "cycling" && w.intensity === "hard");
      expect(hardRides).toHaveLength(1);
      expect(hardRides[0].targetZone).toBe("vo2");
      expect(hardRides[0].name).toBe("VO2 Max Intervals");
    });

    it("applies hard_zone_focus even without a zone distribution", () => {
      const cfg: Config = {
        ...BASE_CONFIG,
        scheduling: { ...BASE_CONFIG.scheduling, hard_zone_focus: "vo2" },
      };
      const result = schedule(makeInput({ trainingLoad: freshLoad, config: cfg }));
      const hardRides = result.filter((w) => w.type === "cycling" && w.intensity === "hard");
      expect(hardRides.map((w) => w.targetZone)).toEqual(["vo2"]);
    });

    it("fills further hard days from the deficit pick without repeating the focus", () => {
      const dist = { ...emptyDistribution(), endurance: 1.0 };
      const cfg: Config = {
        ...BASE_CONFIG,
        scheduling: { ...BASE_CONFIG.scheduling, hard_cycling_days: 2, hard_zone_focus: "vo2" },
      };
      const result = schedule(
        makeInput({ trainingLoad: freshLoad, zoneDistribution: dist, config: cfg }),
      );
      const zones = result
        .filter((w) => w.type === "cycling" && w.intensity === "hard")
        .map((w) => w.targetZone);
      expect(zones[0]).toBe("vo2");
      expect(new Set(zones).size).toBe(zones.length);
    });

    it("omits targetZone when no distribution is supplied (back-compat)", () => {
      const result = schedule(makeInput({ trainingLoad: freshLoad }));
      const hardRides = result.filter((w) => w.type === "cycling" && w.intensity === "hard");
      for (const ride of hardRides) {
        expect(ride.targetZone).toBeUndefined();
      }
    });

    it("does not attach a targetZone to easy or moderate rides", () => {
      const dist = { ...emptyDistribution(), endurance: 1.0 };
      const result = schedule(
        makeInput({
          trainingLoad: { ctl: 50, atl: 70, tsb: -15 }, // fatigued → easy
          zoneDistribution: dist,
        }),
      );
      const cycling = result.filter((w) => w.type === "cycling");
      expect(cycling.length).toBeGreaterThan(0);
      for (const ride of cycling) {
        expect(ride.targetZone).toBeUndefined();
      }
    });
  });

  it("names hard rides from the target zone", () => {
    const dist = { ...emptyDistribution(), endurance: 1.0 };
    const result = schedule(
      makeInput({ trainingLoad: { ctl: 50, atl: 40, tsb: 10 }, zoneDistribution: dist }),
    );
    const hardRides = result.filter((w) => w.type === "cycling" && w.intensity === "hard");
    expect(hardRides.length).toBeGreaterThan(0);
    for (const ride of hardRides) {
      // Name reflects the chosen zone, e.g. "VO2 Max Intervals".
      expect(ride.name).toMatch(/Intervals$/);
      expect(ride.name).toContain(zoneLabel(ride.targetZone!));
    }
  });

  it("falls back to 'Hard Ride' when no zone distribution is supplied", () => {
    const result = schedule(makeInput({ trainingLoad: { ctl: 50, atl: 40, tsb: 10 } }));
    const hardRides = result.filter((w) => w.type === "cycling" && w.intensity === "hard");
    expect(hardRides.length).toBeGreaterThan(0);
    for (const ride of hardRides) {
      expect(ride.name).toBe("Hard Ride");
      expect(ride.description).toContain("Hard interval ride");
    }
  });

  describe("classifyPhase / phaseWeightSessions", () => {
    it("returns undefined when weeksToRace is undefined", () => {
      expect(classifyPhase(undefined, BASE_CONFIG)).toBeUndefined();
      expect(phaseWeightSessions(undefined, undefined, BASE_CONFIG)).toBe(2);
    });

    it("classifies block at or beyond taper_weeks", () => {
      expect(classifyPhase(4, BASE_CONFIG)).toBe("block");
      expect(classifyPhase(12, BASE_CONFIG)).toBe("block");
      expect(phaseWeightSessions("block", 12, BASE_CONFIG)).toBe(2);
    });

    it("classifies taper below taper_weeks", () => {
      expect(classifyPhase(3, BASE_CONFIG)).toBe("taper");
      expect(phaseWeightSessions("taper", 3, BASE_CONFIG)).toBe(1);
    });

    it("returns zero sessions in the final taper week", () => {
      expect(classifyPhase(0, BASE_CONFIG)).toBe("taper");
      expect(phaseWeightSessions("taper", 0, BASE_CONFIG)).toBe(0);
    });
  });

  describe("periodized strength scheduling", () => {
    const taperConfig: Config = {
      ...BASE_CONFIG,
      weight_training_taper: {
        name: "Taper Lift",
        duration_minutes: 30,
        description: "Squat + deadlift, low volume",
      },
    };

    it("uses the block routine and full session count when far from the race", () => {
      const plan = schedule(makeInput({ config: taperConfig, weeksToRace: 12 }));
      const weights = plan.filter((w) => w.type === "weights");
      expect(weights.length).toBe(2);
      expect(weights.every((w) => routineName(w) === "Strength")).toBe(true);
      expect(weights.every((w) => w.durationMin === 60)).toBe(true);
    });

    it("uses the taper routine and one session inside the taper window", () => {
      const plan = schedule(makeInput({ config: taperConfig, weeksToRace: 3 }));
      const weights = plan.filter((w) => w.type === "weights");
      expect(weights.length).toBe(1);
      expect(routineName(weights[0])).toBe("Taper Lift");
      expect(weights[0].durationMin).toBe(30);
    });

    it("places no strength in the final taper week", () => {
      const plan = schedule(makeInput({ config: taperConfig, weeksToRace: 0 }));
      expect(plan.filter((w) => w.type === "weights").length).toBe(0);
    });

    const cutConfig: Config = {
      ...taperConfig,
      weight_training_cut: { name: "Cut Lift", duration_minutes: 50, description: "Fewer sets" },
      fueling: {
        ...BASE_CONFIG.fueling,
        enabled: true,
        start_date: "2026-04-20",
        end_date: "2026-06-28",
      },
    };

    it("uses the cut routine for weeks inside the fueling block", () => {
      const plan = schedule(makeInput({ config: cutConfig, weeksToRace: 12 }));
      const weights = plan.filter((w) => w.type === "weights");
      expect(weights.length).toBe(2);
      expect(weights.every((w) => routineName(w) === "Cut Lift" && w.durationMin === 50)).toBe(
        true,
      );
    });

    it("uses the block routine outside the fueling window or with fueling off", () => {
      const before = schedule(
        makeInput({ config: cutConfig, startDate: "2026-04-13", weeksToRace: 12 }),
      );
      expect(
        before.filter((w) => w.type === "weights").every((w) => routineName(w) === "Strength"),
      ).toBe(true);
      const off = schedule(
        makeInput({
          config: { ...cutConfig, fueling: { ...cutConfig.fueling, enabled: false } },
          weeksToRace: 12,
        }),
      );
      expect(
        off.filter((w) => w.type === "weights").every((w) => routineName(w) === "Strength"),
      ).toBe(true);
    });

    it("prefers the taper routine over the cut routine inside the taper window", () => {
      const plan = schedule(makeInput({ config: cutConfig, weeksToRace: 3 }));
      expect(plan.filter((w) => w.type === "weights").map(routineName)).toEqual(["Taper Lift"]);
    });

    it("falls back to the block routine when no taper variant is defined", () => {
      const plan = schedule(makeInput({ config: BASE_CONFIG, weeksToRace: 3 }));
      const weights = plan.filter((w) => w.type === "weights");
      expect(weights.length).toBe(1);
      expect(routineName(weights[0])).toBe("Strength");
      expect(weights[0].durationMin).toBe(60);
    });

    it("is unchanged when weeksToRace is undefined (backward compat)", () => {
      const plan = schedule(makeInput({ config: BASE_CONFIG }));
      expect(plan.filter((w) => w.type === "weights").length).toBe(2);
    });

    it("lets very-fatigued cap the block phase below its phase count", () => {
      // block asks for 2; very-fatigued caps at weight_sessions_very_fatigued (1).
      // Effective count is min(2, 1) = 1, and the block routine is still used.
      const plan = schedule(
        makeInput({
          config: taperConfig,
          weeksToRace: 12,
          trainingLoad: { ctl: 56, atl: 86, tsb: -30 },
        }),
      );
      const weights = plan.filter((w) => w.type === "weights");
      expect(weights.length).toBe(1);
      expect(weights[0].name).toBe("Strength");
    });
  });

  describe("planned-load targets", () => {
    it("attaches TSS, duration, and IF to every non-rest workout", () => {
      const result = schedule(makeInput({ trainingLoad: { ctl: 50, atl: 40, tsb: 10 } }));
      for (const w of result) {
        if (w.type === "rest") continue;
        expect(typeof w.durationMin).toBe("number");
        if (w.type === "weights") {
          // Weights carry duration only — no TSS/IF (matches Intervals.icu).
          expect(w.load).toBeUndefined();
          expect(w.intensityFactor).toBeUndefined();
        } else {
          expect(typeof w.load).toBe("number");
          expect(typeof w.intensityFactor).toBe("number");
        }
      }
    });

    it("sizes the sweet-spot session from its structured steps", () => {
      const result = schedule(makeInput());
      const ss = result.find((w) => w.type === "sweet_spot");
      expect(ss).toBeDefined();
      // 72 structured minutes at an NP-estimated IF of 0.80 → 1.2 * 0.64 * 100 = 77
      expect(ss!.durationMin).toBe(72);
      expect(ss!.intensityFactor).toBe(0.8);
      expect(ss!.load).toBe(77);
    });

    it("sizes a zoned hard day from its interval session, not hard_minutes/hard_if", () => {
      const result = schedule(
        makeInput({
          trainingLoad: { ctl: 50, atl: 40, tsb: 10 },
          config: {
            ...BASE_CONFIG,
            scheduling: { ...BASE_CONFIG.scheduling, hard_zone_focus: "vo2" },
          },
        }),
      );
      const vo2 = result.find((w) => w.targetZone === "vo2");
      expect(vo2).toBeDefined();
      // 2x10 30/15: 43 min at ~0.80 → ~46 TSS, where the flat 75 min @ 0.88 said 97
      expect(vo2!.durationMin).toBe(43);
      expect(vo2!.intensityFactor).toBe(0.8);
      expect(vo2!.load).toBe(46);
    });

    it.each(["vo2", "threshold", "anaerobic"] as const)(
      "keeps planned load equal to what workoutToEvent pushes (%s focus)",
      (focus) => {
        const result = schedule(
          makeInput({
            trainingLoad: { ctl: 50, atl: 40, tsb: 10 },
            config: {
              ...BASE_CONFIG,
              scheduling: { ...BASE_CONFIG.scheduling, hard_zone_focus: focus },
            },
          }),
        );
        // Guard against a vacuous pass: the zoned day and sweet spot must be compared.
        expect(result.some((w) => w.targetZone === focus)).toBe(true);
        expect(result.some((w) => w.type === "sweet_spot")).toBe(true);
        for (const w of result) {
          if (w.type === "rest" || w.type === "weights") continue;
          const e = workoutToEvent(w);
          expect(e.icu_training_load).toBe(w.load);
          expect(e.icu_intensity).toBe(w.intensityFactor);
          expect(e.moving_time).toBe(Math.round(w.durationMin! * 60));
        }
      },
    );

    it("promotes exactly one easy ride to the weekly long endurance ride", () => {
      const result = schedule(makeInput());
      const longRides = result.filter((w) => w.name === "Long Endurance Ride");
      expect(longRides).toHaveLength(1);
      expect(longRides[0].durationMin).toBe(180);
      expect(longRides[0].intensity).toBe("easy");
      // 180 min @ IF 0.62 → 3 * 0.3844 * 100 = 115.3 → 115
      expect(longRides[0].load).toBe(115);
    });

    it("gives weights a duration target but no TSS", () => {
      const result = schedule(makeInput());
      const weights = result.filter((w) => w.type === "weights");
      expect(weights.length).toBeGreaterThan(0);
      for (const w of weights) {
        expect(w.durationMin).toBe(60);
        expect(w.load).toBeUndefined();
      }
    });
  });

  describe("existing-event constraint seeding", () => {
    // Locked days must not be invisible: events already on the calendar count
    // toward the sweet-spot quota, back-to-back hard spacing, and the weekly
    // weight-session count/gap.
    const ev = (
      date: string,
      name: string,
      type = "Ride",
      extra: Partial<IntervalsEvent> = {},
    ): IntervalsEvent => ({
      id: 1,
      start_date_local: `${date}T00:00:00`,
      name,
      category: "WORKOUT",
      type,
      ...extra,
    });
    const freshLoad = { ctl: 50, atl: 40, tsb: 10 };

    it("an existing sweet-spot event suppresses the planner's own sweet-spot", () => {
      const result = schedule(
        makeInput({ existingEvents: [ev("2026-04-24", "Sweet Spot Intervals")] }),
      );
      expect(result.filter((w) => w.type === "sweet_spot")).toHaveLength(0);
    });

    it("an existing hard event blocks hard placement on adjacent days and fills the hard-ride quota", () => {
      // Hard interval ride already on Thu (idx 3): Wed and Fri must stay easy,
      // and the existing ride consumes the hard_cycling_days budget (1).
      const result = schedule(
        makeInput({
          trainingLoad: freshLoad,
          existingEvents: [ev("2026-04-23", "VO2max Intervals")],
        }),
      );
      const hardOn = (date: string) => result.filter((w) => w.date === date && isHardEntry(w));
      expect(hardOn("2026-04-22")).toHaveLength(0);
      expect(hardOn("2026-04-24")).toHaveLength(0);
      const hardRides = result.filter((w) => w.type === "cycling" && w.intensity === "hard");
      expect(hardRides).toHaveLength(0);
    });

    it("existing weight sessions count toward weight_sessions", () => {
      const result = schedule(
        makeInput({
          existingEvents: [
            ev("2026-04-21", "Cyclist Strength Routine", "WeightTraining"),
            ev("2026-04-25", "Cyclist Strength Routine", "WeightTraining"),
          ],
        }),
      );
      expect(result.filter((w) => w.type === "weights")).toHaveLength(0);
    });

    it("a new weight session honors min_weight_gap_days from an existing one", () => {
      const result = schedule(
        makeInput({
          existingEvents: [ev("2026-04-22", "Cyclist Strength Routine", "WeightTraining")],
        }),
      );
      const weights = result.filter((w) => w.type === "weights");
      expect(weights).toHaveLength(1); // quota 2, one already on the calendar
      // ≥ 2 days from the existing Wed session → not Tue/Wed/Thu.
      expect(["2026-04-21", "2026-04-22", "2026-04-23"]).not.toContain(weights[0].date);
    });

    it("a hard event the day before the window blocks day-0 hard placement", () => {
      const result = schedule(
        makeInput({
          trainingLoad: freshLoad,
          existingEvents: [ev("2026-04-19", "Sweet Spot Intervals")],
        }),
      );
      const day0 = result.filter((w) => w.date === "2026-04-20");
      expect(day0.length).toBeGreaterThan(0); // day 0 isn't locked, just kept easy
      expect(day0.filter(isHardEntry)).toHaveLength(0);
      // Pre-window events don't consume this week's quota.
      expect(result.filter((w) => w.type === "sweet_spot")).toHaveLength(1);
    });

    it("a weight session just before the window pushes this week's first one out, without consuming quota", () => {
      const result = schedule(
        makeInput({
          existingEvents: [ev("2026-04-19", "Cyclist Strength Routine", "WeightTraining")],
        }),
      );
      const weights = result.filter((w) => w.type === "weights");
      expect(weights).toHaveLength(2);
      expect(weights.map((w) => w.date)).not.toContain("2026-04-20");
    });

    it("an existing long endurance ride suppresses promoting a second one", () => {
      // A long ride already on the calendar (Mon, idx 1) must stop the planner
      // from promoting one of its own easy rides to a second long ride.
      const result = schedule(
        makeInput({
          existingEvents: [
            ev("2026-04-21", "Long Endurance Ride", "Ride", { icu_intensity: 0.62 }),
          ],
        }),
      );
      expect(result.filter((w) => w.name === "Long Endurance Ride")).toHaveLength(0);
      // The would-be long ride stays a normal easy ride at the standard duration.
      const easyRides = result.filter((w) => w.type === "cycling" && w.intensity === "easy");
      expect(easyRides.length).toBeGreaterThan(0);
      for (const w of easyRides) expect(w.durationMin).toBe(BASE_CONFIG.load_targets.easy_minutes);
    });

    it("a name merely containing 'long' as a substring does not suppress promotion", () => {
      // "Prolonged" contains "long" but isn't a long ride — the word-boundary
      // regex must not let it suppress the weekly promotion.
      const result = schedule(
        makeInput({
          existingEvents: [ev("2026-04-21", "Prolonged Effort", "Ride", { icu_intensity: 0.62 })],
        }),
      );
      expect(result.filter((w) => w.name === "Long Endurance Ride")).toHaveLength(1);
    });

    it("a long ride before the window does not suppress this week's promotion", () => {
      // Pre-window long ride (idx -1) belongs to last week; this week still gets
      // its own promoted long ride.
      const result = schedule(
        makeInput({
          existingEvents: [
            ev("2026-04-19", "Long Endurance Ride", "Ride", { icu_intensity: 0.62 }),
          ],
        }),
      );
      expect(result.filter((w) => w.name === "Long Endurance Ride")).toHaveLength(1);
    });

    it("existing easy rides lock their day but block nothing else", () => {
      const result = schedule(
        makeInput({
          existingEvents: [ev("2026-04-23", "Easy Ride", "Ride", { icu_intensity: 0.62 })],
        }),
      );
      expect(result.filter((w) => w.type === "sweet_spot")).toHaveLength(1);
      expect(result.filter((w) => w.type === "weights")).toHaveLength(2);
    });

    it("regression 2026-06-11: does not stack a hard day between existing strength and sweet-spot events", () => {
      // Observed failure: calendar held Strength Wed 6/10, Sweet Spot Fri 6/12,
      // Strength Sun 6/14 — the planner proposed Sweet Spot + Strength on Thu
      // 6/11, creating three consecutive hard days, a second weekly sweet-spot,
      // and a third weekly strength session.
      const result = schedule(
        makeInput({
          startDate: "2026-06-11",
          existingEvents: [
            ev("2026-06-10", "Cyclist Strength Routine", "WeightTraining"),
            ev("2026-06-12", "Sweet Spot Intervals"),
            ev("2026-06-14", "Cyclist Strength Routine", "WeightTraining"),
          ],
        }),
      );
      // Thu 6/11 sits between two existing hard days — nothing hard goes there.
      expect(result.filter((w) => w.date === "2026-06-11" && isHardEntry(w))).toHaveLength(0);
      // The Fri sweet-spot fills the weekly quota.
      expect(result.filter((w) => w.type === "sweet_spot")).toHaveLength(0);
      // Sun's strength counts toward weight_sessions (2) — at most one more,
      // spaced ≥ min_weight_gap_days from 6/14 and clear of adjacent hard days.
      const weights = result.filter((w) => w.type === "weights");
      expect(weights.length).toBeLessThanOrEqual(1);
      for (const w of weights) {
        expect(["2026-06-16", "2026-06-17"]).toContain(w.date);
      }
      // No back-to-back hard days across existing + planned events combined.
      const hardDates = [
        "2026-06-10",
        "2026-06-12",
        "2026-06-14",
        ...result.filter(isHardEntry).map((w) => w.date),
      ];
      const sorted = [...new Set(hardDates)].sort();
      for (let i = 1; i < sorted.length; i++) {
        const diff =
          (new Date(sorted[i]).getTime() - new Date(sorted[i - 1]).getTime()) / 86_400_000;
        expect(diff).toBeGreaterThanOrEqual(2);
      }
    });
  });
});

describe("classifyExistingEvent", () => {
  const ev = (overrides: Partial<IntervalsEvent>): IntervalsEvent => ({
    start_date_local: "2026-04-20T00:00:00",
    name: "Workout",
    category: "WORKOUT",
    ...overrides,
  });

  it("classifies WeightTraining type and strength-named events as weights", () => {
    expect(classifyExistingEvent(ev({ type: "WeightTraining", name: "Lift" }))).toBe("weights");
    expect(classifyExistingEvent(ev({ type: "Ride", name: "Cyclist Strength Routine" }))).toBe(
      "weights",
    );
  });

  it("classifies sweet-spot by name (before the generic interval pattern)", () => {
    expect(classifyExistingEvent(ev({ name: "Sweet Spot Intervals" }))).toBe("sweet_spot");
  });

  it("classifies hard interval names as hard_cycling", () => {
    expect(classifyExistingEvent(ev({ name: "VO2max Repeats" }))).toBe("hard_cycling");
    expect(classifyExistingEvent(ev({ name: "Threshold 2x20" }))).toBe("hard_cycling");
    expect(classifyExistingEvent(ev({ name: "FTP Test (20 min)" }))).toBe("hard_cycling");
    expect(classifyExistingEvent(ev({ name: "Ramp test" }))).toBe("hard_cycling");
  });

  it("classifies races as hard_cycling", () => {
    expect(classifyExistingEvent(ev({ category: "RACE_A", name: "Gravel Century" }))).toBe(
      "hard_cycling",
    );
  });

  it("classifies easy/endurance/long names as easy", () => {
    expect(classifyExistingEvent(ev({ name: "Easy Ride" }))).toBe("easy");
    expect(classifyExistingEvent(ev({ name: "Long Endurance Ride" }))).toBe("easy");
  });

  it("falls back to planned IF for arbitrary names", () => {
    expect(classifyExistingEvent(ev({ name: "Iron Lung", icu_intensity: 0.98 }))).toBe(
      "hard_cycling",
    );
    expect(classifyExistingEvent(ev({ name: "SS 2x20", icu_intensity: 0.88 }))).toBe("sweet_spot");
    expect(classifyExistingEvent(ev({ name: "Coffee Spin", icu_intensity: 0.6 }))).toBe("easy");
  });

  it("treats notes and unrecognized events as other", () => {
    expect(classifyExistingEvent(ev({ category: "NOTE", name: "Rest Day" }))).toBe("other");
    expect(classifyExistingEvent(ev({ name: "Group Ride" }))).toBe("other");
  });
});

describe("holiday awareness", () => {
  // startDate 2026-04-20 is a Monday; day index i = 2026-04-(20+i).
  const week = (i: number): string => `2026-04-${String(20 + i).padStart(2, "0")}`;

  const placeholderConfig: Config = {
    ...BASE_CONFIG,
    holidays: { ...BASE_CONFIG.holidays, mode: "placeholder" },
  };

  const holidayEvent = (start: string, end: string, name = "In London"): IntervalsEvent => ({
    start_date_local: `${start}T00:00:00`,
    end_date_local: `${end}T00:00:00`,
    name,
    category: "HOLIDAY",
  });

  it("plans nothing on holiday days in skip mode and still fills the rest", () => {
    const holidayDates = [week(2), week(3)];
    const result = schedule(makeInput({ holidayDates }));
    expect(result.filter((w) => holidayDates.includes(w.date))).toEqual([]);
    // Every non-holiday day is still planned.
    const plannedDates = new Set(result.map((w) => w.date));
    for (const i of [0, 1, 4, 5, 6]) expect(plannedDates.has(week(i))).toBe(true);
  });

  it("keeps the sweet-spot session off holiday days", () => {
    // Days 2-4 are the preferred sweet-spot slot; block them all out.
    const result = schedule(makeInput({ holidayDates: [week(2), week(3), week(4)] }));
    const ss = result.find((w) => w.type === "sweet_spot");
    expect(ss).toBeDefined();
    expect([week(2), week(3), week(4)]).not.toContain(ss!.date);
  });

  it("emits one zero-load travel placeholder per holiday day in placeholder mode", () => {
    const holidayDates = [week(2), week(3)];
    const result = schedule(makeInput({ config: placeholderConfig, holidayDates }));
    const travel = result.filter((w) => w.type === "travel");
    expect(travel.map((w) => w.date)).toEqual(holidayDates);
    for (const w of travel) {
      expect(w.load).toBeUndefined();
      expect(w.intensityFactor).toBeUndefined();
      expect(w.intensity).toBe("easy");
    }
    // Placeholders are the only thing on those days.
    expect(result.filter((w) => holidayDates.includes(w.date))).toEqual(travel);
  });

  it("skips the placeholder on a holiday day already holding a completed activity", () => {
    const result = schedule(
      makeInput({
        config: placeholderConfig,
        holidayDates: [week(2), week(3)],
        completedDates: [week(2)],
      }),
    );
    const travel = result.filter((w) => w.type === "travel");
    expect(travel.map((w) => w.date)).toEqual([week(3)]);
  });

  it("emits a placeholder on the HOLIDAY event's own start day", () => {
    // The banner event is on the calendar for day 2 — it must not lock the day
    // the way a workout event would, or the placeholder could never appear.
    const result = schedule(
      makeInput({
        config: placeholderConfig,
        existingEvents: [holidayEvent(week(2), week(4))],
        holidayDates: [week(2), week(3)],
      }),
    );
    expect(result.filter((w) => w.type === "travel").map((w) => w.date)).toEqual([
      week(2),
      week(3),
    ]);
  });

  it("yields only placeholders when the whole week is a holiday", () => {
    const holidayDates = [0, 1, 2, 3, 4, 5, 6].map(week);
    const result = schedule(makeInput({ config: placeholderConfig, holidayDates }));
    expect(result.map((w) => w.type)).toEqual(Array(7).fill("travel"));
    // ...and nothing at all in skip mode.
    expect(schedule(makeInput({ holidayDates }))).toEqual([]);
  });

  it("does not let a holiday named 'Long ...' suppress the long-ride promotion", () => {
    const result = schedule(
      makeInput({
        existingEvents: [holidayEvent(week(2), week(3), "Long weekend in Paris")],
        holidayDates: [week(2)],
      }),
    );
    expect(result.some((w) => w.name === "Long Endurance Ride")).toBe(true);
  });

  it("keeps legacy behavior without holidayDates: a HOLIDAY event locks its start day only", () => {
    const result = schedule(makeInput({ existingEvents: [holidayEvent(week(2), week(4))] }));
    expect(result.filter((w) => w.date === week(2))).toEqual([]);
    // Later days of the span are NOT covered without holidayDates — that is
    // exactly why callers must pass it (the holidays.enabled=false posture).
    expect(result.some((w) => w.date === week(3))).toBe(true);
  });
});

describe("season blocks", () => {
  // makeInput plans the week starting 2026-04-20.
  const withBlocks = (blocks: Config["blocks"], base: Config = BASE_CONFIG): Config => ({
    ...base,
    blocks,
  });
  const block = (extra: Partial<NonNullable<Config["blocks"]>[number]> = {}) => ({
    name: "Test block",
    start_date: "2026-04-01",
    end_date: "2026-05-31",
    ...extra,
  });
  const freshLoad = { ctl: 50, atl: 40, tsb: 10 };
  const easyRides = (plan: PlannedWorkout[]): PlannedWorkout[] =>
    plan.filter((w) => w.type === "cycling" && w.intensity === "easy");
  const longRide = (plan: PlannedWorkout[]): PlannedWorkout | undefined =>
    plan.find((w) => w.name === "Long Endurance Ride");

  describe("hard_zone_focus", () => {
    it("uses the active block's focus over the top-level one", () => {
      const cfg = withBlocks([block({ hard_zone_focus: "vo2" })], {
        ...BASE_CONFIG,
        scheduling: { ...BASE_CONFIG.scheduling, hard_zone_focus: "threshold" },
      });
      const result = schedule(makeInput({ trainingLoad: freshLoad, config: cfg }));
      const hard = result.filter((w) => w.type === "cycling" && w.intensity === "hard");
      expect(hard.map((w) => w.targetZone)).toEqual(["vo2"]);
    });

    it("lets a block clear the focus with an explicit null", () => {
      const dist = { ...emptyDistribution(), vo2: 0.5, anaerobic: 0.5 }; // threshold most deficient
      const cfg = withBlocks([block({ hard_zone_focus: null })], {
        ...BASE_CONFIG,
        scheduling: { ...BASE_CONFIG.scheduling, hard_zone_focus: "vo2" },
      });
      const result = schedule(
        makeInput({ trainingLoad: freshLoad, zoneDistribution: dist, config: cfg }),
      );
      const hard = result.filter((w) => w.type === "cycling" && w.intensity === "hard");
      expect(hard.map((w) => w.targetZone)).toEqual(["threshold"]);
    });

    it("stops applying once the block has ended", () => {
      const dist = { ...emptyDistribution(), vo2: 0.5, anaerobic: 0.5 };
      const cfg = withBlocks([block({ end_date: "2026-04-19", hard_zone_focus: "vo2" })]);
      const result = schedule(
        makeInput({ trainingLoad: freshLoad, zoneDistribution: dist, config: cfg }),
      );
      const hard = result.filter((w) => w.type === "cycling" && w.intensity === "hard");
      expect(hard.map((w) => w.targetZone)).toEqual(["threshold"]);
    });
  });

  describe("ctl_floor", () => {
    it("leaves the week untouched when it already holds CTL above the floor", () => {
      const plain = schedule(makeInput({ trainingLoad: freshLoad }));
      const floored = schedule(
        makeInput({ trainingLoad: freshLoad, config: withBlocks([block({ ctl_floor: 40 })]) }),
      );
      expect(floored).toEqual(plain);
    });

    it("lengthens easy rides until the week projects onto the floor", () => {
      const input = makeInput({
        trainingLoad: freshLoad,
        config: withBlocks([block({ ctl_floor: 53 })]),
      });
      const plan = schedule(input);
      const before = schedule(makeInput({ trainingLoad: freshLoad }));
      expect(projectCtl(50, windowTss(before, [], input.startDate))).toBeLessThan(53);
      expect(projectCtl(50, windowTss(plan, [], input.startDate))).toBeGreaterThanOrEqual(53);
      const easy = easyRides(plan).filter((w) => w !== longRide(plan));
      expect(easy.length).toBeGreaterThan(0);
      for (const w of easy) {
        expect(w.durationMin).toBeGreaterThan(75);
        expect(w.durationMin! % 5).toBe(0);
        expect(w.load).toBe(Math.round((w.durationMin! / 60) * 0.62 * 0.62 * 100));
      }
    });

    it("never touches the long ride or adds intensity", () => {
      const plain = schedule(makeInput({ trainingLoad: freshLoad }));
      const plan = schedule(
        makeInput({ trainingLoad: freshLoad, config: withBlocks([block({ ctl_floor: 60 })]) }),
      );
      expect(longRide(plan)?.durationMin).toBe(180);
      expect(plan.map((w) => [w.type, w.intensity])).toEqual(
        plain.map((w) => [w.type, w.intensity]),
      );
    });

    it("caps each easy ride at easy_max_minutes", () => {
      const plan = schedule(
        makeInput({ trainingLoad: freshLoad, config: withBlocks([block({ ctl_floor: 80 })]) }),
      );
      const easy = easyRides(plan).filter((w) => w !== longRide(plan));
      for (const w of easy) expect(w.durationMin).toBe(120);
    });

    it("counts load already on the calendar toward the floor", () => {
      const cfg = withBlocks([block({ ctl_floor: 53 })]);
      const existing: IntervalsEvent[] = [
        {
          start_date_local: "2026-04-26T00:00:00",
          name: "Group Ride",
          category: "WORKOUT",
          icu_training_load: 300,
          icu_intensity: 0.7,
        },
      ];
      const plan = schedule(
        makeInput({ trainingLoad: freshLoad, existingEvents: existing, config: cfg }),
      );
      for (const w of easyRides(plan)) {
        if (w !== longRide(plan)) expect(w.durationMin).toBe(75);
      }
    });

    it("does not top up a fatigued week", () => {
      const load = { ctl: 50, atl: 65, tsb: -15 };
      const plain = schedule(makeInput({ trainingLoad: load }));
      const floored = schedule(
        makeInput({ trainingLoad: load, config: withBlocks([block({ ctl_floor: 60 })]) }),
      );
      expect(floored).toEqual(plain);
    });

    it("does not top up a readiness-suppressed week, even one TSB calls fresh", () => {
      // Suppression drops fresh only to moderate, which the tier check allows;
      // the floor must still stand down.
      const readiness: ReadinessSignal = { status: "suppressed", reason: "HRV down" };
      const plain = schedule(makeInput({ trainingLoad: freshLoad, readiness }));
      const floored = schedule(
        makeInput({
          trainingLoad: freshLoad,
          readiness,
          config: withBlocks([block({ ctl_floor: 60 })]),
        }),
      );
      expect(floored).toEqual(plain);
    });

    it("does not top up while the ramp guard is firing", () => {
      const plain = schedule(makeInput({ trainingLoad: freshLoad, rampRatePct: 10 }));
      const floored = schedule(
        makeInput({
          trainingLoad: freshLoad,
          rampRatePct: 10,
          config: withBlocks([block({ ctl_floor: 60 })]),
        }),
      );
      expect(floored).toEqual(plain);
    });
  });
});

describe("block progression", () => {
  // makeInput plans the week starting 2026-04-20: week 3 of a block from 4/1 → step 1.
  const freshLoad = { ctl: 50, atl: 40, tsb: 10 };
  const cfg = (progression: boolean, longMax = 210): Config => ({
    ...BASE_CONFIG,
    scheduling: { ...BASE_CONFIG.scheduling, hard_zone_focus: "vo2" },
    load_targets: { ...BASE_CONFIG.load_targets, long_max_minutes: longMax },
    blocks: [{ name: "B", start_date: "2026-04-01", end_date: "2026-05-31", progression }],
  });

  it("stamps the step on quality sessions and sizes them from that rung", () => {
    const result = schedule(makeInput({ trainingLoad: freshLoad, config: cfg(true) }));
    const ss = result.find((w) => w.type === "sweet_spot")!;
    const vo2 = result.find((w) => w.targetZone === "vo2")!;
    expect(ss.progressionStep).toBe(1);
    expect(vo2.progressionStep).toBe(1);
    // 3x15 sweet spot: 10 + 3 + 3x(15+5) + 8 = 81 min; 3x10 30/15 VO2: 12 + 2 + 3 + 3x7.5 + 2x3 + 8 = 53.5 min
    expect(ss.durationMin).toBe(81);
    expect(vo2.durationMin).toBe(53.5);
    expect(workoutToEvent(vo2).description).toContain("Set 3 10x");
  });

  it("grows the long ride with the step, capped at long_max_minutes", () => {
    const long = (c: Config) =>
      schedule(makeInput({ trainingLoad: freshLoad, config: c })).find(
        (w) => w.name === "Long Endurance Ride",
      )!;
    expect(long(cfg(true)).durationMin).toBe(195);
    expect(long(cfg(true, 180)).durationMin).toBe(180);
    expect(long(cfg(false)).durationMin).toBe(180);
  });

  it("holds the previous rung on a back-off week", () => {
    const suppressed: ReadinessSignal = { status: "suppressed", reason: "test" };
    const result = schedule(
      makeInput({ trainingLoad: freshLoad, config: cfg(true), readiness: suppressed }),
    );
    // Suppression drops the week to moderate, so its one quality slot is the
    // VO2 focus session — at rung 0 (5x3: 12 + 2 + 5x6 + 8 = 52 min).
    const vo2 = result.find((w) => w.targetZone === "vo2")!;
    expect(vo2.progressionStep).toBeUndefined();
    expect(vo2.durationMin).toBe(43);
    // The long ride steps back too, never below long_minutes.
    expect(result.find((w) => w.name === "Long Endurance Ride")!.durationMin).toBe(180);
  });

  it("leaves sessions at rung 0 in a block without progression", () => {
    const result = schedule(makeInput({ trainingLoad: freshLoad, config: cfg(false) }));
    expect(result.some((w) => w.progressionStep !== undefined)).toBe(false);
  });
});

describe("moderate-week zone focus", () => {
  const moderateLoad = { ctl: 50, atl: 52, tsb: 0 };
  const vo2Cfg: Config = {
    ...BASE_CONFIG,
    scheduling: { ...BASE_CONFIG.scheduling, hard_zone_focus: "vo2" },
  };

  it("gives a moderate week's one quality slot to the focus zone instead of sweet spot", () => {
    const result = schedule(makeInput({ trainingLoad: moderateLoad, config: vo2Cfg }));
    expect(result.some((w) => w.type === "sweet_spot")).toBe(false);
    const hard = result.filter((w) => w.type === "cycling" && w.intensity === "hard");
    expect(hard).toHaveLength(1);
    expect(hard[0].targetZone).toBe("vo2");
    expect(hard[0].name).toBe("VO2 Max Intervals");
  });

  it("keeps sweet spot in a moderate week with no focus", () => {
    const result = schedule(makeInput({ trainingLoad: moderateLoad }));
    expect(result.filter((w) => w.type === "sweet_spot")).toHaveLength(1);
    expect(result.some((w) => w.targetZone !== undefined)).toBe(false);
  });

  it("keeps sweet spot when a hard ride is already on the calendar", () => {
    const existing: IntervalsEvent[] = [
      {
        id: 1,
        start_date_local: "2026-04-21T00:00:00",
        name: "VO2 Max Intervals",
        category: "WORKOUT",
        type: "Ride",
      } as IntervalsEvent,
    ];
    const result = schedule(
      makeInput({ trainingLoad: moderateLoad, config: vo2Cfg, existingEvents: existing }),
    );
    expect(result.filter((w) => w.type === "sweet_spot")).toHaveLength(1);
    expect(result.some((w) => w.targetZone === "vo2")).toBe(false);
  });

  it("adds no focus session when a sweet spot is already on the calendar", () => {
    const existing: IntervalsEvent[] = [
      {
        id: 1,
        start_date_local: "2026-04-22T00:00:00",
        name: "Sweet Spot Intervals",
        category: "WORKOUT",
        type: "Ride",
      } as IntervalsEvent,
    ];
    const result = schedule(
      makeInput({ trainingLoad: moderateLoad, config: vo2Cfg, existingEvents: existing }),
    );
    expect(result.some((w) => w.type === "sweet_spot")).toBe(false);
    expect(result.some((w) => w.intensity === "hard" && w.type === "cycling")).toBe(false);
  });

  it("keeps sweet spot in a fatigued week", () => {
    const result = schedule(
      makeInput({ trainingLoad: { ctl: 50, atl: 65, tsb: -15 }, config: vo2Cfg }),
    );
    expect(result.filter((w) => w.type === "sweet_spot")).toHaveLength(1);
    expect(result.some((w) => w.targetZone === "vo2")).toBe(false);
  });

  it("still gives a fresh week both sweet spot and the focus session", () => {
    const result = schedule(
      makeInput({ trainingLoad: { ctl: 50, atl: 40, tsb: 10 }, config: vo2Cfg }),
    );
    expect(result.filter((w) => w.type === "sweet_spot")).toHaveLength(1);
    expect(result.filter((w) => w.targetZone === "vo2")).toHaveLength(1);
  });
});

describe("weekday_max_minutes", () => {
  // makeInput's week is Mon 2026-04-20 .. Sun 2026-04-26.
  const capCfg = (cap: number | null): Config => ({
    ...BASE_CONFIG,
    scheduling: { ...BASE_CONFIG.scheduling, weekday_max_minutes: cap },
  });
  const isWeekend = (d: string): boolean => [0, 6].includes(new Date(d).getUTCDay());

  it("puts the long ride on a weekend day and keeps weekday rides under the cap", () => {
    for (const tsb of [10, 0, -15]) {
      const result = schedule(
        makeInput({ trainingLoad: { ctl: 50, atl: 50 - tsb, tsb }, config: capCfg(60) }),
      );
      const long = result.find((w) => w.name === "Long Endurance Ride")!;
      expect(isWeekend(long.date)).toBe(true);
      for (const w of result) {
        if (w.type === "cycling" && w.intensity === "easy" && !isWeekend(w.date)) {
          expect(w.durationMin).toBeLessThanOrEqual(60);
        }
      }
    }
  });

  it("moves the long ride off a weekday when the window starts mid-week", () => {
    // Thu..Wed window: uncapped, the last easy ride (Wednesday) becomes long.
    const thursday = { startDate: "2026-04-23" };
    const uncapped = schedule(makeInput(thursday)).find((w) => w.name === "Long Endurance Ride")!;
    expect(isWeekend(uncapped.date)).toBe(false);
    const capped = schedule(makeInput({ ...thursday, config: capCfg(120) })).find(
      (w) => w.name === "Long Endurance Ride",
    )!;
    expect(isWeekend(capped.date)).toBe(true);
    for (const w of schedule(makeInput({ ...thursday, config: capCfg(120) }))) {
      if (w.type !== "cycling") continue;
      if (isWeekend(w.date)) continue;
      expect(w.durationMin, `${w.date} ${w.name}`).toBeLessThanOrEqual(120);
    }
  });

  it("caps an unstructured hard ride on a weekday", () => {
    // No zone distribution and no focus → Phase 2 places an unzoned "Hard Ride"
    // sized from hard_minutes, which has no steps to keep it short.
    const cfg: Config = {
      ...capCfg(60),
      load_targets: { ...BASE_CONFIG.load_targets, hard_minutes: 150 },
    };
    const result = schedule(
      makeInput({ trainingLoad: { ctl: 50, atl: 40, tsb: 10 }, config: cfg }),
    );
    const hard = result.filter((w) => w.name === "Hard Ride");
    expect(hard.length).toBeGreaterThan(0);
    for (const w of hard) {
      expect(w.durationMin).toBe(isWeekend(w.date) ? 150 : 60);
    }
  });

  it("promotes no long ride when both weekend days are taken", () => {
    const existing: IntervalsEvent[] = ["2026-04-25", "2026-04-26"].map(
      (d, i) =>
        ({
          id: i + 1,
          start_date_local: `${d}T00:00:00`,
          name: "Group Ride",
          category: "WORKOUT",
          type: "Ride",
        }) as IntervalsEvent,
    );
    const result = schedule(makeInput({ config: capCfg(120), existingEvents: existing }));
    expect(result.some((w) => w.name === "Long Endurance Ride")).toBe(false);
    for (const w of result) {
      if (w.type === "cycling" && w.intensity === "easy") {
        expect(w.durationMin).toBeLessThanOrEqual(120);
      }
    }
  });

  describe("partial-window weeks", () => {
    const ride = (date: string, name: string, load: number, type = "Ride"): IntervalsEvent => ({
      id: 1,
      start_date_local: `${date}T00:00:00`,
      name,
      category: "WORKOUT",
      type,
      icu_training_load: load,
    });
    const load = (tsb: number) => ({ ctl: 46, atl: 46 - tsb, tsb });
    // The week of Mon 2026-10-26: an off-cycle run had already filled Mon-Fri at
    // 207 TSS with no long ride, leaving the Monday cron only Sat/Sun.
    const filledMonFri: IntervalsEvent[] = [
      ride("2026-10-26", "Easy Ride", 48),
      ride("2026-10-27", "Cyclist Strength Routine", 0, "WeightTraining"),
      ride("2026-10-28", "Easy Ride", 48),
      ride("2026-10-29", "Sweet Spot Intervals", 63),
      ride("2026-10-30", "Easy Ride", 48),
    ];
    const week = {
      startDate: "2026-10-26",
      config: capCfg(120),
      existingEvents: filledMonFri,
    };

    it("keeps the long ride when only Sat/Sun are open, and keeps strength off Saturday", () => {
      // Tuesday already holds the week's one lift, so the second is dropped
      // rather than placed the day before the long ride.
      const result = schedule(makeInput({ ...week, trainingLoad: load(0) }));
      expect(result.map((w) => [w.date, w.name])).toEqual([
        ["2026-10-31", "Rest Day"],
        ["2026-11-01", "Long Endurance Ride"],
      ]);
      expect(result[1].durationMin).toBe(BASE_CONFIG.load_targets.long_minutes);
      // 207 existing + 115 for the 180-min long: the 322 that holds CTL 46.
      expect(windowTss(result, filledMonFri, week.startDate)).toBeGreaterThanOrEqual(7 * 46);
    });

    it("keeps the long ride on a fatigued week, as a full window would", () => {
      const result = schedule(makeInput({ ...week, trainingLoad: load(-15) }));
      expect(result.map((w) => [w.date, w.name])).toEqual([
        ["2026-10-31", "Rest Day"],
        ["2026-11-01", "Long Endurance Ride"],
      ]);
    });

    it("lets a very fatigued week keep the rest when it would be its only one", () => {
      const result = schedule(
        makeInput({
          ...week,
          existingEvents: [...filledMonFri, ride("2026-10-31", "Easy Ride", 48)],
          trainingLoad: load(-25),
        }),
      );
      expect(result.map((w) => [w.date, w.type])).toEqual([["2026-11-01", "rest"]]);
    });

    it("moves the rest to another open day rather than dropping it", () => {
      // Only Thu and Sun open. Sun follows strength, so the rule would rest it,
      // but only Sun fits the long ride.
      const events = [
        ride("2026-10-26", "Sweet Spot Intervals", 150),
        ride("2026-10-27", "Cyclist Strength Routine", 0, "WeightTraining"),
        ride("2026-10-28", "Easy Ride", 150),
        ride("2026-10-30", "Easy Ride", 150),
        ride("2026-10-31", "Cyclist Strength Routine", 0, "WeightTraining"),
      ];
      const result = schedule(
        makeInput({ ...week, existingEvents: events, trainingLoad: load(0) }),
      );
      expect(result.map((w) => [w.date, w.name])).toEqual([
        ["2026-10-29", "Rest Day"],
        ["2026-11-01", "Long Endurance Ride"],
      ]);
    });

    // Thu, Sat and Sun open: Sat takes strength, the rule rests Thu (after the
    // Wed strength), and Sun holds the long ride.
    const mostlyFilled = (easyLoad: number): IntervalsEvent[] => [
      ride("2026-10-26", "Sweet Spot Intervals", easyLoad),
      ride("2026-10-27", "Easy Ride", easyLoad),
      ride("2026-10-28", "Cyclist Strength Routine", 0, "WeightTraining"),
      ride("2026-10-30", "Easy Ride", easyLoad),
    ];

    it("rides the rest day when the existing events leave the week short of holding CTL", () => {
      const result = schedule(
        makeInput({ ...week, existingEvents: mostlyFilled(48), trainingLoad: load(0) }),
      );
      expect(result.some((w) => w.type === "rest")).toBe(false);
      const thursday = result.find((w) => w.date === "2026-10-29")!;
      expect(thursday).toMatchObject({ type: "cycling", name: "Easy Ride", intensity: "easy" });
      expect(thursday.durationMin).toBe(BASE_CONFIG.load_targets.easy_minutes);
      expect(thursday.load).toBeGreaterThan(0);
      expect(result.at(-1)!.name).toBe("Long Endurance Ride");
    });

    it("keeps the rest day when the existing events already hold CTL", () => {
      const result = schedule(
        makeInput({ ...week, existingEvents: mostlyFilled(100), trainingLoad: load(0) }),
      );
      expect(result.find((w) => w.date === "2026-10-29")!.type).toBe("rest");
    });

    it("keeps the rest day on a back-off week however short the load", () => {
      const result = schedule(
        makeInput({ ...week, existingEvents: mostlyFilled(48), trainingLoad: load(-15) }),
      );
      expect(result.some((w) => w.type === "rest")).toBe(true);
    });

    it("keeps the rest day when a fixed ride has no planned load", () => {
      // Without its load this week reads short, though the ride may hold CTL.
      const events = mostlyFilled(100).map((e) =>
        e.name === "Sweet Spot Intervals" ? { ...e, icu_training_load: undefined } : e,
      );
      const result = schedule(
        makeInput({ ...week, existingEvents: events, trainingLoad: load(0) }),
      );
      expect(result.find((w) => w.date === "2026-10-29")!.type).toBe("rest");
    });

    it("keeps the rest day when a fixed day is a completed ride with no event", () => {
      const result = schedule(
        makeInput({
          ...week,
          existingEvents: mostlyFilled(48).filter(
            (e) => !e.start_date_local.startsWith("2026-10-27"),
          ),
          completedDates: ["2026-10-27"],
          trainingLoad: load(0),
        }),
      );
      expect(result.find((w) => w.date === "2026-10-29")!.type).toBe("rest");
    });

    it("does not count holiday days as fixed when deciding to ride the rest day", () => {
      // 2 fixed days against 3 open. Counting the 2 holiday days as fixed would
      // make the week look mostly filled and short, and ride the rest day.
      const result = schedule(
        makeInput({
          ...week,
          existingEvents: [
            ride("2026-10-26", "Sweet Spot Intervals", 48),
            ride("2026-10-27", "Cyclist Strength Routine", 0, "WeightTraining"),
          ],
          holidayDates: ["2026-10-28", "2026-10-30"],
          trainingLoad: load(0),
        }),
      );
      expect(result.some((w) => w.type === "rest")).toBe(true);
    });

    it("gives a very fatigued week the long ride when day 0 is open for its rest", () => {
      // Sat is open as day 0 of a weekend-start window, so resting elsewhere is
      // possible and the long ride wins.
      const result = schedule(
        makeInput({
          startDate: "2026-10-31",
          config: capCfg(120),
          existingEvents: [],
          trainingLoad: load(-25),
        }),
      );
      expect(result.some((w) => w.name === "Long Endurance Ride")).toBe(true);
      expect(result.some((w) => w.type === "rest")).toBe(true);
    });

    it("keeps the only weekend day for the long ride over strength", () => {
      // Sun is the only day that fits the long ride and strength is still owed.
      const events = [
        ride("2026-10-26", "Sweet Spot Intervals", 63),
        ride("2026-10-27", "Easy Ride", 48),
        ride("2026-10-29", "Easy Ride", 48),
        ride("2026-10-31", "Easy Ride", 48),
      ];
      const result = schedule(
        makeInput({ ...week, existingEvents: events, trainingLoad: load(0) }),
      );
      expect(result.find((w) => w.date === "2026-11-01")!.name).toBe("Long Endurance Ride");
      expect(result.some((w) => w.date === "2026-11-01" && w.type === "weights")).toBe(false);
    });

    it("keeps the only weekend day for the long ride over the quality session", () => {
      const events = [
        ride("2026-10-26", "Easy Ride", 48),
        ride("2026-10-27", "Cyclist Strength Routine", 0, "WeightTraining"),
        ride("2026-10-28", "Easy Ride", 48),
        ride("2026-10-29", "Easy Ride", 48),
        ride("2026-10-30", "Cyclist Strength Routine", 0, "WeightTraining"),
        ride("2026-10-31", "Easy Ride", 48),
      ];
      const result = schedule(
        makeInput({ ...week, existingEvents: events, trainingLoad: load(0) }),
      );
      expect(result.map((w) => [w.date, w.name])).toEqual([["2026-11-01", "Long Endurance Ride"]]);
    });

    it("keeps the rest day when most of the window is still open", () => {
      const result = schedule(
        makeInput({
          ...week,
          existingEvents: [ride("2026-10-29", "Easy Ride", 48)],
          trainingLoad: load(0),
        }),
      );
      expect(result.some((w) => w.type === "rest")).toBe(true);
    });
  });

  it("rolls a floor shortfall the weekday cap clips over to weekend easy rides", () => {
    // Mon..Sun week: Sunday takes the long ride, Saturday stays a standard
    // easy ride that can absorb what the capped weekday rides can't.
    const cfg: Config = {
      ...capCfg(80),
      load_targets: { ...BASE_CONFIG.load_targets, easy_max_minutes: 150 },
      blocks: [{ name: "W", start_date: "2026-04-01", end_date: "2026-05-31", ctl_floor: 80 }],
    };
    const input = makeInput({
      trainingLoad: { ctl: 50, atl: 50, tsb: 0 },
      config: cfg,
    });
    const result = schedule(input);
    const easy = result.filter(
      (w) => w.type === "cycling" && w.intensity === "easy" && w.name === "Easy Ride",
    );
    const weekday = easy.filter((w) => !isWeekend(w.date));
    const weekend = easy.filter((w) => isWeekend(w.date));
    expect(weekday.length).toBeGreaterThan(0);
    expect(weekend.length).toBeGreaterThan(0);
    for (const w of weekday) expect(w.durationMin).toBe(80);
    // The weekend picks up what the weekdays couldn't — past what an even
    // split alone would have given it.
    for (const w of weekend) expect(w.durationMin).toBeGreaterThan(80);
    // This floor asks for more than every ceiling allows, so the weekend ride
    // fills to easy_max_minutes and the rest is left unmet, not forced.
    for (const w of weekend) expect(w.durationMin).toBe(150);
  });

  it("caps a ctl_floor stretch on weekdays", () => {
    const cfg: Config = {
      ...capCfg(80),
      load_targets: { ...BASE_CONFIG.load_targets, easy_max_minutes: 150 },
      blocks: [{ name: "W", start_date: "2026-04-01", end_date: "2026-05-31", ctl_floor: 80 }],
    };
    const result = schedule(makeInput({ trainingLoad: { ctl: 50, atl: 50, tsb: 0 }, config: cfg }));
    const weekdayEasy = result.filter(
      (w) => w.type === "cycling" && w.intensity === "easy" && !isWeekend(w.date),
    );
    expect(weekdayEasy.length).toBeGreaterThan(0);
    for (const w of weekdayEasy) expect(w.durationMin).toBeLessThanOrEqual(80);
  });

  it("changes nothing when unset", () => {
    const a = schedule(makeInput());
    const b = schedule(makeInput({ config: capCfg(null) }));
    expect(b).toEqual(a);
  });
});

describe("strength placement around the long ride", () => {
  // Mon 2026-04-20 window; a 120-min weekday cap keeps the long ride on the weekend.
  const cfg: Config = {
    ...BASE_CONFIG,
    scheduling: { ...BASE_CONFIG.scheduling, weekday_max_minutes: 120 },
  };
  const tsb = (v: number) => ({ ctl: 46, atl: 46 - v, tsb: v });
  const dayOf = (plan: PlannedWorkout[], pred: (w: PlannedWorkout) => boolean): string[] =>
    plan.filter(pred).map((w) => w.date);
  const isLong = (w: PlannedWorkout) => w.name === "Long Endurance Ride";
  const isLift = (w: PlannedWorkout) => w.type === "weights";
  const prevDay = (d: string): string => {
    const x = new Date(d);
    x.setUTCDate(x.getUTCDate() - 1);
    return x.toISOString().slice(0, 10);
  };
  const expectLiftsClearOfLongRide = (plan: PlannedWorkout[]): void => {
    const [long] = dayOf(plan, isLong);
    expect(long).toBeDefined();
    const lifts = dayOf(plan, isLift);
    expect(lifts).not.toContain(long);
    expect(lifts).not.toContain(prevDay(long));
  };

  it("puts the long ride on the last weekend day at every fatigue tier", () => {
    for (const v of [10, 0, -15, -25]) {
      const plan = schedule(makeInput({ config: cfg, trainingLoad: tsb(v) }));
      expect(dayOf(plan, isLong)).toEqual(["2026-04-26"]);
      expectLiftsClearOfLongRide(plan);
    }
  });

  it("keeps lifts off the weekend on a fatigued week that starts a day late", () => {
    // Previously: Fri lift, Sat long ride, Sun lift.
    const plan = schedule(
      makeInput({ config: cfg, trainingLoad: tsb(-15), completedDates: ["2026-04-20"] }),
    );
    expect(dayOf(plan, isLong)).toEqual(["2026-04-26"]);
    expectLiftsClearOfLongRide(plan);
    expect(dayOf(plan, isLift)).toEqual(["2026-04-24"]);
  });

  it("does not stack a lift on a quality day that precedes the long ride", () => {
    // Window Wed 04-22 .. Tue 04-28 with a quality ride already on Wednesday:
    // the sweet spot lands Friday, the long ride Sunday... and with Saturday the
    // only quality slot left the lift must not follow it there.
    const plan = schedule(
      makeInput({
        config: cfg,
        startDate: "2026-04-22",
        trainingLoad: tsb(0),
        existingEvents: [
          {
            start_date_local: "2026-04-22T00:00:00",
            name: "VO2 Max Intervals",
            category: "WORKOUT",
            type: "Ride",
          },
        ],
      }),
    );
    expectLiftsClearOfLongRide(plan);
  });

  it("keeps lifts off the day before a long ride already on the calendar", () => {
    const plan = schedule(
      makeInput({
        config: cfg,
        trainingLoad: tsb(-15),
        completedDates: ["2026-04-20", "2026-04-21"],
        existingEvents: [
          {
            start_date_local: "2026-04-25T00:00:00",
            name: "Long Endurance Ride",
            category: "WORKOUT",
            type: "Ride",
          },
        ],
      }),
    );
    expect(dayOf(plan, isLift)).not.toContain("2026-04-24");
  });

  it("still places one lift the day before the long ride when the week has no other slot", () => {
    // Only Sat/Sun open and no strength yet this week: one lift outranks the
    // spacing rule, but it never takes the long-ride day itself.
    const filled = ["2026-04-20", "2026-04-21", "2026-04-22", "2026-04-23", "2026-04-24"];
    const plan = schedule(makeInput({ config: cfg, trainingLoad: tsb(0), completedDates: filled }));
    expect(dayOf(plan, isLift)).toEqual(["2026-04-25"]);
    expect(dayOf(plan, isLong)).toEqual(["2026-04-26"]);
  });

  it("does not rest on the long-ride day in a very fatigued week with no day-0 rest", () => {
    // Monday and Thursday taken: no open day follows the Wednesday lift, so the
    // rest used to fall to the last open day (Sunday) and push the long ride
    // to Saturday.
    const plan = schedule(
      makeInput({
        config: cfg,
        trainingLoad: tsb(-25),
        completedDates: ["2026-04-20", "2026-04-23"],
      }),
    );
    expect(dayOf(plan, isLong)).toEqual(["2026-04-26"]);
    expect(dayOf(plan, (w) => w.type === "rest")).toEqual(["2026-04-25"]);
    expectLiftsClearOfLongRide(plan);
  });

  it("holds the spacing against the ride's actual day for every tier and taken-day pair", () => {
    const week = ["20", "21", "22", "23", "24", "25", "26"].map((d) => `2026-04-${d}`);
    for (const v of [10, 0, -15, -25]) {
      for (let a = -1; a < 7; a++) {
        for (let b = a; b < 7; b++) {
          const taken = [...new Set([a, b].filter((i) => i >= 0).map((i) => week[i]))];
          const plan = schedule(
            makeInput({ config: cfg, trainingLoad: tsb(v), completedDates: taken }),
          );
          const [long] = dayOf(plan, isLong);
          if (!long) continue;
          const lifts = dayOf(plan, isLift);
          const where = `tsb ${v}, taken ${taken.join(",") || "none"}`;
          expect(lifts, where).not.toContain(long);
          // The day before is allowed only as the week's single, last-resort lift.
          if (lifts.includes(prevDay(long))) expect(lifts.length, where).toBe(1);
        }
      }
    }
  });

  it("never places a lift on a day that already holds a calendar ride", () => {
    const plan = schedule(
      makeInput({
        config: cfg,
        trainingLoad: tsb(0),
        existingEvents: [
          {
            start_date_local: "2026-04-20T00:00:00",
            name: "Easy Ride",
            category: "WORKOUT",
            type: "Ride",
          },
        ],
      }),
    );
    expect(plan.some((w) => w.date === "2026-04-20")).toBe(false);
  });

  it("names a stacked lift as the evening session and leaves a standalone one plain", () => {
    const plan = schedule(makeInput({ config: cfg, trainingLoad: tsb(0) }));
    const lifts = plan.filter(isLift);
    expect(lifts.length).toBe(2);
    for (const lift of lifts) {
      const stacked = plan.some((w) => w.date === lift.date && w.type !== "weights");
      expect(lift.name.replace(/ \(optional\)$/, "")).toBe(stacked ? "Strength — PM" : "Strength");
      expect(lift.description.includes(STACKED_LIFT_NOTE)).toBe(stacked);
    }
    expect(lifts.some((l) => l.name.includes("— PM"))).toBe(true);
  });
});

describe("season strength dose", () => {
  // makeInput plans the week starting Mon 2026-04-20.
  const blockCfg = (
    extra: Partial<NonNullable<Config["blocks"]>[number]>,
    base: Config = BASE_CONFIG,
  ): Config => ({
    ...base,
    blocks: [{ name: "Test block", start_date: "2026-04-01", end_date: "2026-05-31", ...extra }],
  });
  const lifts = (plan: PlannedWorkout[]): PlannedWorkout[] =>
    plan.filter((w) => w.type === "weights");
  const tsb = (v: number) => ({ ctl: 46, atl: 46 - v, tsb: v });

  it("takes the session count from the active block", () => {
    expect(lifts(schedule(makeInput({ config: blockCfg({ weight_sessions: 1 }) }))).length).toBe(1);
    expect(lifts(schedule(makeInput({ config: blockCfg({}) }))).length).toBe(2);
    // Outside the block's dates the top-level count is back in force.
    const after = schedule(
      makeInput({ config: blockCfg({ weight_sessions: 1 }), startDate: "2026-06-01" }),
    );
    expect(lifts(after).length).toBe(2);
  });

  it("still lets the taper and a very fatigued week cap a block's count", () => {
    const cfg = blockCfg({ weight_sessions: 2 });
    expect(lifts(schedule(makeInput({ config: cfg, weeksToRace: 0 }))).length).toBe(0);
    expect(lifts(schedule(makeInput({ config: cfg, trainingLoad: tsb(-30) }))).length).toBe(1);
  });

  it("uses the maintenance routine in a block that asks for it", () => {
    const base: Config = {
      ...BASE_CONFIG,
      weight_training_maintenance: { name: "Maintain", duration_minutes: 35, description: "2x5" },
    };
    const plan = schedule(
      makeInput({
        config: blockCfg({ strength_routine: "maintenance", weight_sessions: 1 }, base),
      }),
    );
    expect(lifts(plan).map((w) => [routineName(w), w.durationMin])).toEqual([["Maintain", 35]]);
    // No maintenance routine defined: fall back to the default one.
    const fallback = schedule(makeInput({ config: blockCfg({ strength_routine: "maintenance" }) }));
    expect(lifts(fallback).every((w) => routineName(w) === "Strength")).toBe(true);
  });

  describe("{reps}", () => {
    const base: Config = {
      ...BASE_CONFIG,
      weight_training: { ...BASE_CONFIG.weight_training, description: "Squat 3x{reps}" },
    };
    const repsAt = (startDate: string, config: Config, load = tsb(10)): string =>
      lifts(schedule(makeInput({ config, startDate, trainingLoad: load })))[0].description;

    it("renders the heavy end outside a progressing block", () => {
      expect(repsAt("2026-04-20", base)).toContain("Squat 3x5-6");
      expect(repsAt("2026-04-20", blockCfg({}, base))).toContain("Squat 3x5-6");
    });

    it("walks down four weeks a rung inside a progressing block", () => {
      const cfg = blockCfg({ progression: true, start_date: "2026-04-06" }, base);
      expect(repsAt("2026-04-06", cfg)).toContain("Squat 3x8-10"); // week 1
      expect(repsAt("2026-04-27", cfg)).toContain("Squat 3x8-10"); // week 4
      expect(repsAt("2026-05-04", cfg)).toContain("Squat 3x6-8"); // week 5
      const long = blockCfg(
        { progression: true, start_date: "2026-04-06", end_date: "2026-07-26" },
        base,
      );
      expect(repsAt("2026-06-01", long)).toContain("Squat 3x5-6"); // week 9
      expect(repsAt("2026-07-20", long)).toContain("Squat 3x5-6"); // holds
    });

    it("repeats the previous rung on a back-off week", () => {
      const cfg = blockCfg({ progression: true, start_date: "2026-04-06" }, base);
      expect(repsAt("2026-05-04", cfg, tsb(-15))).toContain("Squat 3x8-10");
    });
  });

  describe("bike_floor_hours", () => {
    const cfg = blockCfg({ bike_floor_hours: 6 });

    it("gives the week one lift when recent riding is under the floor", () => {
      expect(lifts(schedule(makeInput({ config: cfg, recentRideHours: 4.1 }))).length).toBe(1);
      expect(lifts(schedule(makeInput({ config: cfg, recentRideHours: 6 }))).length).toBe(2);
    });

    it("abstains without ride history or without a floor", () => {
      expect(lifts(schedule(makeInput({ config: cfg }))).length).toBe(2);
      expect(lifts(schedule(makeInput({ recentRideHours: 0 }))).length).toBe(2);
    });

    it("turns a standalone second lift into a ride when the planned week falls short", () => {
      // A fatigued week un-stacks its lifts, so each takes a day from the bike.
      const input = { trainingLoad: tsb(-15), recentRideHours: 8 };
      const open = schedule(makeInput({ ...input, config: blockCfg({ bike_floor_hours: 1 }) }));
      expect(lifts(open).length).toBe(2);
      const rideMin = (plan: PlannedWorkout[]): number =>
        plan
          .filter((w) => w.type === "cycling" || w.type === "sweet_spot")
          .reduce((s, w) => s + (w.durationMin ?? 0), 0);
      const floor = rideMin(open) / 60 + 0.5; // just above what the week holds with two lifts
      const gated = schedule(
        makeInput({ ...input, config: blockCfg({ bike_floor_hours: floor }) }),
      );
      expect(lifts(gated).length).toBe(1);
      // The earlier lift stays; the later one's day is now an easy ride with load.
      expect(lifts(gated)[0].date).toBe(lifts(open)[0].date);
      const swapped = gated.find((w) => w.date === lifts(open)[1].date)!;
      expect(swapped.name).toBe("Easy Ride");
      expect(swapped.load).toBeGreaterThan(0);
      expect(swapped.priority).toBe(4); // ranked as the ride it now is, not as a second lift
      expect(rideMin(gated)).toBeGreaterThan(rideMin(open));
    });

    it("judges the week after the season floor has lengthened its rides", () => {
      // Fatigue tier 'moderate' keeps the ctl_floor stretch on; a first lift on
      // its own day and a stacked second one. With the easy rides stretched the
      // week clears a floor it would miss at their standard length.
      const base = { trainingLoad: { ctl: 40, atl: 40, tsb: 0 }, recentRideHours: 20 };
      const rideMin = (plan: PlannedWorkout[]): number =>
        plan
          .filter((w) => w.type === "cycling" || w.type === "sweet_spot")
          .reduce((s, w) => s + (w.durationMin ?? 0), 0);
      const plain = schedule(makeInput({ ...base, config: blockCfg({}) }));
      const stretched = schedule(makeInput({ ...base, config: blockCfg({ ctl_floor: 60 }) }));
      expect(rideMin(stretched)).toBeGreaterThan(rideMin(plain));
      const floor = (rideMin(plain) + rideMin(stretched)) / 2 / 60;
      const both = schedule(
        makeInput({ ...base, config: blockCfg({ ctl_floor: 60, bike_floor_hours: floor }) }),
      );
      expect(both.map((w) => [w.date, w.type])).toEqual(stretched.map((w) => [w.date, w.type]));
    });

    it("leaves stacked lifts alone, since they take no day from the bike", () => {
      const plan = schedule(
        makeInput({
          trainingLoad: tsb(10),
          recentRideHours: 20,
          config: blockCfg({ bike_floor_hours: 20 }),
        }),
      );
      expect(lifts(plan).length).toBe(2);
    });

    it("abstains on the planned side when a fixed day's ride time is unknown", () => {
      // One day already ridden: its duration isn't known here, so the week's
      // ride time can't be judged and the plan matches one with no floor at all.
      const input = {
        trainingLoad: tsb(-15),
        recentRideHours: 20,
        completedDates: ["2026-04-21"],
      };
      const names = (config: Config): string[][] =>
        schedule(makeInput({ ...input, config })).map((w) => [w.date, w.name]);
      const noFloor = names(blockCfg({}));
      expect(noFloor.filter(([, n]) => n.startsWith("Strength")).length).toBe(2);
      expect(names(blockCfg({ bike_floor_hours: 20 }))).toEqual(noFloor);
    });
  });

  describe("cutting-order priorities", () => {
    it("ranks quality, long ride, first lift, easy rides, second lift", () => {
      const plan = schedule(makeInput({ trainingLoad: tsb(10) }));
      for (const w of plan) {
        if (w.type === "rest") expect(w.priority).toBeUndefined();
        else if (w.type === "sweet_spot" || (w.type === "cycling" && w.intensity === "hard"))
          expect(w.priority).toBe(1);
        else if (w.name === "Long Endurance Ride") expect(w.priority).toBe(2);
        else if (w.type === "cycling") expect(w.priority).toBe(4);
      }
      expect(lifts(plan).map((w) => w.priority)).toEqual([3, 5]);
    });

    it("marks only the second lift optional", () => {
      const [first, second] = lifts(schedule(makeInput({ trainingLoad: tsb(10) })));
      expect(first.name).not.toContain("(optional)");
      expect(first.description).not.toContain(OPTIONAL_LIFT_NOTE);
      expect(second.name.endsWith("(optional)")).toBe(true);
      expect(second.description.startsWith(OPTIONAL_LIFT_NOTE)).toBe(true);
    });

    it("treats a lift already on the calendar as the first", () => {
      const plan = schedule(
        makeInput({
          trainingLoad: tsb(10),
          existingEvents: [
            {
              start_date_local: "2026-04-20T00:00:00",
              name: "Strength",
              category: "WORKOUT",
              type: "WeightTraining",
            },
          ],
        }),
      );
      expect(lifts(plan).map((w) => w.priority)).toEqual([5]);
    });
  });
});

describe("yoga", () => {
  const YOGA_CONFIG: Config = { ...BASE_CONFIG, yoga: { ...BASE_CONFIG.yoga, enabled: true } };
  const yogaInput = (overrides: Partial<SchedulerInput> = {}): SchedulerInput =>
    makeInput({ config: YOGA_CONFIG, ...overrides });
  const yogaOf = (plan: PlannedWorkout[]): PlannedWorkout[] =>
    plan.filter((w) => w.type === "yoga");
  const isQuality = (w: PlannedWorkout): boolean =>
    w.type === "sweet_spot" || (w.type === "cycling" && w.intensity === "hard");
  const nextDay = (d: string): string => {
    const t = new Date(d + "T00:00:00Z");
    t.setUTCDate(t.getUTCDate() + 1);
    return t.toISOString().slice(0, 10);
  };

  it("adds nothing when disabled", () => {
    expect(yogaOf(schedule(makeInput()))).toHaveLength(0);
  });

  it("leaves every other session exactly as it was", () => {
    const tiers = [10, 0, -15, -25];
    for (const t of tiers) {
      const load = { ctl: 50, atl: 50 - t, tsb: t };
      const without = schedule(makeInput({ trainingLoad: load }));
      const withYoga = schedule(yogaInput({ trainingLoad: load })).filter((w) => w.type !== "yoga");
      expect(withYoga).toEqual(without);
    }
  });

  for (const [label, tsb] of [
    ["fresh", 10],
    ["moderate", 0],
    ["fatigued", -15],
    ["very fatigued", -25],
  ] as const) {
    it(`never shares a lift or quality day, nor precedes a quality ride (${label})`, () => {
      const plan = schedule(yogaInput({ trainingLoad: { ctl: 50, atl: 50 - tsb, tsb } }));
      const yoga = yogaOf(plan);
      expect(yoga.length).toBeGreaterThan(0);
      for (const y of yoga) {
        const sameDay = plan.filter((w) => w.date === y.date && w !== y);
        expect(sameDay.some((w) => w.type === "weights" || isQuality(w))).toBe(false);
        expect(plan.some((w) => w.date === nextDay(y.date) && isQuality(w))).toBe(false);
      }
    });
  }

  it("places the configured count, zero-load, on separate days", () => {
    const yoga = yogaOf(schedule(yogaInput()));
    expect(yoga).toHaveLength(2);
    expect(new Set(yoga.map((w) => w.date)).size).toBe(2);
    for (const y of yoga) {
      expect(y.load).toBeUndefined();
      expect(y.intensityFactor).toBeUndefined();
      expect(y.durationMin).toBe(45);
      expect(y.priority).toBe(6);
    }
  });

  it("prefers a rest day when one is eligible", () => {
    // Very fatigued: the week opens with a rest day and holds no quality ride.
    const plan = schedule(yogaInput({ trainingLoad: { ctl: 50, atl: 75, tsb: -25 } }));
    const restDates = plan.filter((w) => w.type === "rest").map((w) => w.date);
    expect(restDates.length).toBeGreaterThan(0);
    expect(yogaOf(plan).every((y) => restDates.includes(y.date))).toBe(true);
  });

  it("skips a rest day that falls the day before a quality ride", () => {
    const plan = schedule(yogaInput());
    for (const rest of plan.filter((w) => w.type === "rest")) {
      if (plan.some((w) => w.date === nextDay(rest.date) && isQuality(w))) {
        expect(yogaOf(plan).map((w) => w.date)).not.toContain(rest.date);
      }
    }
  });

  it("sorts after the day's ride and keeps the plan in date order", () => {
    const plan = schedule(yogaInput());
    const dates = plan.map((w) => w.date);
    expect(dates).toEqual([...dates].sort());
    for (const y of yogaOf(plan)) {
      const day = plan.filter((w) => w.date === y.date);
      expect(day[day.length - 1]).toBe(y);
    }
  });

  it("counts yoga already on the calendar toward the quota, without locking its day", () => {
    const existing: IntervalsEvent = {
      start_date_local: "2026-04-20T00:00:00",
      name: "Yoga",
      category: "WORKOUT",
      type: "Yoga",
    };
    const plan = schedule(yogaInput({ existingEvents: [existing] }));
    expect(yogaOf(plan)).toHaveLength(1);
    expect(yogaOf(plan)[0].date).not.toBe("2026-04-20");
    // The day still gets planned: yoga is an add-on, not the day's session.
    expect(plan.some((w) => w.date === "2026-04-20")).toBe(true);
  });

  it("counts yoga already done this week toward the quota", () => {
    const plan = schedule(yogaInput({ completedYogaDates: ["2026-04-20"] }));
    expect(yogaOf(plan)).toHaveLength(1);
    expect(yogaOf(plan)[0].date).not.toBe("2026-04-20");
  });

  it("ignores completed yoga outside the window", () => {
    const plan = schedule(yogaInput({ completedYogaDates: ["2026-04-13", "2026-04-27"] }));
    expect(yogaOf(plan)).toHaveLength(2);
  });

  it("recognises yoga by type or by name, for events and activities alike", () => {
    expect(isYoga({ type: "Yoga", name: "Morning flow" })).toBe(true);
    expect(isYoga({ type: "Workout", name: "Yoga" })).toBe(true);
    expect(isYoga({ type: "Other", name: "Evening yoga class" })).toBe(true);
    expect(isYoga({ type: "Ride", name: "Easy Ride" })).toBe(false);
    expect(isYoga({ type: "Workout" })).toBe(false);
    expect(isYoga({ type: "Ride", name: "Yogananda loop" })).toBe(false);
    // The name only decides when the type is generic.
    expect(isYoga({ type: "Ride", name: "Yoga legs ride" })).toBe(false);
    expect(isYoga({ type: "WeightTraining", name: "Strength + yoga cooldown" })).toBe(false);
    expect(isYoga({ type: "Note", name: "Yoga tonight?" })).toBe(false);
    expect(isYoga({ name: "Yoga" })).toBe(true);
  });

  it("treats a ride named like yoga as a ride: it locks its day", () => {
    const ride: IntervalsEvent = {
      start_date_local: "2026-04-22T00:00:00",
      name: "Yoga legs ride",
      category: "WORKOUT",
      type: "Ride",
    };
    const plan = schedule(yogaInput({ existingEvents: [ride] }));
    expect(plan.some((w) => w.date === "2026-04-22")).toBe(false);
  });

  it("keeps yoga off the last evening before a quality ride beyond the window", () => {
    // Fill days 0-5 so only the last day (Sun 4/26) is open to the planner.
    const locked: IntervalsEvent[] = [20, 21, 22, 23, 24, 25].map((d) => ({
      start_date_local: `2026-04-${d}T00:00:00`,
      name: "Easy Ride",
      category: "WORKOUT",
      type: "Ride",
      icu_training_load: 48,
    }));
    const vo2Monday: IntervalsEvent = {
      start_date_local: "2026-04-27T00:00:00",
      name: "VO2 Max Intervals",
      category: "WORKOUT",
      type: "Ride",
    };
    const without = schedule(yogaInput({ existingEvents: locked }));
    expect(yogaOf(without).map((w) => w.date)).toEqual(["2026-04-26"]);
    const withNext = schedule(yogaInput({ existingEvents: locked, followingEvents: [vo2Monday] }));
    expect(yogaOf(withNext)).toHaveLength(0);
  });

  it("reads only a quality ride from the day after, and only that day", () => {
    const easyNext: IntervalsEvent = {
      start_date_local: "2026-04-27T00:00:00",
      name: "Easy Ride",
      category: "WORKOUT",
      type: "Ride",
    };
    const qualityLater: IntervalsEvent = {
      start_date_local: "2026-04-28T00:00:00",
      name: "Sweet Spot Intervals",
      category: "WORKOUT",
      type: "Ride",
    };
    const base = schedule(yogaInput());
    const plan = schedule(yogaInput({ followingEvents: [easyNext, qualityLater] }));
    expect(plan).toEqual(base);
  });

  it("classifies a calendar yoga session as carrying no training stress", () => {
    expect(
      classifyExistingEvent({
        start_date_local: "2026-04-20",
        name: "Recovery Yoga",
        category: "WORKOUT",
      }),
    ).toBe("other");
  });

  it("pushes as a Yoga event with a duration and no planned load", () => {
    const y = yogaOf(schedule(yogaInput()))[0];
    const event = workoutToEvent(y);
    expect(event.type).toBe("Yoga");
    expect(event.category).toBe("WORKOUT");
    expect(event.moving_time).toBe(45 * 60);
    expect(event.icu_training_load).toBeUndefined();
    expect(event.icu_intensity).toBeUndefined();
  });

  it("stays off holiday days", () => {
    const plan = schedule(
      yogaInput({ holidayDates: ["2026-04-20", "2026-04-21", "2026-04-22", "2026-04-23"] }),
    );
    for (const y of yogaOf(plan)) {
      expect(["2026-04-20", "2026-04-21", "2026-04-22", "2026-04-23"]).not.toContain(y.date);
    }
  });
});

describe("block secondary_zone", () => {
  // makeInput plans the week starting 2026-04-20.
  const withThresholdBlock = (secondary?: "vo2"): Config => ({
    ...BASE_CONFIG,
    blocks: [
      {
        name: "Build",
        start_date: "2026-04-01",
        end_date: "2026-05-31",
        hard_zone_focus: "threshold",
        ...(secondary ? { secondary_zone: secondary } : {}),
      },
    ],
  });
  const zones = (r: ReturnType<typeof schedule>) =>
    r
      .filter((w) => w.intensity === "hard" && w.type !== "weights")
      .map((w) => w.targetZone ?? w.type);

  it("rides focus + secondary on a fresh week, with no sweet spot", () => {
    const r = schedule(
      makeInput({ trainingLoad: { ctl: 50, atl: 40, tsb: 10 }, config: withThresholdBlock("vo2") }),
    );
    expect([...zones(r)].sort()).toEqual(["threshold", "vo2"]);
    expect(r.some((w) => w.type === "sweet_spot")).toBe(false);
  });

  it("keeps sweet spot beside the focus on a fresh week without a secondary", () => {
    const r = schedule(
      makeInput({ trainingLoad: { ctl: 50, atl: 40, tsb: 10 }, config: withThresholdBlock() }),
    );
    expect([...zones(r)].sort()).toEqual(["sweet_spot", "threshold"]);
  });

  it("keeps sweet spot in the slot when the week already holds a hard ride", () => {
    const r = schedule(
      makeInput({
        trainingLoad: { ctl: 50, atl: 40, tsb: 10 },
        config: withThresholdBlock("vo2"),
        existingEvents: [
          {
            id: 1,
            start_date_local: "2026-04-22",
            name: "FTP Test (20 min)",
            category: "WORKOUT",
            type: "Ride",
          },
        ],
      }),
    );
    expect(zones(r)).toEqual(["sweet_spot"]);
  });

  it("rides only the focus on a moderate week", () => {
    const r = schedule(
      makeInput({ trainingLoad: { ctl: 50, atl: 48, tsb: 2 }, config: withThresholdBlock("vo2") }),
    );
    expect(zones(r)).toEqual(["threshold"]);
  });

  it("keeps the gentler sweet spot on a fatigued week", () => {
    const r = schedule(
      makeInput({
        trainingLoad: { ctl: 50, atl: 70, tsb: -15 },
        config: withThresholdBlock("vo2"),
      }),
    );
    expect(zones(r)).toEqual(["sweet_spot"]);
  });
});
