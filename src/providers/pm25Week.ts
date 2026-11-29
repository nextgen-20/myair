/**
 * MyAir's own locally-observed PM2.5 history, per device, used only to surface an honest
 * "highest/lowest this week" highlight. This is NOT fetched from Qubo's cloud — there is no
 * confirmed, verified history/insights endpoint in this codebase's Qubo client (the community
 * qubopy reference library exposes one, `/airpurifier/pm25/dayInsight`, but its real response
 * shape is unverified against an actual device/account, so MyAir does not call it; see
 * docs/QUBO_PROTOCOL.md). Instead this simply timestamps real PM2.5 readings as MyAir receives
 * them from the provider, and reports a high/low only from samples it actually observed — with
 * an honest "not enough data yet" result when there aren't enough of them, rather than a guess.
 */
const WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const MIN_GAP_MS = 5 * 60 * 1000; // at most one stored sample per 5 minutes per device
const MAX_SAMPLES = 2200; // ~7 days at one sample/5min, generous headroom

type Sample = { t: number; v: number };

function storageKey(deviceId: string): string {
  return `myair_pm25_week_v1_${deviceId}`;
}

function load(deviceId: string): Sample[] {
  try {
    const raw = localStorage.getItem(storageKey(deviceId));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as Sample[]) : [];
  } catch { return []; }
}

function save(deviceId: string, samples: Sample[]) {
  try { localStorage.setItem(storageKey(deviceId), JSON.stringify(samples.slice(-MAX_SAMPLES))); } catch { /* storage unavailable; highlights just won't persist */ }
}

/** Call whenever the provider reports a fresh real PM2.5 reading for this device. */
export function recordPm25Sample(deviceId: string, pm25: number | null, now = Date.now()): void {
  if (pm25 == null || !Number.isFinite(pm25)) return;
  const samples = load(deviceId).filter((s) => now - s.t <= WINDOW_MS);
  const last = samples[samples.length - 1];
  if (last && now - last.t < MIN_GAP_MS) return;
  samples.push({ t: now, v: Math.round(pm25) });
  save(deviceId, samples);
}

export type WeeklyPoint = { value: number; at: number } | null;
export interface WeeklyHighlights { high: WeeklyPoint; low: WeeklyPoint; count: number; sinceMs: number | null }

export function weeklyHighlights(deviceId: string, now = Date.now()): WeeklyHighlights {
  const samples = load(deviceId).filter((s) => now - s.t <= WINDOW_MS);
  if (samples.length === 0) return { high: null, low: null, count: 0, sinceMs: null };
  let high = samples[0];
  let low = samples[0];
  for (const s of samples) {
    if (s.v > high.v) high = s;
    if (s.v < low.v) low = s;
  }
  return { high: { value: high.v, at: high.t }, low: { value: low.v, at: low.t }, count: samples.length, sinceMs: samples[0].t };
}
