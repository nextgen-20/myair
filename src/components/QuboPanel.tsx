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
  const [automationDialog, setAutomationDialog] = useState<'schedule' | 'timer' | null>(null);
  const [automationData, setAutomationData] = useState<{ schedules: Array<{ id: string; deviceId: string; hour: number; minute: number; days: number[]; on: boolean; enabled: boolean }>; timers: Record<string, { id: string; endAt: number; durationMinutes: number }> }>({ schedules: [], timers: {} });
  const [scheduleTime, setScheduleTime] = useState('07:00');
  const [scheduleDays, setScheduleDays] = useState<number[]>([1, 2, 3, 4, 5]);
  const [scheduleOn, setScheduleOn] = useState(true);
  const [timerMinutes, setTimerMinutes] = useState(120);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const [unit, setUnit] = useState<'pm25' | 'aqi'>('pm25');
  const offline = d.connectivity === 'offline';
  const statusUnknown = d.connectivity === 'unknown';
  const partiallyOnline = d.connectivity === 'partially_online';
  // A successful shadow read confirms that Qubo supplied purifier state, but does not
  // prove the device's live online flag. Avoid saying "Status unknown" when readings
  // are actually available; keep the neutral unknown styling and be precise in the label.
  const readingsAvailable = statusUnknown && d.lastConfirmedAt != null;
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
  const powerOn = d.state.power === true;

  // Qubo's own app shows discrete fan speeds (Low/Medium/High) as buttons alongside
  // Auto/Sleep in one row, rather than a separate row that only appears once "Manual"
  // is already selected. Match that: picking a speed switches into manual mode (if it
  // isn't already) and sets that speed, via the same two real provider calls either way.
  const speedLabel = (lvl: number, i: number) =>
    levels.length === 3 && levels[0] === 1 && levels[2] === 3 ? ['Low', 'Medium', 'High'][i] : `Level ${lvl}`;
  const pickSpeed = async (lvl: number): Promise<CommandResult> => {
    if (currentModeId !== 'manual') {
      const modeResult = await provider.setFanMode(d.id, 'manual');
      if (!modeResult.accepted) return modeResult;
    }
    return provider.setFanSpeedLevel(d.id, lvl);
  };

  const run = async (key: string, fn: () => Promise<CommandResult>, what: string) => {
    setBusy(key); setFb(null);
    try { setFb(toFeedback(await fn(), what)); }
    catch (e) { setFb({ kind: 'err', text: `Command failed: ${String(e)}` }); }
    finally { setBusy(null); }
  };

  const refreshAutomations = () => {
    try {
      const raw = window.MyAirNative?.quboGetAutomations();
      if (raw) setAutomationData(JSON.parse(raw));
    } catch { /* keep the last successfully loaded automation list */ }
  };
  useEffect(() => { refreshAutomations(); }, [d.id]);
  const automationApi = () => {
    if (!window.MyAirNative) { showToast('Schedules and timers are available in the Android app only.'); return null; }
    return window.MyAirNative;
  };
  const saveSchedule = () => {
    const api = automationApi(); if (!api) return;
    const [hour, minute] = scheduleTime.split(':').map(Number);
    try {
      const result = JSON.parse(api.quboSaveSchedule(JSON.stringify({
        id: (globalThis.crypto?.randomUUID?.() ?? `schedule-${Date.now()}`),
        deviceId: d.id, hour, minute, days: scheduleDays, on: scheduleOn, enabled: true,
      })));
      if (result.error) { showToast(result.error); return; }
      setAutomationDialog(null); refreshAutomations(); showToast('Weekly schedule saved on this phone.');
    } catch (e) { showToast(`Could not save schedule: ${String(e)}`); }
  };
  const deleteSchedule = (id: string) => {
    const api = automationApi(); if (!api) return;
    try { api.quboDeleteSchedule(id); refreshAutomations(); showToast('Schedule deleted.'); }
    catch { showToast('Could not delete schedule.'); }
  };
  const startTimer = () => {
    const api = automationApi(); if (!api) return;
    try {
      const result = JSON.parse(api.quboSetTimer(d.id, timerMinutes));
      if (result.error) { showToast(result.error); return; }
      setAutomationDialog(null); refreshAutomations(); showToast(`Turn-off timer set for ${timerMinutes / 60} hour(s).`);
    } catch (e) { showToast(`Could not start timer: ${String(e)}`); }
  };
  const cancelTimer = () => {
    const api = automationApi(); if (!api) return;
    try { api.quboCancelTimer(d.id); refreshAutomations(); showToast('Timer cancelled.'); }
    catch { showToast('Could not cancel timer.'); }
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
        <span className={'qConn ' + (offline ? 'off' : statusUnknown ? 'unknown' : 'on')}><i />{offline ? 'Offline' : readingsAvailable ? 'Readings available' : statusUnknown ? 'Status unknown' : partiallyOnline ? 'Partially online' : 'Online'}</span>
      </div>

      {d.supported && d.unsupportedReason && (
        <div className="qToast err qReadError" role="alert" aria-live="polite">
          <strong>Unable to load purifier readings</strong>
          <div>{d.unsupportedReason}</div>
          <small>MyAir is showing no sensor values because Qubo did not return the device state. No readings are being guessed.</small>
        </div>
      )}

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
          <span>{powerOn ? 'On' : 'Off'}</span>
        </button>

        {d.controls.fanSpeedLevel && levels.map((lvl, i) => (
          <button key={`speed-${lvl}`}
            className={'qModeBtn' + (currentModeId === 'manual' && i === levelIdx ? ' active' : '')}
            disabled={offline || busy === 'speed'}
            onClick={() => run('speed', () => pickSpeed(lvl), `fan speed set to ${speedLabel(lvl, i)}`)}
          >
            <span className="qModeIcon"><Wind size={18 + i * 3} /></span>
            <span>{speedLabel(lvl, i)}</span>
          </button>
        ))}

        {modes.filter((m) => !(d.controls.fanSpeedLevel && m.id.toLowerCase() === 'manual') && m.id.toLowerCase() !== 'qsense').map((m) => {
          const i = modes.findIndex((x) => x.id === m.id);
          return (
            <button key={m.id}
              className={'qModeBtn' + (i === modeIdx ? ' active' : '')}
              disabled={offline || busy === 'mode'}
              onClick={() => run('mode', () => provider.setFanMode(d.id, m.id), `mode set to ${m.label}`)}
            >
              <span className="qModeIcon"><ModeIcon id={m.id} /></span>
              <span>{m.label}{m.id.toLowerCase() === 'sleep' ? <small className="qModeSub">Quiet</small> : null}</span>
            </button>
          );
        })}
      </div>

      {modes.some((m) => m.id.toLowerCase() === 'qsense') && (
        <button
          type="button"
          className={'qAiSense' + (currentModeId === 'qsense' ? ' on' : '')}
          disabled={offline || busy === 'mode'}
          // qsense is one value of the same single fanMode field as auto/manual/sleep, not an
          // independent flag — so "turning it off" here means falling back to Auto, the same
          // thing picking any other mode already does.
          onClick={() => run('mode', () => provider.setFanMode(d.id, currentModeId === 'qsense' ? 'auto' : 'qsense'), currentModeId === 'qsense' ? 'AI Sense turned off (back to Auto)' : 'AI Sense turned on')}
        >
          <span className="qAiIcon"><Sparkles size={19} /></span>
          <div className="qAiText"><strong>AI Sense</strong><span>Clean air, on autopilot</span></div>
          <span className={'qAiSwitch' + (currentModeId === 'qsense' ? ' on' : '')} aria-hidden><i /></span>
        </button>
      )}

      <div className="qBottomBar">
        <button className="qBarBtn" onClick={() => setAutomationDialog('schedule')}>
          <CalendarClock size={19} /><span>Schedule</span>
        </button>
        <button className={'qBarBtn' + (automationData.timers[d.id] ? ' active' : '')} onClick={() => setAutomationDialog('timer')}>
          <TimerReset size={19} /><span>{automationData.timers[d.id] ? 'Timer active' : 'Timer'}</span>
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

      <section className="qAutomationSummary" aria-label="Saved automations">
        <div className="qAutomationHead"><strong>MyAir automations</strong><span>Runs from this phone</span></div>
        {automationData.timers[d.id] && (
          <div className="qAutomationItem">
            <div><strong>Turn off timer</strong><span>Turns purifier off at {new Date(automationData.timers[d.id].endAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span></div>
            <button type="button" onClick={cancelTimer}>Cancel</button>
          </div>
        )}
        {automationData.schedules.filter((s) => s.deviceId === d.id).map((s) => (
          <div className="qAutomationItem" key={s.id}>
            <div><strong>{s.on ? 'Turn on' : 'Turn off'} · {String(s.hour).padStart(2, '0')}:{String(s.minute).padStart(2, '0')}</strong><span>{s.days.map((day) => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][day]).join(', ')}</span></div>
            <button type="button" onClick={() => deleteSchedule(s.id)}>Delete</button>
          </div>
        ))}
        {automationData.schedules.every((s) => s.deviceId !== d.id) && !automationData.timers[d.id] && (
          <p>No schedules or timers saved for this purifier.</p>
        )}
        <small>Phone-side automation: the phone must be powered on and connected to the internet when the action is due. Android may delay background work slightly.</small>
      </section>

      {automationDialog && (
        <div className="qModalBackdrop" role="presentation" onClick={() => setAutomationDialog(null)}>
          <section className="qAutomationModal" role="dialog" aria-modal="true" aria-labelledby="qAutomationTitle" onClick={(e) => e.stopPropagation()}>
            <div className="qAutomationModalHead">
              <div><span>MYAIR · AUTOMATIONS</span><h3 id="qAutomationTitle">{automationDialog === 'schedule' ? 'Weekly schedule' : 'Turn-off timer'}</h3></div>
              <button type="button" aria-label="Close" onClick={() => setAutomationDialog(null)}>×</button>
            </div>
            {automationDialog === 'schedule' ? (
              <>
                <label className="qAutomationLabel">Time</label>
                <input className="qAutomationInput" type="time" value={scheduleTime} onChange={(e) => setScheduleTime(e.target.value)} />
                <label className="qAutomationLabel">Repeat on</label>
                <div className="qDayPicker">
                  {['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((day, i) => (
                    <button type="button" key={i} className={scheduleDays.includes(i) ? 'selected' : ''} onClick={() => setScheduleDays((old) => old.includes(i) ? old.filter((x) => x !== i) : [...old, i].sort())}>{day}</button>
                  ))}
                </div>
                <label className="qAutomationLabel">Action</label>
                <div className="qActionPicker">
                  <button type="button" className={scheduleOn ? 'selected' : ''} onClick={() => setScheduleOn(true)}>Turn ON</button>
                  <button type="button" className={!scheduleOn ? 'selected' : ''} onClick={() => setScheduleOn(false)}>Turn OFF</button>
                </div>
                <button type="button" className="qAutomationSave" disabled={scheduleDays.length === 0} onClick={saveSchedule}>Save weekly schedule</button>
              </>
            ) : (
              <>
                <label className="qAutomationLabel">Turn purifier off after</label>
                <div className="qTimerChoices">
                  {[30, 60, 120, 240, 480].map((mins) => (
                    <button type="button" key={mins} className={timerMinutes === mins ? 'selected' : ''} onClick={() => setTimerMinutes(mins)}>{mins < 60 ? '30 min' : `${mins / 60} hr`}</button>
                  ))}
                </div>
                <p className="qAutomationHint">The timer starts now and sends a real OFF command when it expires.</p>
                <button type="button" className="qAutomationSave" onClick={startTimer}>{automationData.timers[d.id] ? 'Replace timer' : 'Start timer'}</button>
                {automationData.timers[d.id] && <button type="button" className="qAutomationCancel" onClick={() => { cancelTimer(); setAutomationDialog(null); }}>Cancel current timer</button>}
              </>
            )}
            <p className="qAutomationFootnote">Saved on this Android phone, not in Qubo's cloud. Requires power and internet when it runs. Android battery settings may delay it.</p>
          </section>
        </div>
      )}

      {d.debugRawShadow != null && (
        <details className="qDebugRaw" open={pm25 == null}>
          <summary>Advanced: view raw device data from Qubo (for troubleshooting)</summary>
          <p>This is the exact, unmodified response MyAir's provider received for this device{pm25 == null ? ' — useful if a reading looks missing or wrong' : ''}. Copy it and share it if something above looks wrong.</p>
          <pre>{d.debugRawShadow}</pre>
          <button type="button" className="ghost" onClick={async () => {
            try { await navigator.clipboard.writeText(d.debugRawShadow ?? ''); showToast('Copied raw diagnostic data.'); }
            catch { showToast('Could not copy automatically — select the text above manually.'); }
          }}>Copy</button>
        </details>
      )}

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
