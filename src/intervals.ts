import type { CustomItemDef, RemoteCustomItem } from "./customItems.js";
import type { Activity, IntervalsEvent, TrainingLoad, WellnessEntry } from "./types.js";

// The slice of the athlete profile the fuelling model needs. Height and date of
// birth feed the resting-metabolic-rate estimate; both can be unset on an
// account, so both are nullable and the caller decides whether to proceed.
export interface AthleteProfile {
  heightCm: number | null;
  dateOfBirth: string | null; // YYYY-MM-DD
  sex: string | null;
}

const BASE_URL = "https://intervals.icu/api/v1";
// "0" is Intervals.icu's convention for the authenticated user — resolves to
// whoever owns the API key.
const ATHLETE_ID = "0";

type FetchFn = typeof globalThis.fetch;

export interface ClientOptions {
  timeoutMs?: number;
  retryDelayMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_RETRY_DELAY_MS = 2_000;
// Ceiling on a server-sent Retry-After, so a bad header can't stall the
// Monday run for minutes.
const MAX_RETRY_DELAY_MS = 30_000;

// One retry for transient failures. A POST creates something, and a 5xx or a
// timeout doesn't say whether it landed — retrying could duplicate a workout —
// so POSTs only retry a 429, which the server rejected before acting on.
// GET/PUT/DELETE are idempotent and retry any transient failure.
function isRetryableStatus(status: number, method: string): boolean {
  if (status === 429) return true;
  return method !== "POST" && status >= 500;
}

function retryAfterMs(res: Response, fallback: number): number {
  const secs = Number(res.headers?.get?.("retry-after"));
  return Number.isFinite(secs) && secs > 0 ? Math.min(secs * 1000, MAX_RETRY_DELAY_MS) : fallback;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function parseWellnessEntry(raw: unknown): TrainingLoad {
  if (!raw || typeof raw !== "object") {
    return { ctl: 0, atl: 0, tsb: 0 };
  }
  const e = raw as Record<string, unknown>;
  const ctl = typeof e.ctl === "number" ? e.ctl : 0;
  const atl = typeof e.atl === "number" ? e.atl : 0;
  return {
    ctl,
    atl,
    tsb: typeof e.tsb === "number" ? e.tsb : ctl - atl,
  };
}

function parseEvent(raw: unknown): IntervalsEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const e = raw as Record<string, unknown>;
  if (typeof e.start_date_local !== "string" || e.start_date_local === "") return null;
  return {
    ...(typeof e.id === "number" ? { id: e.id } : {}),
    start_date_local: e.start_date_local,
    ...(typeof e.end_date_local === "string" ? { end_date_local: e.end_date_local } : {}),
    name: typeof e.name === "string" ? e.name : "",
    ...(typeof e.category === "string" ? { category: e.category } : {}),
    ...(typeof e.description === "string" ? { description: e.description } : {}),
    ...(typeof e.type === "string" ? { type: e.type } : {}),
    ...(typeof e.icu_training_load === "number" ? { icu_training_load: e.icu_training_load } : {}),
    ...(typeof e.moving_time === "number" ? { moving_time: e.moving_time } : {}),
    ...(typeof e.icu_intensity === "number" ? { icu_intensity: e.icu_intensity } : {}),
  };
}

// Activities report icu_intensity as a percentage (e.g. 89.3) while planned
// events use a fraction. No real IF fraction exceeds ~2, so values above 3 can
// only be percentages.
function normalizeIntensity(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  return raw > 3 ? raw / 100 : raw;
}

// icu_zone_times arrives either as a plain seconds array ([z1, z2, ...]) or as
// an array of {id, secs} objects ({id: "Z1"} .. {id: "Z7"}, plus an {id: "SS"}
// sweet-spot bucket that overlaps Z3/Z4 and must not be folded into the Z1..Z7
// array). Normalize both to a 7-element Z1..Z7 seconds array, with SS separate.
function normalizeZoneTimes(raw: unknown): {
  zoneTimes: number[] | null;
  ssTime: number | null;
} {
  if (!Array.isArray(raw) || raw.length === 0) return { zoneTimes: null, ssTime: null };

  if (raw.every((t) => typeof t === "number")) {
    const zoneTimes = Array.from({ length: 7 }, (_, i) => (raw[i] as number) ?? 0);
    return { zoneTimes, ssTime: null };
  }

  const zoneTimes = new Array<number>(7).fill(0);
  let ssTime: number | null = null;
  let sawZone = false;
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const id = typeof e.id === "string" ? e.id : "";
    const secs = typeof e.secs === "number" && Number.isFinite(e.secs) ? e.secs : 0;
    if (id === "SS") {
      ssTime = secs;
      continue;
    }
    const m = /^Z([1-7])$/.exec(id);
    if (m) {
      zoneTimes[Number(m[1]) - 1] = secs;
      sawZone = true;
    }
  }
  return { zoneTimes: sawZone ? zoneTimes : null, ssTime };
}

// The Ride entry of /athlete/{id}/sport-settings, reduced to the fields the
// planner uses. `id` is needed to write the entry back (eFTP sync).
export interface RideSportSettings {
  id: number;
  ftp: number | null;
  lthr: number | null;
}

export class IntervalsClient {
  private headers: Record<string, string>;
  private fetch: FetchFn;
  private timeoutMs: number;
  private retryDelayMs: number;

  constructor(apiKey: string, fetchFn: FetchFn = globalThis.fetch, opts: ClientOptions = {}) {
    const encoded = Buffer.from(`API_KEY:${apiKey}`).toString("base64");
    this.headers = {
      Authorization: `Basic ${encoded}`,
      "Content-Type": "application/json",
    };
    this.fetch = fetchFn;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.retryDelayMs = opts.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  }

  // Every call goes through here: a per-attempt timeout, one retry for
  // transient failures (see isRetryableStatus), and a uniform error on a
  // non-2xx response. `path` is relative to BASE_URL.
  private async request(
    path: string,
    init: { method?: "POST" | "PUT" | "DELETE"; body?: unknown } = {},
  ): Promise<Response> {
    const method = init.method ?? "GET";
    const send = async (): Promise<Response> => {
      try {
        return await this.fetch(`${BASE_URL}${path}`, {
          ...(init.method ? { method: init.method } : {}),
          headers: this.headers,
          ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        if (err instanceof Error && err.name === "TimeoutError") {
          throw new Error(
            `Intervals.icu request timed out after ${this.timeoutMs / 1000}s (${method} ${path})`,
            { cause: err },
          );
        }
        throw err;
      }
    };

    let res: Response;
    try {
      res = await send();
    } catch (err) {
      // Timeout or network failure: the request may have reached the server.
      if (method === "POST") throw err;
      await sleep(this.retryDelayMs);
      res = await send();
    }
    if (isRetryableStatus(res.status, method)) {
      await sleep(retryAfterMs(res, this.retryDelayMs));
      res = await send();
    }
    if (!res.ok) {
      throw new Error(`Intervals.icu API error (${res.status}): ${await res.text()}`);
    }
    return res;
  }

  async getEvents(oldest: string, newest: string): Promise<IntervalsEvent[]> {
    const res = await this.request(
      `/athlete/${ATHLETE_ID}/events?oldest=${oldest}&newest=${newest}`,
    );
    const data = await res.json();
    if (!Array.isArray(data)) return [];
    return data.map(parseEvent).filter((e): e is IntervalsEvent => e !== null);
  }

  async getTrainingLoadRange(oldest: string, newest: string): Promise<WellnessEntry[]> {
    const res = await this.request(
      `/athlete/${ATHLETE_ID}/wellness?oldest=${oldest}&newest=${newest}`,
    );
    const data = await res.json();
    if (!Array.isArray(data)) return [];
    return data.map((entry) => {
      const load = parseWellnessEntry(entry);
      const e = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
      const date = typeof e.id === "string" ? e.id : "";
      return {
        date,
        ...load,
        ...(typeof e.hrvSDNN === "number" ? { hrvSDNN: e.hrvSDNN } : {}),
        ...(typeof e.restingHR === "number" ? { restingHR: e.restingHR } : {}),
        ...(typeof e.steps === "number" ? { steps: e.steps } : {}),
        ...(typeof e.weight === "number" ? { weight: e.weight } : {}),
      };
    });
  }

  async getAthlete(): Promise<AthleteProfile> {
    const res = await this.request(`/athlete/${ATHLETE_ID}`);
    const data = (await res.json()) as Record<string, unknown>;
    // Height comes back in metres; every other consumer here works in cm.
    const heightM = typeof data.height === "number" ? data.height : null;
    return {
      heightCm: heightM !== null && heightM > 0 ? heightM * 100 : null,
      dateOfBirth: typeof data.icu_date_of_birth === "string" ? data.icu_date_of_birth : null,
      sex: typeof data.sex === "string" ? data.sex : null,
    };
  }

  async getTrainingLoad(date: string): Promise<TrainingLoad> {
    const range = await this.getTrainingLoadRange(date, date);
    if (range.length === 0) return { ctl: 0, atl: 0, tsb: 0 };
    const { ctl, atl, tsb } = range[0];
    return { ctl, atl, tsb };
  }

  // Cycling sport settings from Intervals.icu. The endpoint returns one
  // settings object per sport group; we read the one whose `types` includes
  // "Ride". Its FTP is what actually paces the structured `% FTP` workouts
  // (Intervals.icu resolves them against this value) and its LTHR anchors the
  // HR zones, so this is the authoritative source for what the athlete will
  // ride. Returns null when there is no Ride settings entry at all.
  async getRideSportSettings(): Promise<RideSportSettings | null> {
    const res = await this.request(`/athlete/${ATHLETE_ID}/sport-settings`);
    const data = await res.json();
    if (!Array.isArray(data)) return null;
    const ride = data.find((s) => {
      if (!s || typeof s !== "object") return false;
      const types = (s as Record<string, unknown>).types;
      return Array.isArray(types) && types.includes("Ride");
    }) as Record<string, unknown> | undefined;
    if (!ride || typeof ride.id !== "number") return null;
    // `> 0`: some accounts report an unset FTP/LTHR as 0, which should read as
    // "not set", not a literal 0 (mirrors the v > 0 guard in readiness.ts).
    const positive = (v: unknown): number | null => (typeof v === "number" && v > 0 ? v : null);
    return { id: ride.id, ftp: positive(ride.ftp), lthr: positive(ride.lthr) };
  }

  async getFtp(): Promise<number | null> {
    return (await this.getRideSportSettings())?.ftp ?? null;
  }

  // Partial update of a sport-settings entry (e.g. `{ ftp: 232 }` from the
  // eFTP sync) — the API merges the given fields, like updateActivity.
  async updateSportSettings(id: number, fields: Record<string, unknown>): Promise<void> {
    await this.request(`/athlete/${ATHLETE_ID}/sport-settings/${id}`, {
      method: "PUT",
      body: fields,
    });
  }

  async getActivities(oldest: string, newest: string): Promise<Activity[]> {
    const res = await this.request(
      `/athlete/${ATHLETE_ID}/activities?oldest=${oldest}&newest=${newest}`,
    );
    const data = await res.json();
    if (!Array.isArray(data)) return [];
    return data.map((raw) => {
      const a = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      const { zoneTimes, ssTime } = normalizeZoneTimes(a.icu_zone_times);
      return {
        id: typeof a.id === "string" ? a.id : String(a.id ?? ""),
        start_date_local: typeof a.start_date_local === "string" ? a.start_date_local : "",
        start_date: typeof a.start_date === "string" ? a.start_date : "",
        type: typeof a.type === "string" ? a.type : "",
        ...(typeof a.name === "string" ? { name: a.name } : {}),
        icu_training_load: typeof a.icu_training_load === "number" ? a.icu_training_load : 0,
        icu_intensity: normalizeIntensity(a.icu_intensity),
        icu_zone_times: zoneTimes,
        icu_ss_time: ssTime,
        icu_rolling_ftp:
          typeof a.icu_rolling_ftp === "number" && a.icu_rolling_ftp > 0 ? a.icu_rolling_ftp : null,
        // Custom activity fields come back as top-level keys named by their code.
        vent_eff: typeof a.VentEff === "number" && a.VentEff > 0 ? a.VentEff : null,
        ...(typeof a.moving_time === "number" ? { moving_time: a.moving_time } : {}),
      };
    });
  }

  async createEvent(event: IntervalsEvent): Promise<IntervalsEvent> {
    const res = await this.request(`/athlete/${ATHLETE_ID}/events`, {
      method: "POST",
      body: event,
    });
    return res.json();
  }

  async updateEvent(id: number, event: IntervalsEvent): Promise<IntervalsEvent> {
    const res = await this.request(`/athlete/${ATHLETE_ID}/events/${id}`, {
      method: "PUT",
      body: event,
    });
    return res.json();
  }

  // Activities (completed workouts) are separate from events (planned). Strong
  // strength sessions arrive here via the Intervals.icu Companion Apple Health
  // sync as WeightTraining activities with an empty description.
  //
  // Reads use /activity/{id}, like updateActivity: the athlete-scoped detail
  // endpoint returns description: null even when one is set (observed
  // 2026-07-08), which would blind the importers' non-ours overwrite guard.
  async getActivityDescription(id: string): Promise<string> {
    const res = await this.request(`/activity/${id}`);
    const data = await res.json();
    const desc = (data as Record<string, unknown> | null)?.description;
    return typeof desc === "string" ? desc : "";
  }

  async updateActivity(id: string, fields: Record<string, unknown>): Promise<void> {
    // Single-activity writes use the non-athlete-scoped /activity/{id} path;
    // the /athlete/{id}/activities/... path only supports GET (PUT → 405).
    await this.request(`/activity/${id}`, { method: "PUT", body: fields });
  }

  // Create a manual activity (no recording file). Used by the Hevy importer
  // when a strength session was logged in Hevy but never recorded on the
  // watch, so no Companion-synced WeightTraining activity exists to decorate.
  async createManualActivity(activity: Record<string, unknown>): Promise<{ id: string }> {
    const res = await this.request(`/athlete/${ATHLETE_ID}/activities/manual`, {
      method: "POST",
      body: activity,
    });
    const data = (await res.json()) as Record<string, unknown>;
    return { id: typeof data.id === "string" ? data.id : String(data.id ?? "") };
  }

  // Custom items are the account's fitness charts, computed activity fields,
  // activity charts etc. (Settings → Custom). Used by scripts/sync-custom-items.ts
  // to keep the items defined in src/customItems.ts in sync with the account.
  async getCustomItems(): Promise<RemoteCustomItem[]> {
    const res = await this.request(`/athlete/${ATHLETE_ID}/custom-item`);
    const data = await res.json();
    if (!Array.isArray(data)) return [];
    return data
      .filter((raw): raw is Record<string, unknown> => !!raw && typeof raw === "object")
      .filter((raw) => typeof raw.id === "number" && typeof raw.name === "string")
      .map((raw) => ({
        id: raw.id as number,
        type: typeof raw.type === "string" ? raw.type : "",
        name: raw.name as string,
        ...(typeof raw.description === "string" ? { description: raw.description } : {}),
        content: raw.content,
      }));
  }

  // Both writes force visibility to PRIVATE on purpose: these are personal
  // training items, and the sync should reassert that even if visibility was
  // flipped in the UI (planSync doesn't diff visibility, so the reassertion
  // only lands when content/description drift triggers an update anyway).
  async createCustomItem(item: CustomItemDef): Promise<void> {
    await this.request(`/athlete/${ATHLETE_ID}/custom-item`, {
      method: "POST",
      body: { ...item, visibility: "PRIVATE" },
    });
  }

  async updateCustomItem(id: number, item: CustomItemDef): Promise<void> {
    await this.request(`/athlete/${ATHLETE_ID}/custom-item/${id}`, {
      method: "PUT",
      body: { ...item, visibility: "PRIVATE" },
    });
  }

  async deleteEvent(id: number): Promise<void> {
    await this.request(`/athlete/${ATHLETE_ID}/events/${id}`, { method: "DELETE" });
  }
}
