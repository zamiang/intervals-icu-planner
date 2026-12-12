import { describe, it, expect } from "vitest";
import {
  easyEnduranceWorkout,
  sweetSpotWorkout,
  hardIntervalWorkout,
  structuredWorkoutFor,
  INTERVAL_LADDERS,
  estimateIntensityFactor,
  VO2_30_15_LADDER,
  strengthReps,
} from "../src/workout.js";
import type { PlannedWorkout } from "../src/types.js";

describe("easyEnduranceWorkout", () => {
  it("writes the power band ahead of the HR zone, in the order the parser expects", () => {
    const w = easyEnduranceWorkout(75, 62);
    // An HR-only step leaves normalized_power at 0 (broken planned load); the
    // power target fixes it, and `% Z2 HR` is the order Intervals.icu parses.
    // The target is a ±6% band centered on the planned IF: an exact percent is
    // unrideable outdoors and gets ignored, which showed up as easy rides
    // consistently ridden ~10% over target.
    expect(w.text).toContain("56-68% Z2 HR");
    expect(w.text.trim().startsWith("- 75m")).toBe(true);
    expect(w.minutes).toBe(75);
  });

  it("reports an intensityFactor matching the band midpoint", () => {
    // Intervals.icu derives planned load from the band midpoint (the whole
    // percent the band is built around); intensityFactor must mirror it so a
    // caller's submitted TSS matches the step Intervals.icu reads.
    expect(easyEnduranceWorkout(180, 62).intensityFactor).toBe(0.62);
    expect(easyEnduranceWorkout(75, 63).intensityFactor).toBe(0.63);
    expect(easyEnduranceWorkout(75, 63).text).toContain("57-69% Z2 HR");
  });
});

describe("sweetSpotWorkout", () => {
  const w = sweetSpotWorkout();

  it("uses power targets so Intervals.icu derives watts from stored FTP", () => {
    expect(w.text).toContain("88-94%");
    expect(w.text).not.toContain("HR"); // power-targeted, not HR
  });

  it("has a warmup, a repeated main set, and a cooldown", () => {
    expect(w.text).toContain("Warmup");
    expect(w.text).toContain("Main Set 3x");
    expect(w.text).toContain("12m 88-94%");
    expect(w.text).toContain("Cooldown");
  });

  it("reports a total duration consistent with its steps", () => {
    // 10 warmup + 3x(0.5+0.5) openers + 3x(12+5) main + 8 cooldown = 72
    expect(w.minutes).toBe(72);
  });
});

describe("hardIntervalWorkout", () => {
  it("builds a VO2 Max session as 30/15 sets with power targets off stored FTP", () => {
    const w = hardIntervalWorkout("vo2");
    expect(w.text).toContain("Set 1 10x\n- 30s 115-125% VO2 Max 30s hard\n- 15s 50-55% 15s easy");
    expect(w.text).toContain("Set 2 10x");
    expect(w.text).not.toContain("Set 3");
    expect(w.text).not.toContain("HR"); // power-targeted, not HR
    // 12 warmup + 2 openers + 3 settle + 2x10x0.75 sets + 3 between + 8 cooldown = 43
    expect(w.minutes).toBe(43);
  });

  it("climbs the 30/15 ladder from 2x10 to 3x13 and holds there", () => {
    const work = (step: number): number =>
      (hardIntervalWorkout("vo2", step).text.match(/VO2 Max 30s hard/g) ?? []).length;
    const sets = (step: number): number =>
      (hardIntervalWorkout("vo2", step).text.match(/^Set \d+ (\d+)x/gm) ?? [])
        .map((l) => Number(/(\d+)x/.exec(l)![1]))
        .reduce((a, b) => a + b, 0);
    expect(VO2_30_15_LADDER.map((r) => r.sets * r.reps)).toEqual([20, 30, 36, 39]);
    for (let i = 1; i < VO2_30_15_LADDER.length; i++) expect(sets(i)).toBeGreaterThan(sets(i - 1));
    expect(sets(3)).toBe(39);
    expect(work(3)).toBe(3); // one step line per set
    expect(hardIntervalWorkout("vo2", 99).text).toBe(hardIntervalWorkout("vo2", 3).text);
  });

  it("smooths 30/15 cycles in the IF estimate the way NP's 30-s window does", () => {
    // 4th-power weighting each 30 s step would read ~0.9+; the smoothed
    // estimate sits just above sweet spot, as the 30/15 sets ride.
    expect(hardIntervalWorkout("vo2").intensityFactor).toBe(0.8);
    expect(hardIntervalWorkout("vo2", 3).intensityFactor).toBe(0.85);
  });

  it("refuses to smooth a cycle longer than NP's window", () => {
    expect(() =>
      estimateIntensityFactor([
        {
          title: "Long",
          reps: 3,
          smooth: true,
          steps: [
            { min: 1, lo: 120, hi: 120, label: "on" },
            { min: 1, lo: 50, hi: 50, label: "off" },
          ],
        },
      ]),
    ).toThrow(/2-min cycle/);
  });

  it("builds a threshold session at 95-102% FTP", () => {
    const w = hardIntervalWorkout("threshold");
    expect(w.text).toContain("Main Set 4x");
    expect(w.text).toContain("8m 95-102% Threshold");
    expect(w.minutes).toBe(70); // 12 + 2 + 4x(8+4) + 8
  });

  it("builds an anaerobic session of short, very-high-power efforts", () => {
    const w = hardIntervalWorkout("anaerobic");
    expect(w.text).toContain("Main Set 8x");
    expect(w.text).toContain("1m 125-140% Anaerobic");
    expect(w.minutes).toBe(46); // 12 + 2 + 8x(1+2) + 8
  });

  it("estimates each session's IF as normalized power over its steps", () => {
    // NP weights hard efforts by the 4th power, so a short VO2 session reads
    // harder than a longer sweet-spot one despite a lower average power.
    expect(sweetSpotWorkout().intensityFactor).toBe(0.8);
    expect(hardIntervalWorkout("threshold").intensityFactor).toBe(0.84);
    for (const z of ["threshold", "vo2", "anaerobic"] as const) {
      const ifv = hardIntervalWorkout(z).intensityFactor;
      expect(ifv).toBeGreaterThan(0.75);
      expect(ifv).toBeLessThan(1);
    }
  });

  it("climbs each ladder, adding work time at every rung and holding at the top", () => {
    const work = (text: string): number => {
      const m = /Main Set (\d+)x\n- (\d+)m/.exec(text)!;
      return Number(m[1]) * Number(m[2]);
    };
    for (const z of ["threshold", "anaerobic"] as const) {
      const ladder = INTERVAL_LADDERS[z];
      for (let i = 1; i < ladder.length; i++) {
        expect(work(hardIntervalWorkout(z, i).text)).toBeGreaterThanOrEqual(
          work(hardIntervalWorkout(z, i - 1).text),
        );
      }
      expect(hardIntervalWorkout(z, 99).text).toBe(hardIntervalWorkout(z, ladder.length - 1).text);
    }
    expect(hardIntervalWorkout("threshold", 4).text).toContain(
      "Main Set 3x\n- 15m 95-100% Threshold",
    );
    expect(sweetSpotWorkout(2).text).toContain("Main Set 2x\n- 20m 88-94% Sweet spot");
    expect(sweetSpotWorkout(3).text).toContain("20m 90-95%");
    expect(sweetSpotWorkout(-1).text).toBe(sweetSpotWorkout(0).text);
  });

  it("builds the stamped progression step from a planned workout", () => {
    const s = structuredWorkoutFor(
      planned({ intensity: "hard", targetZone: "vo2", progressionStep: 2 }),
    );
    expect(s?.text).toContain("Set 3 12x");
  });

  it("falls back to the sweet-spot session for the sweet_spot zone", () => {
    expect(hardIntervalWorkout("sweet_spot").text).toBe(sweetSpotWorkout().text);
  });
});

const planned = (over: Partial<PlannedWorkout>): PlannedWorkout => ({
  date: "2026-06-22",
  type: "cycling",
  name: "Ride",
  description: "prose",
  intensity: "easy",
  ...over,
});

describe("structuredWorkoutFor", () => {
  it("builds a power workout for the sweet-spot session", () => {
    const s = structuredWorkoutFor(planned({ type: "sweet_spot", intensity: "hard" }));
    expect(s?.text).toContain("88-94%");
  });

  it("builds a power+HR endurance workout for an easy ride with duration and IF", () => {
    const s = structuredWorkoutFor(
      planned({ intensity: "easy", durationMin: 90, intensityFactor: 0.62 }),
    );
    expect(s?.text).toContain("56-68% Z2 HR"); // power band (load from midpoint) + HR-zone target (display)
    expect(s?.minutes).toBe(90);
  });

  it("returns null for easy rides with no planned duration", () => {
    expect(structuredWorkoutFor(planned({ intensity: "easy", intensityFactor: 0.62 }))).toBeNull();
  });

  it("returns null for easy rides with no planned IF (no power target to compute load)", () => {
    expect(structuredWorkoutFor(planned({ intensity: "easy", durationMin: 90 }))).toBeNull();
  });

  it("builds the target zone's interval session for a hard cycling ride", () => {
    const s = structuredWorkoutFor(planned({ intensity: "hard", targetZone: "vo2" }));
    expect(s?.text).toContain("Set 1 10x");
    expect(s?.text).toContain("115-125% VO2 Max");
  });

  it("returns null for a hard ride with no target zone (no zone to build from)", () => {
    expect(structuredWorkoutFor(planned({ intensity: "hard", durationMin: 75 }))).toBeNull();
  });

  it("returns null for moderate-intensity rides (only easy rides get an HR workout)", () => {
    expect(structuredWorkoutFor(planned({ intensity: "moderate", durationMin: 75 }))).toBeNull();
  });

  it("returns null for weights and rest", () => {
    expect(structuredWorkoutFor(planned({ type: "weights", intensity: "hard" }))).toBeNull();
    expect(structuredWorkoutFor(planned({ type: "rest" }))).toBeNull();
  });
});

describe("strengthReps", () => {
  it("sits at the heavy end outside a progressing block", () => {
    expect(strengthReps(0, false)).toBe("5-6");
    expect(strengthReps(3, false)).toBe("5-6");
  });

  it("walks down two progression steps a rung and holds the last", () => {
    expect([0, 1, 2, 3, 4, 5, 9].map((s) => strengthReps(s, true))).toEqual([
      "8-10",
      "8-10",
      "6-8",
      "6-8",
      "5-6",
      "5-6",
      "5-6",
    ]);
  });
});
