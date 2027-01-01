// Season forecast: run the real weekly scheduler forward, feeding each week's
// load into the next week's CTL/ATL, to show where the config is heading. It
// returns data and writes nothing. Weeks are still planned one at a time by
// `plan`; putting these on the calendar would lock days months ahead.
import { activeBlock } from "./blocks.js";
import { addLocalDays } from "./dates.js";
import { holidayDatesInWindow } from "./holidays.js";
import { computeWeeklyRampPct, recentRideHours, weeksUntil } from "./load.js";
import { isYoga, schedule } from "./scheduler.js";
import type { Activity, Config, IntervalsEvent, PlannedWorkout, WellnessEntry } from "./types.js";
import { INTERVAL_LADDERS, rung, SWEET_SPOT_LADDER, VO2_30_15_LADDER } from "./workout.js";
import type { Zone } from "./zones.js";

export const FORECAST_DEFAULT_WEEKS = 12;
export const FORECAST_MAX_WEEKS = 40;

const CTL_DAY = 1 - Math.exp(-1 / 42);
const ATL_DAY = 1 - Math.exp(-1 / 7);

export interface ForecastInput {
  today: string;
  weeks: number;
  completion: number; // share of every planned ride actually done, 0-1
  config: Config;
  events: IntervalsEvent[]; // holiday lookback through the end of the horizon
  activities: Activity[]; // trailing 28 days
  wellness: WellnessEntry[]; // trailing days with CTL/ATL
  zoneDistribution?: Record<Zone, number>; // held at today's mix for every week
  raceDate?: string;
}

export interface ForecastWeek {
  start: string; // Monday
  block?: string;
  plannedHours: number; // rides only
  plannedTss: number;
  sessions: string[]; // quality rides
  longMinutes: number; // 0 when the week has no long ride
  lifts: number;
  holidayDays: number;
  ctl: number; // at the end of the week, after `completion`
}

export interface SeasonForecast {
  completion: number;
  startCtl: number; // going into the first forecast week
  weeks: ForecastWeek[];
}

// The Monday the forecast starts from: today when today is Monday.
export function nextMonday(today: string): string {
  const dow = new Date(today).getUTCDay(); // bare YYYY-MM-DD parses as UTC
  return addLocalDays(today, (8 - dow) % 7);
}

const dayOf = (x: { start_date_local: string }): string => x.start_date_local.slice(0, 10);
const isRideEvent = (e: IntervalsEvent): boolean => /ride/i.test(e.type ?? "") && !isYoga(e);
const isRide = (w: PlannedWorkout): boolean => w.type === "cycling" || w.type === "sweet_spot";

// A forecast session as the calendar event `plan` would have pushed, so the next
// week's spacing rules see it. Only the fields the scheduler classifies by.
function asEvent(w: PlannedWorkout): IntervalsEvent {
  return {
    start_date_local: w.date,
    name: w.name,
    category: "WORKOUT",
    type: w.type === "weights" ? "WeightTraining" : w.type === "yoga" ? "Yoga" : "Ride",
    icu_intensity: w.intensityFactor,
  };
}

// "Threshold 4x10"-style name for a quality ride, off the same ladder rung the
// scheduler sized it from.
function sessionLabel(w: PlannedWorkout): string {
  if (w.type === "sweet_spot") {
    const s = rung(SWEET_SPOT_LADDER, w.progressionStep);
    return `Sweet spot ${s.reps}x${s.onMin}`;
  }
  if (w.targetZone === "vo2") {
    const s = rung(VO2_30_15_LADDER, w.progressionStep);
    return `VO2 ${s.sets}x${s.reps} 30/15`;
  }
  if (w.targetZone === "threshold" || w.targetZone === "anaerobic") {
    const s = rung(INTERVAL_LADDERS[w.targetZone], w.progressionStep);
    return `${w.targetZone === "threshold" ? "Threshold" : "Anaerobic"} ${s.reps}x${s.onMin}`;
  }
  return w.name;
}

export function forecastSeason(input: ForecastInput): SeasonForecast {
  const { today, config, completion } = input;
  const events = input.events.filter((e) => e.category !== "HOLIDAY");
  const first = nextMonday(today);

  // Days up to today count what was logged; planned load only fills in for a
  // day with no ride or lift on it yet.
  const logged = input.activities.filter((a) => dayOf(a) <= today);
  const trained = new Set(logged.filter((a) => !isYoga(a)).map(dayOf));
  const sum = (xs: (number | null | undefined)[]): number =>
    xs.reduce<number>((s, x) => s + (x ?? 0), 0);

  // CTL/ATL history, extended a day at a time. Today's own entry is provisional
  // (see latestTrainingLoad), so the roll starts from the last settled day.
  const history = input.wellness
    .filter((e) => e.ctl > 0 && e.date < today)
    .sort((a, b) => a.date.localeCompare(b.date));
  const last = history[history.length - 1];
  let ctl = last?.ctl ?? 0;
  let atl = last?.atl ?? 0;
  const rides: Parameters<typeof recentRideHours>[0] = [...logged];

  const rollDay = (date: string, planned: PlannedWorkout[]): void => {
    let load: number;
    if (trained.has(date) || date < today) {
      load = sum(logged.filter((a) => dayOf(a) === date).map((a) => a.icu_training_load));
    } else {
      const onDay = events.filter((e) => dayOf(e) === date);
      const work = planned.filter((w) => w.date === date);
      // Completion covers calendar sessions too: they are plans like the rest.
      load =
        completion * (sum(onDay.map((e) => e.icu_training_load)) + sum(work.map((w) => w.load)));
      const minutes =
        sum(onDay.filter(isRideEvent).map((e) => e.moving_time)) / 60 +
        sum(work.filter(isRide).map((w) => w.durationMin));
      rides.push({
        type: "Ride",
        start_date_local: date,
        moving_time: completion * minutes * 60,
      });
    }
    ctl += CTL_DAY * (load - ctl);
    atl += ATL_DAY * (load - atl);
    history.push({ date, ctl, atl, tsb: ctl - atl });
  };

  // Finish the current week from the calendar as it stands.
  for (let d = last ? addLocalDays(last.date, 1) : today; d < first; d = addLocalDays(d, 1)) {
    rollDay(d, []);
  }
  const startCtl = ctl;

  const weeks: ForecastWeek[] = [];
  let previous: PlannedWorkout[] = [];
  for (let w = 0; w < input.weeks; w++) {
    const start = addLocalDays(first, 7 * w);
    const end = addLocalDays(start, 6);
    const holidays = config.holidays.enabled
      ? holidayDatesInWindow(input.events, start, end)
      : new Set<string>();
    const weekAgo = addLocalDays(start, -7);
    // Same lookback as `plan`: sessions just before the window constrain
    // spacing without counting toward the week.
    const lookback = addLocalDays(start, -Math.max(1, config.scheduling.min_weight_gap_days - 1));
    const planned = schedule({
      startDate: start,
      existingEvents: [
        ...input.events.filter((e) => dayOf(e) >= lookback && dayOf(e) <= end),
        ...previous
          .filter((p) => p.date >= lookback && p.type !== "rest" && p.type !== "travel")
          .map(asEvent),
      ],
      trainingLoad: { ctl, atl, tsb: ctl - atl },
      config,
      zoneDistribution: input.zoneDistribution,
      rampRatePct: computeWeeklyRampPct(history.filter((e) => e.date >= weekAgo)),
      completedDates: [...trained].filter((d) => d >= start && d <= end),
      weeksToRace:
        input.raceDate && input.raceDate >= start ? weeksUntil(start, input.raceDate) : undefined,
      holidayDates: [...holidays],
      recentRideHours: recentRideHours(rides, start),
    });

    const fixed = events.filter((e) => dayOf(e) >= start && dayOf(e) <= end);
    const fixedRides = fixed.filter(isRideEvent);
    const plannedRides = planned.filter(isRide);
    const fixedLong = fixedRides.find((e) => /\blong\b/i.test(e.name));
    const plannedLong = plannedRides.find((r) => r.name === "Long Endurance Ride");
    for (let i = 0; i < 7; i++) rollDay(addLocalDays(start, i), planned);
    previous = planned;

    weeks.push({
      start,
      block: activeBlock(start, config.blocks)?.name,
      plannedHours:
        sum(fixedRides.map((e) => e.moving_time)) / 3600 +
        sum(plannedRides.map((r) => r.durationMin)) / 60,
      plannedTss: sum(fixed.map((e) => e.icu_training_load)) + sum(planned.map((p) => p.load)),
      sessions: [
        ...fixedRides
          .filter((e) => !/easy|endurance|recovery|long/i.test(e.name))
          .map((e) => e.name),
        ...plannedRides.filter((r) => r.intensity === "hard").map(sessionLabel),
      ],
      longMinutes: Math.round(
        fixedLong ? (fixedLong.moving_time ?? 0) / 60 : (plannedLong?.durationMin ?? 0),
      ),
      lifts:
        fixed.filter((e) => e.type === "WeightTraining").length +
        planned.filter((p) => p.type === "weights").length,
      holidayDays: holidays.size,
      ctl,
    });
  }
  return { completion, startCtl, weeks };
}

export function formatForecast(forecasts: SeasonForecast[]): string {
  const lines = [
    "=== Season Forecast (read-only — nothing is written to the calendar) ===",
    "Assumes normal readiness, today's FTP, and no trips beyond those on the calendar.",
  ];
  for (const f of forecasts) {
    lines.push(
      "",
      `If you ride ${Math.round(f.completion * 100)}% of the plan (CTL ${f.startCtl.toFixed(1)} going in):`,
      "week of     hours   TSS   long  lifts   CTL  quality sessions",
    );
    let block: string | undefined | null = null;
    for (const w of f.weeks) {
      if (w.block !== block) lines.push(`-- ${w.block ?? "no block"}`);
      block = w.block;
      const long = w.longMinutes > 0 ? `${w.longMinutes}m` : "-";
      const away = w.holidayDays > 0 ? ` (${w.holidayDays} holiday day(s))` : "";
      lines.push(
        [
          w.start,
          w.plannedHours.toFixed(1).padStart(6),
          String(Math.round(w.plannedTss)).padStart(5),
          long.padStart(6),
          String(w.lifts).padStart(6),
          w.ctl.toFixed(1).padStart(5),
          ` ${w.sessions.join(" + ") || "none"}${away}`,
        ].join(" "),
      );
    }
  }
  lines.push("", "Hours and TSS are as planned; CTL is after the completion rate above.");
  return lines.join("\n");
}
