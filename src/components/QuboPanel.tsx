import { useEffect, useMemo, useRef, useState } from 'react';
import { Power, CalendarClock, TimerReset, Lock, Unlock, Wind, SlidersHorizontal, Moon, Sparkles, ArrowLeftRight, TrendingUp, TrendingDown } from 'lucide-react';
import type { CommandResult, PurifierDevice, PurifierProvider } from '../providers/types';
import { pm25ToAqi } from '../providers/aqi';
import { recordPm25Sample, weeklyHighlights } from '../providers/pm25Week';

/**
 * Qubo control panel styled after the supplied reference image.
 * All readings, available modes and supported controls still come from the
 * real provider/device state; this component only changes presentation.
 *
 * The ring can show either the raw PM2.5 reading (µg/m³, as Qubo reports it) or the standard
 * US EPA AQI computed from that same reading (a public, deterministic formula — see
 * ../providers/aqi.ts) — never a separate "AQI" field invented or fetched from anywhere.
 * The green/amber/red band is always derived from the computed AQI, since that's what those
 * colors are actually standardized against, regardless of which unit is currently shown.
 */

type Band = { key: 'good' | 'moderate' | 'poor' | 'unknown'; label: string; color: string; glow: string };

function bandFor(aqi: number | null): Band {
  if (aqi == null) return { key: 'unknown', label: 'No reading', color: '#5c7890', glow: 'rgba(92,120,144,.25)' };
  if (aqi <= 50) return { key: 'good', label: 'Good', color: '#4fe39a', glow: 'rgba(79,227,154,.35)' };
  if (aqi <= 100) return { key: 'moderate', label: 'Moderate', color: '#f0c250', glow: 'rgba(240,194,80,.35)' };
  return { key: 'poor', label: 'Poor', color: '#f26a55', glow: 'rgba(242,106,85,.35)' };
}

function fmtWhen(at: number): string {
  const d = new Date(at);
  const sameDay = new Date().toDateString() === d.toDateString();
  return (sameDay ? 'Today' : d.toLocaleDateString([], { weekday: 'short' })) + ' · ' + d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function useAnimatedNumber(target: number | null, duration = 750): number | null {
  const [shown, setShown] = useState<number | null>(target);
  const fromRef = useRef<number | null>(target);
  const rafRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (target == null) { setShown(null); fromRef.current = null; return; }
    const from = fromRef.current ?? target;
    if (from === target) { setShown(target); return; }
    const start = performance.now();
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      setShown(Math.round(from + (target - from) * eased));
      if (t < 1) rafRef.current = requestAnimationFrame(step);
      else { fromRef.current = target; setShown(target); }
    };
    rafRef.current = requestAnimationFrame(step);
    return () => { if (rafRef.current) cancelAnimationFrame(rafRef.current); };
  }, [target, duration]);
  return shown;
}

type Feedback = { kind: 'ok' | 'warn' | 'err'; text: string } | null;
function toFeedback(r: CommandResult, what: string): Feedback {
  if (r.error) return { kind: 'err', text: `Command failed: ${r.error}` };
  if (r.confirmed) return { kind: 'ok', text: `Confirmed: ${what}.` };
  if (r.accepted) return { kind: 'warn', text: 'Accepted, waiting for Qubo to confirm the new state.' };
  return { kind: 'err', text: 'Command was not accepted.' };
}

const RADIUS = 92;
const CIRC = 2 * Math.PI * RADIUS;
const PM25_SCALE_MAX = 300;

function ModeIcon({ id }: { id: string }) {
  const value = id.toLowerCase();
  if (value.includes('auto')) return <span className="qModeLetter">A</span>;
  if (value.includes('sleep')) return <Moon size={24} />;
  if (value.includes('q-sense') || value.includes('qsense') || value.includes('ai')) return <Sparkles size={23} />;
  if (value.includes('manual')) return <SlidersHorizontal size={23} />;
  return <Wind size={22} />;
}

export function QuboPanel({ device: d, provider, onBack }: { device: PurifierDevice; provider: PurifierProvider; onBack?: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [fb, setFb] = useState<Feedback>(null);
  const [pressed, setPressed] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const [unit, setUnit] = useState<'pm25' | 'aqi'>('pm25');
  const offline = d.connectivity === 'offline';
  const pm25 = d.state.pm25;
  const aqi = pm25ToAqi(pm25);
  const shownPm25 = useAnimatedNumber(pm25);
  const shownAqi = useAnimatedNumber(aqi);
  const band = bandFor(aqi);
  const pct = aqi == null ? 0 : Math.max(0, Math.min(100, (aqi / PM25_SCALE_MAX) * 100));
  const offset = CIRC - (pct / 100) * CIRC;
  const modes = d.state.fanModesAvailable;

  // Real, locally-observed weekly high/low — see providers/pm25Week.ts for why this isn't
  // fetched from Qubo's cloud. Recorded every time the device reports a fresh real reading.
  useEffect(() => { recordPm25Sample(d.id, pm25); }, [d.id, pm25]);
  const highlights = useMemo(() => weeklyHighlights(d.id), [d.id, pm25]);
  const showAsAqi = (v: number) => (unit === 'aqi' ? pm25ToAqi(v) ?? v : v);
  const modeIdx = Math.max(0, modes.findIndex((m) => m.id === d.state.fanMode));
  const levels = d.state.fanSpeedLevelsAvailable.length ? d.state.fanSpeedLevelsAvailable : [1, 2, 3];
  const levelIdx = Math.max(0, levels.findIndex((l) => l === d.state.fanSpeedLevel));
  // Only the manual mode actually uses a fixed fan-speed level — showing this row all
  // the time (even under Auto/Sleep/QSensAI, where the device picks its own speed)
  // was the "complicated"-looking extra control row. Keep it, but only when relevant.
  const currentModeId = modes[modeIdx]?.id?.toLowerCase() ?? '';
  const showSpeedRow = d.controls.fanSpeedLevel && (currentModeId.includes('manual') || !modes.length);
  const powerOn = d.state.power === true;

  const run = async (key: string, fn: () => Promise<CommandResult>, what: string) => {
    setBusy(key); setFb(null);
    try { setFb(toFeedback(await fn(), what)); }
    catch (e) { setFb({ kind: 'err', text: `Command failed: ${String(e)}` }); }
    finally { setBusy(null); }
  };

  const showToast = (text: string) => {
    setToast(text);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 2600);
  };
  useEffect(() => () => { if (toastTimer.current) clearTimeout(toastTimer.current); }, []);

  return (
    <div className={'qpanel band-' + band.key + (offline ? ' offline' : '')}>
      <div className="qpanelGlow" aria-hidden />

      <div className="qpanelTop">
        <div className="qTitleRow">
          <button className="qBack" aria-label="Back" onClick={() => onBack?.()}><span>‹</span></button>
          <div>
            <span className="qEyebrow">QUBO · {d.model ?? 'AIR PURIFIER'}</span>
            <h2 className="qName">My Air Purifier</h2>
            <div className="qDeviceName">{d.name}</div>
          </div>
        </div>
        <span className={'qConn ' + (offline ? 'off' : 'on')}><i />{offline ? 'Offline' : d.connectivity === 'partially_online' ? 'Partially online' : 'Online'}</span>
      </div>

      <div className="qRingWrap">
        <div className={'qRingAura band-' + band.key + (offline ? ' offline' : '')} style={{ background: band.glow }} aria-hidden />
        <svg viewBox="0 0 220 220" className="qRing">
          <circle cx="110" cy="110" r={RADIUS} className="qRingTrack" />
          <circle
            cx="110" cy="110" r={RADIUS} className="qRingValue"
            style={{ stroke: band.color, strokeDasharray: CIRC, strokeDashoffset: aqi == null ? CIRC : offset, filter: `drop-shadow(0 0 10px ${band.glow})` }}
          />
        </svg>
        <div className="qRingCenter">
          <div className="qUnitRow">
            <span className="qPmLabel">{unit === 'pm25' ? 'PM 2.5' : 'AQI'}</span>
            {pm25 != null && (
              <button type="button" className="qUnitToggle" onClick={() => setUnit((u) => (u === 'pm25' ? 'aqi' : 'pm25'))} title="Switch between raw PM2.5 and computed AQI">
                <ArrowLeftRight size={11} />
              </button>
            )}
          </div>
          <strong>{(unit === 'pm25' ? shownPm25 : shownAqi) ?? '—'}</strong>
          {pm25 != null && (
            <span className="qUnitSub">{unit === 'pm25' ? (aqi != null ? `AQI ${aqi}` : '') : `${pm25} µg/m³`}</span>
          )}
          <span className={'qBandPill band-' + band.key}>{band.label}</span>
        </div>
      </div>

      <div className="qWeekRow">
        {highlights.count >= 2 && highlights.high && highlights.low ? (
          <>
            <div className="qWeekStat">
              <span className="qWeekIcon high"><TrendingUp size={14} /></span>
              <div><span className="qWeekLabel">Highest this week</span><strong>{unit === 'aqi' ? `AQI ${showAsAqi(highlights.high.value)}` : `${highlights.high.value} µg/m³`}</strong><small>{fmtWhen(highlights.high.at)}</small></div>
            </div>
            <div className="qWeekStat">
              <span className="qWeekIcon low"><TrendingDown size={14} /></span>
              <div><span className="qWeekLabel">Lowest this week</span><strong>{unit === 'aqi' ? `AQI ${showAsAqi(highlights.low.value)}` : `${highlights.low.value} µg/m³`}</strong><small>{fmtWhen(highlights.low.at)}</small></div>
            </div>
          </>
        ) : (
          <div className="qWeekEmpty">Highest/lowest PM2.5 this week will appear here once MyAir has observed a few readings — check back later.</div>
        )}
      </div>

      <div className="qModeRow">
        <button
          className={'qModeBtn qPowerMode' + (powerOn ? ' active' : '') + (pressed === 'power' ? ' pressed' : '')}
          disabled={!d.controls.power || offline || busy === 'power'}
          onPointerDown={() => setPressed('power')}
          onPointerUp={() => setPressed(null)}
          onPointerLeave={() => setPressed(null)}
          onClick={() => run('power', () => provider.setPower(d.id, !powerOn), powerOn ? 'turned off' : 'turned on')}
        >
          <span className="qModeIcon"><Power size={23} /></span>
          <span>{powerOn ? 'On' : 'Switch Off'}</span>
        </button>

        {modes.map((m, i) => (
          <button key={m.id}
            className={'qModeBtn' + (i === modeIdx ? ' active' : '')}
            disabled={offline || busy === 'mode'}
            onClick={() => run('mode', () => provider.setFanMode(d.id, m.id), `mode set to ${m.label}`)}
          >
            <span className="qModeIcon"><ModeIcon id={m.id} /></span>
            <span>{m.label}{m.id.toLowerCase() === 'sleep' ? <small className="qModeSub">Quiet</small> : null}</span>
          </button>
        ))}
      </div>

      {showSpeedRow && (
        <div className="qSpeedRow">
          <span className="qSpeedLabel"><Wind size={14} /> Fan speed</span>
          <div className="qSeg qSegSmall" style={{ ['--n' as string]: levels.length }}>
            <div className="qSegThumb" style={{ transform: `translateX(${levelIdx * 100}%)`, width: `${100 / levels.length}%` }} />
            {levels.map((lvl, i) => (
              <button key={lvl} className={'qSegBtn' + (i === levelIdx ? ' sel' : '')} disabled={offline || busy === 'speed'}
                onClick={() => run('speed', () => provider.setFanSpeedLevel(d.id, lvl), `fan speed level ${lvl}`)}>
                {lvl}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="qBottomBar">
        <button className="qBarBtn disabled" onClick={() => showToast('Schedule is not exposed by Qubo’s cloud API in this app.')}>
          <CalendarClock size={19} /><span>Schedule</span>
        </button>
        <button className="qBarBtn disabled" onClick={() => showToast('Timer is not exposed by Qubo’s cloud API in this app.')}>
          <TimerReset size={19} /><span>Timer</span>
        </button>
        <button
          className={'qBarBtn' + (d.state.childLockOn ? ' active' : '') + (!d.controls.childLock ? ' disabled' : '')}
          disabled={!d.controls.childLock || offline || busy === 'lock'}
          onClick={() => d.controls.childLock
            ? run('lock', () => provider.setChildLock(d.id, !d.state.childLockOn), d.state.childLockOn ? 'child lock disabled' : 'child lock enabled')
            : showToast('Child lock is not reported by this device.')}
        >
          {d.state.childLockOn ? <Lock size={19} /> : <Unlock size={19} />}
          <span>Child Lock</span>
        </button>
      </div>

      {(toast || fb || busy) && (
        <div className="qToastWrap">
          {busy && <div className="qToast info">Waiting for Qubo…</div>}
          {!busy && fb && <div className={'qToast ' + fb.kind}>{fb.text}</div>}
          {!busy && !fb && toast && <div className="qToast info">{toast}</div>}
        </div>
      )}
    </div>
  );
}
