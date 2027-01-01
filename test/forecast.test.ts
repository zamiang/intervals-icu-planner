import { describe, expect, it, vi } from "vitest";
import { parseArgs, runForecast } from "../src/cli.js";
import { loadConfig } from "../src/config.js";
import { addLocalDays } from "../src/dates.js";
import { forecastSeason, formatForecast, nextMonday, type ForecastInput } from "../src/forecast.js";
import { schedule } from "../src/scheduler.js";
import type { Activity, IntervalsEvent, PlannedWorkout, WellnessEntry } from "../src/types.js";

// The real scheduler, wrapped so a test can see what each week was given.
vi.mock("../src/scheduler.js", async (original) => {
  const actual = await original<typeof import("../src/scheduler.js")>();
  return { ...actual, schedule: vi.fn(actual.schedule) };
});

const MONDAY = "2027-01-04";
const config = await loadConfig("config.yaml");

const wellness = (today: string, ctl = 50, atl = 50): WellnessEntry[] =>
  Array.from({ length: 28 }, (_, i) => ({
    date: addLocalDays(today, i - 28),
    ctl,
    atl,
    tsb: ctl - atl,
  }));

const ride = (date: string, load: number): Activity => ({
  id: date,
  start_date_local: `${date}T07:00:00`,
  start_date: `${date}T12:00:00Z`,
  type: "Ride",
  icu_training_load: load,
  moving_time: 3600,
  icu_intensity: 0.65,
  icu_zone_times: null,
  icu_ss_time: null,
});

const input = (over: Partial<ForecastInput> = {}): ForecastInput => {
  const today = over.today ?? MONDAY;
  return {
    today,
    weeks: 4,
    completion: 1,
    config,
    events: [],
    activities: [],
    wellness: wellness(today),
    ...over,
  };
};

describe("nextMonday", () => {
  it.each([
    ["2027-01-04", "2027-01-04"],
    ["2027-01-05", "2027-01-11"],
    ["2027-01-10", "2027-01-11"],
  ])("%s -> %s", (today, monday) => expect(nextMonday(today)).toBe(monday));
});

describe("forecastSeason", () => {
  it("plans its first week exactly as the scheduler would", () => {
    const [week] = forecastSeason(input({ weeks: 1 })).weeks;
    const planned = schedule({
      startDate: MONDAY,
      existingEvents: [],
      trainingLoad: { ctl: 50, atl: 50, tsb: 0 },
      config,
      rampRatePct: 0,
      recentRideHours: 0,
    });
    expect(week.plannedTss).toBe(planned.reduce((s, w) => s + (w.load ?? 0), 0));
    expect(week.lifts).toBe(planned.filter((w) => w.type === "weights").length);
  });

  it("carries winter's long ride and ladder rung through early spring", () => {
    const { weeks } = forecastSeason(input({ weeks: 12 }));
    const spring = weeks.filter((w) => w.block === "Early spring");
    expect(spring).toHaveLength(4);
    for (const w of spring) {
      expect(w.longMinutes).toBe(config.load_targets.long_max_minutes);
      expect(w.sessions).toContain("VO2 3x13 30/15");
      expect(w.sessions.join()).not.toContain("Threshold");
    }
  });

  it("projects less fitness at lower completion", () => {
    const end = (completion: number): number =>
      forecastSeason(input({ completion, weeks: 1 })).weeks[0].ctl;
    expect(end(0.85)).toBeLessThan(end(1));
    expect(end(0)).toBeCloseTo(50 * Math.exp(-7 / 42), 5);
  });

  it("finishes the current week from logged rides and the calendar", () => {
    const today = "2027-01-02"; // Saturday
    const event = (date: string): IntervalsEvent => ({
      start_date_local: `${date}T00:00:00`,
      name: "Easy Ride",
      category: "WORKOUT",
      type: "Ride",
      icu_training_load: 100,
      moving_time: 3600,
    });
    // Today's planned 100 TSS was ridden as 40, so only the 40 counts.
    const { startCtl, weeks } = forecastSeason(
      input({ today, events: [event(today), event("2027-01-03")], activities: [ride(today, 40)] }),
    );
    const k = 1 - Math.exp(-1 / 42);
    const sat = 50 + k * (40 - 50);
    expect(startCtl).toBeCloseTo(sat + k * (100 - sat), 5);
    expect(weeks[0].start).toBe(MONDAY);
  });

  it("spaces a week's first sessions from the end of the forecast week before", () => {
    // Only Sunday is open in week 1, so its quality ride and lift land there.
    const day = (i: number, name: string): IntervalsEvent => ({
      start_date_local: `${addLocalDays(MONDAY, i)}T00:00:00`,
      name,
      category: "WORKOUT",
      type: "Ride",
      icu_training_load: 40,
      moving_time: 3600,
    });
    const events = [0, 1, 2, 3, 4].map((i) => day(i, "Easy Ride"));
    vi.mocked(schedule).mockClear();
    forecastSeason(input({ events: [...events, day(5, "Long Endurance Ride")], weeks: 2 }));
    const [week1, week2] = vi.mocked(schedule).mock.results.map((r) => r.value as PlannedWorkout[]);
    const hardOn = (ws: PlannedWorkout[], date: string): boolean =>
      ws.some((w) => w.date === date && w.intensity === "hard");
    expect(hardOn(week1, "2027-01-10")).toBe(true);
    expect(hardOn(week2, "2027-01-11")).toBe(false);
  });

  it("counts a calendar ride once and leaves holiday days empty", () => {
    const long: IntervalsEvent = {
      start_date_local: "2027-01-10T00:00:00",
      name: "Long Endurance Ride",
      category: "WORKOUT",
      type: "Ride",
      icu_training_load: 120,
      moving_time: 200 * 60,
    };
    const trip: IntervalsEvent = {
      start_date_local: "2027-01-11T00:00:00",
      end_date_local: "2027-01-18T00:00:00",
      name: "Trip",
      category: "HOLIDAY",
    };
    const { weeks } = forecastSeason(input({ events: [long, trip], weeks: 2 }));
    expect(weeks[0].longMinutes).toBe(200);
    expect(weeks[1]).toMatchObject({ holidayDays: 7, plannedTss: 0, plannedHours: 0, lifts: 0 });
  });
});

describe("forecast command", () => {
  it("defaults to 12 weeks and accepts --weeks", () => {
    expect(parseArgs(["forecast"])).toMatchObject({ command: "forecast", apply: false, weeks: 12 });
    expect(parseArgs(["forecast", "--weeks", "8"]).weeks).toBe(8);
  });

  it.each([["--apply"], ["--json"]])("rejects %s: it is read-only", (flag) => {
    expect(() => parseArgs(["forecast", flag])).toThrow("read-only");
  });

  it.each([["0"], ["2.5"], ["abc"], ["41"]])("rejects --weeks %s", (n) => {
    expect(() => parseArgs(["forecast", "--weeks", n])).toThrow("--weeks");
  });

  it("rejects --weeks with no value", () => {
    expect(() => parseArgs(["forecast", "--weeks"])).toThrow("--weeks");
  });

  it("prints both completion scenarios and calls no write method", async () => {
    const createEvent = vi.fn();
    const updateSportSettings = vi.fn();
    const client = {
      getEvents: async () => [],
      getActivities: async () => [],
      getTrainingLoadRange: async () => wellness(MONDAY),
      createEvent,
      updateSportSettings,
    };
    const lines: string[] = [];
    await runForecast(client, config, { today: MONDAY, weeks: 2, log: (m) => lines.push(m) });
    const text = lines.join("\n");
    expect(text).toContain("100% of the plan");
    expect(text).toContain("85% of the plan");
    expect(text).toContain("-- Winter base");
    expect(createEvent).not.toHaveBeenCalled();
    expect(updateSportSettings).not.toHaveBeenCalled();
  });

  it("marks a week outside every block", () => {
    const text = formatForecast([
      forecastSeason(input({ config: { ...config, blocks: [] }, weeks: 1 })),
    ]);
    expect(text).toContain("-- no block");
  });
});
