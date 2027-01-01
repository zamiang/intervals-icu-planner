import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  activeBlock,
  blockWeek,
  CTL_WEEK_RESPONSE,
  floorTargetTss,
  longRideMinutes,
  progressionStep,
  projectCtl,
  secondLiftGate,
  weightSessionsOn,
  windowTss,
} from "../src/blocks.js";
import { loadConfig } from "../src/config.js";
import { addLocalDays } from "../src/dates.js";
import { formatBlock } from "../src/cli.js";
import type { Config, TrainingBlock } from "../src/types.js";

const AUTUMN: TrainingBlock = {
  name: "Autumn VO2",
  start_date: "2026-09-19",
  end_date: "2026-11-22",
  hard_zone_focus: "vo2",
};
const WINTER: TrainingBlock = {
  name: "Winter base",
  start_date: "2026-12-07",
  end_date: "2027-02-28",
  ctl_floor: 48,
};

describe("activeBlock", () => {
  it("matches inclusively on both ends and nothing in the gap", () => {
    const blocks = [AUTUMN, WINTER];
    expect(activeBlock("2026-09-19", blocks)).toBe(AUTUMN);
    expect(activeBlock("2026-11-22", blocks)).toBe(AUTUMN);
    expect(activeBlock("2026-11-23", blocks)).toBeUndefined();
    expect(activeBlock("2027-01-15", blocks)).toBe(WINTER);
    expect(activeBlock("2026-01-15", undefined)).toBeUndefined();
  });
});

describe("blockWeek", () => {
  it("counts 1-based weeks and rounds a partial final week up", () => {
    expect(blockWeek("2026-09-19", AUTUMN)).toEqual({ week: 1, of: 10 });
    expect(blockWeek("2026-09-26", AUTUMN)).toEqual({ week: 2, of: 10 });
    expect(blockWeek("2026-11-22", AUTUMN)).toEqual({ week: 10, of: 10 });
    expect(blockWeek("2026-12-07", WINTER)).toEqual({ week: 1, of: 12 });
  });
});

describe("projectCtl / floorTargetTss", () => {
  it("holds CTL steady when the week averages CTL per day", () => {
    expect(projectCtl(50, 350)).toBeCloseTo(50);
    expect(projectCtl(50, 0)).toBeCloseTo(50 * (1 - CTL_WEEK_RESPONSE));
  });

  it("targets exactly the load that lands on the floor", () => {
    const target = floorTargetTss(45, 48, 7);
    expect(projectCtl(45, target)).toBeCloseTo(48, 0);
  });

  it("abstains with no CTL history rather than prescribe from nothing", () => {
    expect(floorTargetTss(0, 48, 7)).toBe(0);
  });

  it("caps the climb back at the ramp guard's rate", () => {
    // CTL 33 after a break, floor 48: reaching 48 in a week would be a ~45%
    // ramp; the cap holds it to max_weekly_ramp_pct.
    const target = floorTargetTss(33, 48, 7);
    expect(projectCtl(33, target)).toBeCloseTo(33 * 1.07, 0);
  });
});

describe("windowTss", () => {
  it("adds calendar load inside the window and ignores load outside it", () => {
    const planned = [
      {
        date: "2026-12-07",
        type: "cycling" as const,
        name: "",
        description: "",
        intensity: "easy" as const,
        load: 48,
      },
    ];
    const existing = [
      { start_date_local: "2026-12-10T00:00:00", name: "Ride", icu_training_load: 100 },
      { start_date_local: "2026-12-14T00:00:00", name: "Next week", icu_training_load: 999 },
      { start_date_local: "2026-12-06T00:00:00", name: "Yesterday", icu_training_load: 999 },
    ];
    expect(windowTss(planned, existing, "2026-12-07")).toBe(148);
  });
});

describe("formatBlock", () => {
  const cfg = {
    scheduling: { hard_zone_focus: null },
    blocks: [AUTUMN, WINTER],
  } as unknown as Config;

  it("names the block, its week and its focus", () => {
    expect(formatBlock("2026-09-21", cfg, 45)).toBe(
      "Autumn VO2 (week 1 of 10, ends 2026-11-22) — VO2 Max focus",
    );
  });

  it("shows the floor and the projection when given the week's load", () => {
    expect(formatBlock("2026-12-07", cfg, 47, 350)).toBe(
      "Winter base (week 1 of 12, ends 2027-02-28) — CTL 47.0 vs floor 48, 47.5 projected after this week",
    );
  });

  it("shows the progression step on a progressing block", () => {
    const prog = { ...cfg, blocks: [{ ...AUTUMN, progression: true }] } as Config;
    expect(formatBlock("2026-10-05", prog, 45)).toBe(
      "Autumn VO2 (week 3 of 10, ends 2026-11-22) — VO2 Max focus — progression step 1",
    );
  });

  it("points at the next block from a gap", () => {
    expect(formatBlock("2026-11-30", cfg, 45)).toBe("none — next: Winter base from 2026-12-07");
  });
});

describe("loadConfig blocks", () => {
  let tmpDir: string;
  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wp-blocks-"));
  });
  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const BASE = `
weight_training: { name: "S", duration_minutes: 60, description: "x" }
sweet_spot: { name: "SS", duration_minutes: 60, description: "x" }
`;
  const load = async (extra: string): Promise<Config> => {
    const file = path.join(tmpDir, "config.yaml");
    await fs.writeFile(file, BASE + extra, "utf8");
    return loadConfig(file);
  };

  it("defaults to no blocks and a 120-minute easy ceiling", async () => {
    const cfg = await load("");
    expect(cfg.blocks).toEqual([]);
    expect(cfg.load_targets.easy_max_minutes).toBe(120);
  });

  it("parses blocks and sorts them by start date", async () => {
    const cfg = await load(`
blocks:
  - { name: "Winter", start_date: "2026-12-07", end_date: "2027-02-28", ctl_floor: 48 }
  - { name: "Autumn", start_date: "2026-09-19", end_date: "2026-11-22", hard_zone_focus: vo2 }
`);
    expect(cfg.blocks!.map((b) => b.name)).toEqual(["Autumn", "Winter"]);
    expect(cfg.blocks![0]).toEqual({
      name: "Autumn",
      start_date: "2026-09-19",
      end_date: "2026-11-22",
      hard_zone_focus: "vo2",
    });
    expect(cfg.blocks![1].ctl_floor).toBe(48);
  });

  it("parses a secondary zone alongside the focus", async () => {
    const cfg = await load(`
blocks:
  - { name: "W", start_date: "2026-12-07", end_date: "2027-02-28", hard_zone_focus: threshold, secondary_zone: vo2 }
`);
    expect(cfg.blocks![0].secondary_zone).toBe("vo2");
  });

  it("keeps an explicit null focus distinct from an omitted one", async () => {
    const cfg = await load(`
blocks:
  - { name: "A", start_date: "2026-01-01", end_date: "2026-01-31", hard_zone_focus: null }
  - { name: "B", start_date: "2026-02-01", end_date: "2026-02-28" }
`);
    expect(cfg.blocks![0].hard_zone_focus).toBeNull();
    expect("hard_zone_focus" in cfg.blocks![1]).toBe(false);
  });

  it.each([
    [
      "overlapping blocks",
      `
  - { name: "A", start_date: "2026-01-01", end_date: "2026-01-31" }
  - { name: "B", start_date: "2026-01-31", end_date: "2026-02-28" }`,
      /overlap/,
    ],
    [
      "an inverted window",
      `
  - { name: "A", start_date: "2026-02-01", end_date: "2026-01-01" }`,
      /start_date must not be after/,
    ],
    [
      "a malformed date",
      `
  - { name: "A", start_date: "Jan 1 2026", end_date: "2026-01-31" }`,
      /YYYY-MM-DD/,
    ],
    [
      "a missing name",
      `
  - { start_date: "2026-01-01", end_date: "2026-01-31" }`,
      /name/,
    ],
    [
      "a bad focus",
      `
  - { name: "A", start_date: "2026-01-01", end_date: "2026-01-31", hard_zone_focus: sweet_spot }`,
      /hard_zone_focus/,
    ],
    [
      "a secondary zone without a focus",
      `
  - { name: "A", start_date: "2026-01-01", end_date: "2026-01-31", secondary_zone: vo2 }`,
      /secondary_zone needs a hard_zone_focus/,
    ],
    [
      "a secondary zone equal to the focus",
      `
  - { name: "A", start_date: "2026-01-01", end_date: "2026-01-31", hard_zone_focus: vo2, secondary_zone: vo2 }`,
      /must differ/,
    ],
    [
      "a bad secondary zone",
      `
  - { name: "A", start_date: "2026-01-01", end_date: "2026-01-31", hard_zone_focus: vo2, secondary_zone: tempo }`,
      /secondary_zone must be one of/,
    ],
    [
      "a fractional session count",
      `
  - { name: "A", start_date: "2026-01-01", end_date: "2026-01-31", weight_sessions: 1.5 }`,
      /weight_sessions/,
    ],
    [
      "an unknown strength routine",
      `
  - { name: "A", start_date: "2026-01-01", end_date: "2026-01-31", strength_routine: heavy }`,
      /strength_routine/,
    ],
    [
      "more sessions than days",
      `
  - { name: "A", start_date: "2026-01-01", end_date: "2026-01-31", weight_sessions: 8 }`,
      /weight_sessions/,
    ],
    [
      "an infinite bike floor",
      `
  - { name: "A", start_date: "2026-01-01", end_date: "2026-01-31", bike_floor_hours: .inf }`,
      /bike_floor_hours/,
    ],
    [
      "a NaN bike floor",
      `
  - { name: "A", start_date: "2026-01-01", end_date: "2026-01-31", bike_floor_hours: .nan }`,
      /bike_floor_hours/,
    ],
    [
      "a non-positive bike floor",
      `
  - { name: "A", start_date: "2026-01-01", end_date: "2026-01-31", bike_floor_hours: 0 }`,
      /bike_floor_hours/,
    ],
    [
      "a non-positive floor",
      `
  - { name: "A", start_date: "2026-01-01", end_date: "2026-01-31", ctl_floor: 0 }`,
      /ctl_floor/,
    ],
  ])("rejects %s", async (_label, body, err) => {
    await expect(load(`blocks:${body}\n`)).rejects.toThrow(err);
  });

  it("rejects the removed sweet_spot_if with a pointer to the change", async () => {
    await expect(load("load_targets: { sweet_spot_if: 0.88 }\n")).rejects.toThrow(
      /sweet_spot_if was removed/,
    );
  });

  it("rejects an unknown load_targets key", async () => {
    await expect(load("load_targets: { easy_minuts: 90 }\n")).rejects.toThrow(
      /easy_minuts is not a recognized key/,
    );
  });

  it("parses progression and defaults the long-ride ceiling to long_minutes", async () => {
    const cfg = await load(`
load_targets: { long_minutes: 150 }
blocks:
  - { name: "A", start_date: "2026-01-01", end_date: "2026-01-31", progression: true }
`);
    expect(cfg.blocks![0].progression).toBe(true);
    expect(cfg.load_targets.long_max_minutes).toBe(150);
  });

  it.each([
    ["no block before it", ""],
    [
      "a gap before it",
      `  - { name: "A", start_date: "2026-01-01", end_date: "2026-01-30", progression: true }\n`,
    ],
    [
      "a block before it that doesn't progress",
      `  - { name: "A", start_date: "2026-01-01", end_date: "2026-01-31" }\n`,
    ],
  ])("rejects progression: continue with %s", async (_label, before) => {
    await expect(
      load(
        `blocks:\n${before}  - { name: "B", start_date: "2026-02-01", end_date: "2026-02-28", progression: continue }\n`,
      ),
    ).rejects.toThrow(/progression: continue/);
  });

  it("rejects a non-boolean progression", async () => {
    await expect(
      load(`blocks:
  - { name: "A", start_date: "2026-01-01", end_date: "2026-01-31", progression: "yes" }
`),
    ).rejects.toThrow(/progression/);
  });

  it("rejects a long-ride ceiling below long_minutes", async () => {
    await expect(
      load("load_targets: { long_minutes: 180, long_max_minutes: 150 }\n"),
    ).rejects.toThrow(/long_max_minutes/);
  });

  it("rejects an easy ceiling below the standard easy ride", async () => {
    await expect(
      load("load_targets: { easy_minutes: 90, easy_max_minutes: 60 }\n"),
    ).rejects.toThrow(/easy_max_minutes/);
  });

  it("loads the repo's own config.yaml", async () => {
    const cfg = await loadConfig("config.yaml");
    expect(cfg.blocks!.length).toBeGreaterThan(0);
  });
});

describe("progressionStep / longRideMinutes", () => {
  const cfg = (blocks: TrainingBlock[], longMax = 210): Config =>
    ({
      blocks,
      load_targets: { long_minutes: 180, long_max_minutes: longMax },
    }) as unknown as Config;
  const PROG = { ...AUTUMN, progression: true };

  it("climbs one step every two block weeks", () => {
    const c = cfg([PROG]);
    expect(progressionStep("2026-09-19", c)).toBe(0); // week 1
    expect(progressionStep("2026-09-28", c)).toBe(0); // week 2
    expect(progressionStep("2026-10-03", c)).toBe(1); // week 3
    expect(progressionStep("2026-10-17", c)).toBe(2); // week 5
    expect(progressionStep("2026-11-21", c)).toBe(4); // week 10
  });

  it("is 0 outside a block and in a block without progression", () => {
    expect(progressionStep("2026-10-17", cfg([AUTUMN]))).toBe(0);
    expect(progressionStep("2026-12-01", cfg([PROG]))).toBe(0);
  });

  it("keeps climbing across a block with progression: continue", () => {
    const next: TrainingBlock = {
      name: "Next",
      start_date: addLocalDays(PROG.end_date, 1),
      end_date: addLocalDays(PROG.end_date, 28),
      progression: "continue",
    };
    const before = progressionStep(PROG.end_date, cfg([PROG, next]));
    expect(progressionStep(next.start_date, cfg([PROG, next]))).toBeGreaterThanOrEqual(before);
    expect(progressionStep(next.start_date, cfg([PROG, { ...next, progression: true }]))).toBe(0);
  });

  it("throws on a continue block with nothing adjacent to continue from", () => {
    const gap: TrainingBlock = {
      name: "Gap",
      start_date: addLocalDays(PROG.end_date, 8),
      end_date: addLocalDays(PROG.end_date, 28),
      progression: "continue",
    };
    expect(() => progressionStep(gap.start_date, cfg([PROG, gap]))).toThrow(/continue/);
  });

  it("drops one step on a back-off week, never below 0", () => {
    const c = cfg([PROG]);
    expect(progressionStep("2026-10-17", c, true)).toBe(1);
    expect(progressionStep("2026-09-19", c, true)).toBe(0);
  });

  it("grows the long ride 15 min per step up to the ceiling", () => {
    expect(longRideMinutes(0, cfg([]))).toBe(180);
    expect(longRideMinutes(1, cfg([]))).toBe(195);
    expect(longRideMinutes(4, cfg([]))).toBe(210);
    expect(longRideMinutes(4, cfg([], 180))).toBe(180); // default ceiling: no growth
  });
});

describe("block strength settings", () => {
  let tmpDir: string;
  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wp-strength-"));
  });
  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });
  const load = async (): Promise<Config> => {
    const file = path.join(tmpDir, "config.yaml");
    await fs.writeFile(
      file,
      `
weight_training: { name: "S", duration_minutes: 45, description: "x" }
weight_training_maintenance: { name: "M", duration_minutes: 35, description: "y" }
sweet_spot: { name: "SS", duration_minutes: 60, description: "x" }
blocks:
  - { name: "Winter", start_date: "2026-12-07", end_date: "2027-02-28", weight_sessions: 2, bike_floor_hours: 6 }
  - { name: "Season", start_date: "2027-05-03", end_date: "2027-09-26", weight_sessions: 1, strength_routine: maintenance }
`,
      "utf8",
    );
    return loadConfig(file);
  };

  it("loads the block overrides and the maintenance routine", async () => {
    const cfg = await load();
    expect(cfg.weight_training_maintenance?.name).toBe("M");
    expect(cfg.blocks?.[0]).toMatchObject({ weight_sessions: 2, bike_floor_hours: 6 });
    expect(cfg.blocks?.[1]).toMatchObject({ weight_sessions: 1, strength_routine: "maintenance" });
  });

  it("weightSessionsOn follows the block and falls back between blocks", async () => {
    const cfg = await load();
    expect(weightSessionsOn("2027-06-07", cfg)).toBe(1);
    expect(weightSessionsOn("2027-03-15", cfg)).toBe(cfg.scheduling.weight_sessions);
  });

  it("secondLiftGate closes only under a floor it can judge", async () => {
    const cfg = await load();
    expect(secondLiftGate("2026-12-07", cfg, 4.1)).toEqual({ open: false, floorHours: 6 });
    expect(secondLiftGate("2026-12-07", cfg, 6)).toEqual({ open: true, floorHours: 6 });
    expect(secondLiftGate("2026-12-07", cfg, undefined)).toEqual({ open: true, floorHours: 6 });
    expect(secondLiftGate("2027-06-07", cfg, 0)).toEqual({ open: true });
  });
});
