/**
 * Shared PM2.5 -> US EPA AQI conversion, used anywhere MyAir shows an "AQI" number.
 * This is the standard published EPA breakpoint table (40 CFR Part 58, Appendix G) applied to a
 * real PM2.5 µg/m³ reading the provider already reported — it is a deterministic public formula,
 * not an invented value, and it is never shown as if Qubo itself reported an "AQI" field.
 * Previously duplicated inside AirQuality.tsx; moved here so the Dashboard ring and the Air
 * Quality page can never silently disagree on the conversion.
 */
const BREAKPOINTS: Array<[number, number, number, number]> = [
  [0, 12, 0, 50],
  [12.1, 35.4, 51, 100],
  [35.5, 55.4, 101, 150],
  [55.5, 150.4, 151, 200],
  [150.5, 250.4, 201, 300],
  [250.5, 350.4, 301, 400],
  [350.5, 500.4, 401, 500],
];

export function pm25ToAqi(pm25: number | null): number | null {
  if (pm25 == null || !Number.isFinite(pm25)) return null;
  const v = Math.max(0, pm25);
  for (const [lo, hi, iLo, iHi] of BREAKPOINTS) {
    if (v >= lo && v <= hi) return Math.round(((iHi - iLo) / (hi - lo)) * (v - lo) + iLo);
  }
  return v > 500.4 ? 500 : null;
}

export type AqiCategory = { label: string; cls: 'good' | 'moderate' | 'usg' | 'unhealthy' | 'very' | 'hazard' | 'unknown' };

export function aqiCategory(aqi: number | null): AqiCategory {
  if (aqi == null) return { label: 'No data', cls: 'unknown' };
  if (aqi <= 50) return { label: 'Good', cls: 'good' };
  if (aqi <= 100) return { label: 'Moderate', cls: 'moderate' };
  if (aqi <= 150) return { label: 'Unhealthy for sensitive groups', cls: 'usg' };
  if (aqi <= 200) return { label: 'Unhealthy', cls: 'unhealthy' };
  if (aqi <= 300) return { label: 'Very unhealthy', cls: 'very' };
  return { label: 'Hazardous', cls: 'hazard' };
}

/** Collapses the 6-tier EPA category onto the 3-tier green/amber/red treatment the hero ring
 * uses. "unknown" (no reading) is kept separate so the UI never implies a reading that isn't there. */
export function simpleBand(aqi: number | null): 'good' | 'moderate' | 'poor' | 'unknown' {
  if (aqi == null) return 'unknown';
  if (aqi <= 50) return 'good';
  if (aqi <= 100) return 'moderate';
  return 'poor';
}
