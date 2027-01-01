import { promises as fs } from "node:fs";
import { parse } from "yaml";
import { addLocalDays } from "./dates.js";
import type {
  Config,
  FtpSyncConfig,
  FuelingConfig,
  HardZone,
  HolidaysConfig,
  LoadTargetsConfig,
  MealTemplates,
  PeriodizationConfig,
  ReadinessConfig,
  SchedulingConfig,
  StrengthRoutine,
  TrainingBlock,
  WorkoutDefinition,
  YogaConfig,
} from "./types.js";

const HARD_ZONES: readonly HardZone[] = ["threshold", "vo2", "anaerobic"];
const STRENGTH_ROUTINES: readonly StrengthRoutine[] = ["build", "maintenance"];

const SCHEDULING_DEFAULTS: SchedulingConfig = {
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
};

const PERIODIZATION_DEFAULTS: PeriodizationConfig = {
  taper_weeks: 4,
  taper_zero_weeks: 1,
  race_date: null,
};

const LOAD_TARGETS_DEFAULTS: LoadTargetsConfig = {
  easy_if: 0.62,
  easy_minutes: 75,
  easy_max_minutes: 120,
  long_minutes: 180,
  long_max_minutes: 180, // overridden below: an omitted ceiling tracks long_minutes (no growth)
  hard_if: 0.88,
  hard_minutes: 75,
};

const FTP_SYNC_DEFAULTS: FtpSyncConfig = {
  enabled: true,
  max_change_pct: 10,
};

const HOLIDAYS_DEFAULTS: HolidaysConfig = {
  enabled: true,
  mode: "skip",
  lookback_days: 60,
};

const YOGA_DEFAULTS: YogaConfig = {
  enabled: false,
  sessions_per_week: 2,
  name: "Yoga",
  duration_minutes: 45,
  description:
    "Recovery / mobility yoga — gentle flow or yin, not hot or power yoga. " +
    "Prioritise hips, hamstrings, thoracic spine and chest: the places a " +
    "riding position closes up. Breathe slowly through the nose; it should " +
    "leave you calmer and looser, not tired.",
};

const FUELING_DEFAULTS: FuelingConfig = {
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
};

const READINESS_DEFAULTS: ReadinessConfig = {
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
};

function validateScheduling(raw: unknown): Partial<SchedulingConfig> {
  if (raw == null) return {};
  if (typeof raw !== "object") {
    throw new Error("scheduling must be an object");
  }
  const obj = raw as Record<string, unknown>;
  const out: Partial<SchedulingConfig> = {};
  const numericFields: Exclude<
    keyof SchedulingConfig,
    "hard_zone_focus" | "weekday_max_minutes"
  >[] = [
    "tsb_fresh",
    "tsb_fatigued",
    "tsb_very_fatigued",
    "weight_sessions",
    "weight_sessions_very_fatigued",
    "weight_sessions_taper",
    "min_weight_gap_days",
    "max_weekly_ramp_pct",
    "hard_cycling_days",
  ];
  for (const field of numericFields) {
    if (obj[field] === undefined) continue;
    if (typeof obj[field] !== "number") {
      throw new Error(`scheduling.${field} must be a number`);
    }
    out[field] = obj[field] as number;
  }
  if (obj.hard_zone_focus !== undefined) {
    const v = obj.hard_zone_focus;
    if (v !== null && !HARD_ZONES.includes(v as HardZone)) {
      throw new Error(
        `scheduling.hard_zone_focus must be null or one of: ${HARD_ZONES.join(", ")}`,
      );
    }
    out.hard_zone_focus = v as HardZone | null;
  }
  if (obj.weekday_max_minutes !== undefined) {
    const v = obj.weekday_max_minutes;
    if (v !== null && (typeof v !== "number" || !Number.isFinite(v) || v <= 0)) {
      throw new Error("scheduling.weekday_max_minutes must be null or a positive number");
    }
    out.weekday_max_minutes = v as number | null;
  }
  return out;
}

function validateLoadTargets(raw: unknown): Partial<LoadTargetsConfig> {
  if (raw == null) return {};
  if (typeof raw !== "object") {
    throw new Error("load_targets must be an object");
  }
  const obj = raw as Record<string, unknown>;
  const out: Partial<LoadTargetsConfig> = {};
  const numericFields: (keyof LoadTargetsConfig)[] = [
    "easy_if",
    "easy_minutes",
    "easy_max_minutes",
    "long_minutes",
    "long_max_minutes",
    "hard_if",
    "hard_minutes",
  ];
  // Reject unknown keys instead of ignoring them: a removed or misspelled key
  // would otherwise look tunable while changing nothing.
  for (const key of Object.keys(obj)) {
    if (key === "sweet_spot_if") {
      throw new Error(
        "load_targets.sweet_spot_if was removed — sweet-spot load now comes from its structured steps; delete the key",
      );
    }
    if (!(numericFields as string[]).includes(key)) {
      throw new Error(`load_targets.${key} is not a recognized key`);
    }
  }
  for (const field of numericFields) {
    if (obj[field] === undefined) continue;
    if (typeof obj[field] !== "number") {
      throw new Error(`load_targets.${field} must be a number`);
    }
    out[field] = obj[field] as number;
  }
  return out;
}

function validateReadiness(raw: unknown): Partial<ReadinessConfig> {
  if (raw == null) return {};
  if (typeof raw !== "object") {
    throw new Error("readiness must be an object");
  }
  const obj = raw as Record<string, unknown>;
  const out: Partial<ReadinessConfig> = {};
  const booleanFields = ["enabled", "steps_enabled", "vent_enabled"] as const;
  for (const field of booleanFields) {
    if (obj[field] === undefined) continue;
    if (typeof obj[field] !== "boolean") {
      throw new Error(`readiness.${field} must be a boolean`);
    }
    out[field] = obj[field] as boolean;
  }
  // Exclude the boolean keys (validated above) so the indexed write type stays
  // `number` — this lets us use `as number` like the sibling validators instead
  // of an `as never` escape hatch.
  const numericFields: Exclude<
    keyof ReadinessConfig,
    (typeof booleanFields)[number] | "vent_epoch_start"
  >[] = [
    "recent_days",
    "baseline_days",
    "min_baseline_samples",
    "hrv_drop_sd",
    "rhr_rise_bpm",
    "rhr_artifact_bpm",
    "step_threshold",
    "step_lookback_days",
    "step_days_required",
    "min_step_samples",
    "vent_recent_days",
    "vent_baseline_days",
    "vent_min_recent_rides",
    "vent_min_baseline_rides",
    "vent_drop_pct",
  ];
  for (const field of numericFields) {
    if (obj[field] === undefined) continue;
    if (typeof obj[field] !== "number") {
      throw new Error(`readiness.${field} must be a number`);
    }
    out[field] = obj[field] as number;
  }
  if (obj.vent_epoch_start !== undefined) {
    const v = obj.vent_epoch_start;
    if (v !== null && (typeof v !== "string" || !ISO_DATE.test(v))) {
      throw new Error("readiness.vent_epoch_start must be a YYYY-MM-DD date or null");
    }
    out.vent_epoch_start = v;
  }
  return out;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function validateFueling(raw: unknown): Partial<FuelingConfig> {
  if (raw == null) return {};
  if (typeof raw !== "object") {
    throw new Error("fueling must be an object");
  }
  const obj = raw as Record<string, unknown>;
  const out: Partial<FuelingConfig> = {};

  if (obj.enabled !== undefined) {
    if (typeof obj.enabled !== "boolean") {
      throw new Error("fueling.enabled must be a boolean");
    }
    out.enabled = obj.enabled;
  }

  for (const field of ["start_date", "end_date"] as const) {
    if (obj[field] === undefined) continue;
    if (obj[field] === null) {
      out[field] = null;
      continue;
    }
    if (typeof obj[field] !== "string" || !ISO_DATE.test(obj[field] as string)) {
      throw new Error(`fueling.${field} must be null or a YYYY-MM-DD date`);
    }
    out[field] = obj[field] as string;
  }

  const numericFields = [
    "daily_deficit_kcal",
    "fuel_day_addback_kcal",
    "deficit_day_extra_kcal",
    "min_kcal",
    "protein_g_per_kg",
    "fat_g_per_kg",
    "non_exercise_multiplier",
    "weights_kcal_per_hour",
    "avg_power_factor",
    "low_carb_max_minutes",
    "hard_min_if",
    "long_min_minutes",
    "caffeine_mg_per_kg",
  ] as const;
  for (const field of numericFields) {
    if (obj[field] === undefined) continue;
    if (typeof obj[field] !== "number" || !Number.isFinite(obj[field])) {
      throw new Error(`fueling.${field} must be a number`);
    }
    out[field] = obj[field] as number;
  }

  if (obj.meals !== undefined && obj.meals !== null) {
    if (typeof obj.meals !== "object" || Array.isArray(obj.meals)) {
      throw new Error("fueling.meals must be an object");
    }
    const m = obj.meals as Record<string, unknown>;
    const meals: MealTemplates = { deficit_day: [], fuel_day: [], fuelled_ride: [] };
    for (const key of Object.keys(meals) as (keyof MealTemplates)[]) {
      const v = m[key];
      if (v === undefined || v === null) continue;
      if (!Array.isArray(v) || !v.every((line) => typeof line === "string")) {
        throw new Error(`fueling.meals.${key} must be a list of strings`);
      }
      meals[key] = v as string[];
    }
    out.meals = meals;
  }

  const rangeFields = [
    "hard_carb_g_per_hour",
    "moderate_carb_g_per_hour",
    "long_carb_g_per_hour",
  ] as const;
  for (const field of rangeFields) {
    if (obj[field] === undefined) continue;
    const v = obj[field];
    if (
      !Array.isArray(v) ||
      v.length !== 2 ||
      !v.every((n) => typeof n === "number" && Number.isFinite(n))
    ) {
      throw new Error(`fueling.${field} must be a [low, high] pair of numbers`);
    }
    if ((v[0] as number) > (v[1] as number)) {
      throw new Error(`fueling.${field} low bound must not exceed the high bound`);
    }
    out[field] = [v[0] as number, v[1] as number];
  }

  return out;
}

function validateFtpSync(raw: unknown): Partial<FtpSyncConfig> {
  if (raw == null) return {};
  if (typeof raw !== "object") {
    throw new Error("ftp_sync must be an object");
  }
  const obj = raw as Record<string, unknown>;
  const out: Partial<FtpSyncConfig> = {};
  if (obj.enabled !== undefined) {
    if (typeof obj.enabled !== "boolean") {
      throw new Error("ftp_sync.enabled must be a boolean");
    }
    out.enabled = obj.enabled;
  }
  if (obj.max_change_pct !== undefined) {
    if (typeof obj.max_change_pct !== "number" || obj.max_change_pct <= 0) {
      throw new Error("ftp_sync.max_change_pct must be a positive number");
    }
    out.max_change_pct = obj.max_change_pct;
  }
  return out;
}

function validateHolidays(raw: unknown): Partial<HolidaysConfig> {
  if (raw == null) return {};
  if (typeof raw !== "object") {
    throw new Error("holidays must be an object");
  }
  const obj = raw as Record<string, unknown>;
  const out: Partial<HolidaysConfig> = {};
  if (obj.enabled !== undefined) {
    if (typeof obj.enabled !== "boolean") {
      throw new Error("holidays.enabled must be a boolean");
    }
    out.enabled = obj.enabled;
  }
  if (obj.mode !== undefined) {
    if (obj.mode !== "skip" && obj.mode !== "placeholder") {
      throw new Error('holidays.mode must be "skip" or "placeholder"');
    }
    out.mode = obj.mode;
  }
  if (obj.lookback_days !== undefined) {
    if (typeof obj.lookback_days !== "number" || obj.lookback_days < 0) {
      throw new Error("holidays.lookback_days must be a non-negative number");
    }
    out.lookback_days = obj.lookback_days;
  }
  return out;
}

function validateYoga(raw: unknown): Partial<YogaConfig> {
  if (raw == null) return {};
  if (typeof raw !== "object") {
    throw new Error("yoga must be an object");
  }
  const obj = raw as Record<string, unknown>;
  // A misspelt key (session_per_week) would otherwise fall back to the default
  // with no warning, so unknown keys are an error here.
  const known = new Set(Object.keys(YOGA_DEFAULTS));
  const unknown = Object.keys(obj).filter((k) => !known.has(k));
  if (unknown.length > 0) {
    throw new Error(
      `yoga has unknown key(s): ${unknown.join(", ")} (expected ${[...known].join(", ")})`,
    );
  }
  const out: Partial<YogaConfig> = {};
  if (obj.enabled !== undefined) {
    if (typeof obj.enabled !== "boolean") throw new Error("yoga.enabled must be a boolean");
    out.enabled = obj.enabled;
  }
  if (obj.sessions_per_week !== undefined) {
    const n = obj.sessions_per_week;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 7) {
      throw new Error("yoga.sessions_per_week must be an integer from 0 to 7");
    }
    out.sessions_per_week = n;
  }
  if (obj.name !== undefined) {
    if (typeof obj.name !== "string" || obj.name.trim() === "") {
      throw new Error("yoga.name must be a non-empty string");
    }
    out.name = obj.name.trim();
  }
  if (obj.duration_minutes !== undefined) {
    if (
      typeof obj.duration_minutes !== "number" ||
      !Number.isFinite(obj.duration_minutes) ||
      obj.duration_minutes <= 0
    ) {
      throw new Error("yoga.duration_minutes must be a positive number");
    }
    out.duration_minutes = obj.duration_minutes;
  }
  if (obj.description !== undefined) {
    if (typeof obj.description !== "string") throw new Error("yoga.description must be a string");
    out.description = obj.description;
  }
  return out;
}

function validatePeriodization(raw: unknown): Partial<PeriodizationConfig> {
  if (raw == null) return {};
  if (typeof raw !== "object") {
    throw new Error("periodization must be an object");
  }
  const obj = raw as Record<string, unknown>;
  const out: Partial<PeriodizationConfig> = {};
  for (const field of ["taper_weeks", "taper_zero_weeks"] as const) {
    if (obj[field] === undefined) continue;
    if (typeof obj[field] !== "number") {
      throw new Error(`periodization.${field} must be a number`);
    }
    out[field] = obj[field] as number;
  }
  if (obj.race_date !== undefined) {
    if (obj.race_date !== null && typeof obj.race_date !== "string") {
      throw new Error("periodization.race_date must be a string or null");
    }
    out.race_date = obj.race_date as string | null;
  }
  return out;
}

// Season blocks. Overlap is refused rather than resolved by order: two blocks
// claiming the same week means one of them is a stale edit, and silently
// picking one would hide which.
function validateBlocks(raw: unknown): TrainingBlock[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new Error("blocks must be a list");
  const blocks = raw.map((item, i): TrainingBlock => {
    if (!item || typeof item !== "object") throw new Error(`blocks[${i}] must be an object`);
    const obj = item as Record<string, unknown>;
    const where = typeof obj.name === "string" ? `blocks[${i}] (${obj.name})` : `blocks[${i}]`;
    if (typeof obj.name !== "string" || obj.name.trim() === "") {
      throw new Error(`${where}.name must be a non-empty string`);
    }
    for (const f of ["start_date", "end_date"] as const) {
      if (typeof obj[f] !== "string" || !ISO_DATE.test(obj[f] as string)) {
        throw new Error(`${where}.${f} must be a YYYY-MM-DD date`);
      }
    }
    const block: TrainingBlock = {
      name: obj.name,
      start_date: obj.start_date as string,
      end_date: obj.end_date as string,
    };
    if (block.start_date > block.end_date) {
      throw new Error(`${where}.start_date must not be after end_date`);
    }
    if (obj.hard_zone_focus !== undefined) {
      const v = obj.hard_zone_focus;
      if (v !== null && !HARD_ZONES.includes(v as HardZone)) {
        throw new Error(
          `${where}.hard_zone_focus must be null or one of: ${HARD_ZONES.join(", ")}`,
        );
      }
      block.hard_zone_focus = v as HardZone | null;
    }
    if (obj.secondary_zone !== undefined) {
      const v = obj.secondary_zone;
      if (!HARD_ZONES.includes(v as HardZone)) {
        throw new Error(`${where}.secondary_zone must be one of: ${HARD_ZONES.join(", ")}`);
      }
      // Without a focus the hard day is a deficit pick, which already avoids
      // repeating a zone; the secondary exists to pair with a fixed focus.
      if (!block.hard_zone_focus) {
        throw new Error(`${where}.secondary_zone needs a hard_zone_focus`);
      }
      if (v === block.hard_zone_focus) {
        throw new Error(`${where}.secondary_zone must differ from hard_zone_focus`);
      }
      block.secondary_zone = v as HardZone;
    }
    if (obj.progression !== undefined) {
      if (typeof obj.progression !== "boolean" && obj.progression !== "continue") {
        throw new Error(`${where}.progression must be true, false or "continue"`);
      }
      block.progression = obj.progression;
    }
    if (obj.ctl_floor !== undefined) {
      if (typeof obj.ctl_floor !== "number" || obj.ctl_floor <= 0) {
        throw new Error(`${where}.ctl_floor must be a positive number`);
      }
      block.ctl_floor = obj.ctl_floor;
    }
    if (obj.weight_sessions !== undefined) {
      const v = obj.weight_sessions;
      if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 7) {
        throw new Error(`${where}.weight_sessions must be a whole number from 0 to 7`);
      }
      block.weight_sessions = v;
    }
    if (obj.strength_routine !== undefined) {
      const v = obj.strength_routine;
      if (!STRENGTH_ROUTINES.includes(v as StrengthRoutine)) {
        throw new Error(
          `${where}.strength_routine must be one of: ${STRENGTH_ROUTINES.join(", ")}`,
        );
      }
      block.strength_routine = v as StrengthRoutine;
    }
    if (obj.bike_floor_hours !== undefined) {
      // .inf and .nan parse as numbers and would close the gate for good.
      const v = obj.bike_floor_hours;
      if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
        throw new Error(`${where}.bike_floor_hours must be a positive number`);
      }
      block.bike_floor_hours = v;
    }
    return block;
  });
  const sorted = [...blocks].sort((a, b) => a.start_date.localeCompare(b.start_date));
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].start_date <= sorted[i - 1].end_date) {
      throw new Error(`blocks "${sorted[i - 1].name}" and "${sorted[i].name}" overlap`);
    }
  }
  // "continue" with nothing to continue from would quietly restart the ladders,
  // which is the reset it exists to prevent.
  sorted.forEach((b, i) => {
    if (b.progression !== "continue") return;
    const prev = sorted[i - 1];
    if (!prev?.progression || addLocalDays(prev.end_date, 1) !== b.start_date) {
      throw new Error(
        `block "${b.name}" has progression: continue, which needs a progressing block ending the day before it starts`,
      );
    }
  });
  return sorted;
}

function validateWorkout(raw: unknown, field: string): WorkoutDefinition {
  if (!raw || typeof raw !== "object") {
    throw new Error(`Config missing required field: ${field}`);
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.name !== "string") {
    throw new Error(`${field}.name must be a string`);
  }
  if (typeof obj.duration_minutes !== "number") {
    throw new Error(`${field}.duration_minutes must be a number`);
  }
  if (typeof obj.description !== "string") {
    throw new Error(`${field}.description must be a string`);
  }
  return {
    name: obj.name,
    duration_minutes: obj.duration_minutes,
    description: obj.description,
  };
}

function validateOptionalWorkout(raw: unknown, field: string): WorkoutDefinition | undefined {
  if (raw == null) return undefined;
  return validateWorkout(raw, field);
}

export async function loadConfig(filePath: string): Promise<Config> {
  const raw = await fs.readFile(filePath, "utf8");
  const doc = parse(raw);

  if (!doc || typeof doc !== "object") {
    throw new Error("Config file is empty or invalid YAML");
  }

  const weight_training = validateWorkout(doc.weight_training, "weight_training");
  const sweet_spot = validateWorkout(doc.sweet_spot, "sweet_spot");
  const weight_training_taper = validateOptionalWorkout(
    doc.weight_training_taper,
    "weight_training_taper",
  );
  const weight_training_cut = validateOptionalWorkout(
    doc.weight_training_cut,
    "weight_training_cut",
  );

  const weight_training_maintenance = validateOptionalWorkout(
    doc.weight_training_maintenance,
    "weight_training_maintenance",
  );

  const scheduling: SchedulingConfig = {
    ...SCHEDULING_DEFAULTS,
    ...validateScheduling(doc.scheduling),
  };

  const parsedLoadTargets = validateLoadTargets(doc.load_targets);
  const load_targets: LoadTargetsConfig = {
    ...LOAD_TARGETS_DEFAULTS,
    ...parsedLoadTargets,
  };
  load_targets.long_max_minutes = parsedLoadTargets.long_max_minutes ?? load_targets.long_minutes;

  const periodization: PeriodizationConfig = {
    ...PERIODIZATION_DEFAULTS,
    ...validatePeriodization(doc.periodization),
  };

  const readiness: ReadinessConfig = {
    ...READINESS_DEFAULTS,
    ...validateReadiness(doc.readiness),
  };

  const ftp_sync: FtpSyncConfig = {
    ...FTP_SYNC_DEFAULTS,
    ...validateFtpSync(doc.ftp_sync),
  };

  const holidays: HolidaysConfig = {
    ...HOLIDAYS_DEFAULTS,
    ...validateHolidays(doc.holidays),
  };

  const fueling: FuelingConfig = {
    ...FUELING_DEFAULTS,
    ...validateFueling(doc.fueling),
  };
  // An inverted window would silently disable the block rather than fail, and a
  // cut that quietly stops prescribing is worse than one that refuses to start.
  if (fueling.start_date && fueling.end_date && fueling.start_date > fueling.end_date) {
    throw new Error(
      `fueling.start_date (${fueling.start_date}) must not be after fueling.end_date (${fueling.end_date})`,
    );
  }
  // The artifact ceiling must sit above the alarm threshold, or the filter would
  // drop genuine elevations before they can trip suppression — a self-defeating
  // config that fails silently otherwise.
  if (readiness.rhr_artifact_bpm <= readiness.rhr_rise_bpm) {
    throw new Error(
      `readiness.rhr_artifact_bpm (${readiness.rhr_artifact_bpm}) must be greater than ` +
        `rhr_rise_bpm (${readiness.rhr_rise_bpm}) — the artifact filter would suppress genuine alarms`,
    );
  }
  // A window that cannot hold the days it demands would make the step signal
  // permanently unreachable — silently disabling it rather than erroring.
  if (readiness.step_days_required > readiness.step_lookback_days) {
    throw new Error(
      `readiness.step_days_required (${readiness.step_days_required}) must not exceed ` +
        `step_lookback_days (${readiness.step_lookback_days}) — the step signal could never fire`,
    );
  }
  // Likewise, demanding more populated days than the window holds means the
  // coverage guard never passes and the signal abstains forever.
  if (readiness.min_step_samples > readiness.step_lookback_days) {
    throw new Error(
      `readiness.min_step_samples (${readiness.min_step_samples}) must not exceed ` +
        `step_lookback_days (${readiness.step_lookback_days}) — the step signal could never have enough data`,
    );
  }

  if (load_targets.long_max_minutes < load_targets.long_minutes) {
    throw new Error(
      `load_targets.long_max_minutes (${load_targets.long_max_minutes}) must not be below ` +
        `long_minutes (${load_targets.long_minutes})`,
    );
  }
  if (load_targets.easy_max_minutes < load_targets.easy_minutes) {
    throw new Error(
      `load_targets.easy_max_minutes (${load_targets.easy_max_minutes}) must not be below ` +
        `easy_minutes (${load_targets.easy_minutes})`,
    );
  }

  const yoga: YogaConfig = {
    ...YOGA_DEFAULTS,
    ...validateYoga(doc.yoga),
  };

  const blocks = validateBlocks(doc.blocks);

  return {
    weight_training,
    weight_training_taper,
    weight_training_cut,
    weight_training_maintenance,
    sweet_spot,
    scheduling,
    load_targets,
    periodization,
    readiness,
    ftp_sync,
    holidays,
    fueling,
    yoga,
    blocks,
  };
}
