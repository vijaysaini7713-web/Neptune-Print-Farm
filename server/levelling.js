// Live bed levelling (Klipper printers with a probe).
// The probe is parked over one bed knob and probes it again and again, so the
// height against a reference knob updates while you turn the knob. "Measure all"
// probes every knob once. Knob positions are probe coordinates and are saved per
// printer. A session ends by itself if nobody is watching it.
import fs from 'node:fs';

export const LEVEL_DEFAULTS = { tolerance: 0.03, thread: 0.7, travelZ: 10, liveZ: 5 };
export const THREADS = { 'M3': 0.5, 'M4': 0.7, 'M5': 0.8 };
const WATCH_TIMEOUT_MS = 90000;   // stop if the page stops polling
const SESSION_MAX_MS = 45 * 60000; // and never run longer than this
const LIVE_HISTORY = 30;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const round3 = n => typeof n === 'number' ? Math.round(n * 1000) / 1000 : null;

// Knob layouts inside the area the probe can reach (the bed mesh area)
// Where the six knobs really are on an Elegoo Neptune 4 Max (420 mm bed), as probe
// positions: left knobs x 38, right x 392; front y 34, middle 210, back 388.
// These match the community screws_tilt_adjust config for this printer once the
// probe offset (-24.25, +20.45) is applied, and the probe can reach every one.
export const N4MAX_KNOBS = { left: 38, right: 392, front: 34, middle: 210, back: 388, centreX: 214.75 };
const isN4Max = axisMax => Array.isArray(axisMax) && axisMax[0] >= 415 && axisMax[1] >= 415;

export function layoutPoints(layout, min, max, axisMax) {
 const [x0, y0] = min, [x1, y1] = max;
 const xm = Math.round((x0 + x1) / 2), ym = Math.round((y0 + y1) / 2);
 const pt = (name, x, y) => ({ name, x: Math.round(x), y: Math.round(y) });
 const corners = [pt('Front left', x0, y0), pt('Front right', x1, y0), pt('Back right', x1, y1), pt('Back left', x0, y1)];
 // Neptune 4 Max style: three knobs down each side, levelled to the bed centre
 // Three knobs down each side plus the centre knob, which is the reference on the
 // Neptune 4 Max (as in its screws_tilt_adjust config): level the six to the centre.
 if (layout === 'sides6') {
  const k = isN4Max(axisMax) ? N4MAX_KNOBS : { left: x0, right: x1, front: y0, middle: ym, back: y1, centreX: xm };
  return [pt('Left front', k.left, k.front), pt('Left middle', k.left, k.middle), pt('Left back', k.left, k.back), pt('Right front', k.right, k.front), pt('Right middle', k.right, k.middle), pt('Right back', k.right, k.back), pt('Centre', k.centreX, k.middle)];
 }
 if (layout === 'corners6') return [pt('Front left', x0, y0), pt('Front middle', xm, y0), pt('Front right', x1, y0), pt('Back right', x1, y1), pt('Back middle', xm, y1), pt('Back left', x0, y1)];
 if (layout === 'grid9') return [...corners, pt('Front middle', xm, y0), pt('Right middle', x1, ym), pt('Back middle', xm, y1), pt('Left middle', x0, ym), pt('Centre', xm, ym)];
 return corners;
}

export function createLevelling({ file, getPrinter, getCurrent, isBusy, onEvent }) {
 let saved = {};
 try { saved = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch {}
 const save = () => { try { fs.writeFileSync(file, JSON.stringify(saved, null, 1), { mode: 0o600 }); } catch {} };
 const sessions = new Map(); // printerId -> session

 const base = p => `http://${p.host}:${p.port}`;
 async function gcode(p, script, timeoutMs = 60000) {
  const r = await fetch(base(p) + '/printer/gcode/script', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ script }), signal: AbortSignal.timeout(Math.round(timeoutMs)) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.error) throw Error(data?.error?.message || `Printer rejected "${script.split('\n')[0]}" (HTTP ${r.status})`);
 }
 async function query(p, objects, timeoutMs = 5000) {
  const r = await fetch(base(p) + '/printer/objects/query?' + objects, { signal: AbortSignal.timeout(timeoutMs) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.error) throw Error(data?.error?.message || 'Status query failed (HTTP ' + r.status + ')');
  return data.result?.status || {};
 }
 // Neptune printers put Moonraker behind nginx, which answers 504 after 60 s while
 // Klipper keeps going: wait until Klipper is idle again instead of failing.
 async function gcodeLong(s, p, script, maxMs) {
  const started = Date.now();
  try { await gcode(p, script, maxMs); return; }
  catch (e) { if (!/HTTP 50[234]|timeout|aborted|fetch failed/i.test(e.message)) throw e; }
  let idle = 0;
  while (idle < 2) {
   if (s.stopRequested) throw Error('Stopped');
   if (Date.now() - started > maxMs) throw Error(`"${script}" did not finish in time`);
   await sleep(3000);
   try {
    const st = await query(p, 'idle_timeout=state&webhooks=state,state_message');
    if (st.webhooks?.state === 'shutdown') throw Error('Printer shut down: ' + String(st.webhooks.state_message || '').split('\n')[0]);
    idle = st.idle_timeout?.state === 'Printing' ? 0 : idle + 1;
   } catch (e) { if (/shut down/.test(e.message)) throw e; idle = 0; }
  }
 }

 // Printer facts needed to place the probe: offsets, reachable area, axis limits
 async function printerSetup(p) {
  const st = await query(p, 'configfile=settings&toolhead=axis_minimum,axis_maximum,homed_axes');
  const cfg = st.configfile?.settings || {};
  const probe = cfg.probe || cfg.bltouch || cfg.beacon || cfg['probe_eddy_current btt_eddy'];
  if (!probe) throw Error('This printer has no bed probe set up in Klipper, so live levelling cannot measure the bed.');
  const mesh = cfg.bed_mesh || {};
  const th = st.toolhead || {};
  const amin = th.axis_minimum || [0, 0, 0], amax = th.axis_maximum || [220, 220, 250];
  // Probe-reachable area: the mesh area if set, else the axis range shifted by the probe offset
  const ox = Number(probe.x_offset) || 0, oy = Number(probe.y_offset) || 0;
  const min = mesh.mesh_min || [Math.max(amin[0], amin[0] + ox) + 10, Math.max(amin[1], amin[1] + oy) + 10];
  const max = mesh.mesh_max || [Math.min(amax[0], amax[0] + ox) - 10, Math.min(amax[1], amax[1] + oy) - 10];
  return { offset: [ox, oy], min: [Number(min[0]), Number(min[1])], max: [Number(max[0]), Number(max[1])], axisMin: amin, axisMax: amax };
 }

 function configFor(printerId, setup) {
  const c = saved[printerId] || {};
  const layout = ['sides6', 'corners4', 'corners6', 'grid9', 'custom'].includes(c.layout) ? c.layout : 'sides6';
  const points = layout === 'custom' && Array.isArray(c.points) && c.points.length >= 3 ? c.points
   : setup ? layoutPoints(layout, setup.min, setup.max, setup.axisMax) : (c.points || []);
  return {
   layout, points,
   // Default reference: the centre for the side layout, else the first knob
   // Default reference: the centre knob when there is one (Neptune 4 Max), else the first knob
   reference: Math.min(Math.max(0, c.reference != null && c.refVersion === 2 ? Number(c.reference) || 0 : Math.max(0, points.findIndex(x => x.name === 'Centre'))), Math.max(0, points.length - 1)),
   // Which way a clockwise turn moves the bed here: learnt once at the printer
   cwRaises: typeof c.cwRaises === 'boolean' ? c.cwRaises : null,
   thread: THREADS[c.thread] ? c.thread : 'M4',
   tolerance: [0.02, 0.03, 0.05, 0.1].includes(Number(c.tolerance)) ? Number(c.tolerance) : LEVEL_DEFAULTS.tolerance
  };
 }

 function nozzleFor(s, pt) {
  const x = round3(pt.x - s.setup.offset[0]), y = round3(pt.y - s.setup.offset[1]);
  const { axisMin: a, axisMax: b } = s.setup;
  if (x < a[0] || x > b[0] || y < a[1] || y > b[1]) throw Error(`The probe can't reach "${pt.name}" (${pt.x}, ${pt.y}): the nozzle would have to go to ${x}, ${y}.`);
  return [x, y];
 }

 async function probeAt(s, p, i, liveZ) {
  const pt = s.config.points[i];
  const [x, y] = nozzleFor(s, pt);
  const z = liveZ ? LEVEL_DEFAULTS.liveZ : LEVEL_DEFAULTS.travelZ;
  // Move only when the probe isn't already parked here
  if (s.parkedAt !== i) {
   await gcode(p, `G90\nG1 Z${LEVEL_DEFAULTS.travelZ} F600\nG1 X${x} Y${y} F6000`, 60000);
   s.parkedAt = i;
  }
  await gcode(p, `PROBE\nG1 Z${z} F600`, 60000);
  const r = (await query(p, 'probe=last_z_result')).probe?.last_z_result;
  if (typeof r !== 'number') throw Error('The printer did not report a probe result');
  return r;
 }

 // Height of each knob against the reference knob; positive = higher than the reference
 function view(s) {
  const ref = s.readings[s.config.reference];
  const pitch = THREADS[s.config.thread];
  return {
   printerId: s.printerId, state: s.state, message: s.message, error: s.error, startedAt: s.startedAt,
   heatBed: s.heatBed, live: s.live, round: s.round,
   config: s.config, offset: s.setup?.offset, area: s.setup ? { min: s.setup.min, max: s.setup.max } : null,
   points: s.config.points.map((pt, i) => {
    const z = s.readings[i];
    const diff = typeof z === 'number' && typeof ref === 'number' ? round3(z - ref) : null;
    return {
     ...pt, z: round3(z), diff, at: s.readAt[i] || null,
     ok: diff == null ? null : Math.abs(diff) <= s.config.tolerance,
     // Higher than the reference: lower it; lower: raise it
     action: diff == null || i === s.config.reference ? null : Math.abs(diff) <= s.config.tolerance ? 'ok' : diff > 0 ? 'lower' : 'raise',
     turns: diff == null ? null : Math.round(Math.abs(diff) / pitch * 100) / 100,
     history: (s.history[i] || []).slice(-LIVE_HISTORY)
    };
   })
  };
 }

 function record(s, i, z) {
  s.readings[i] = z;
  s.readAt[i] = new Date().toISOString();
  (s.history[i] ||= []).push([Date.now(), z]);
  if (s.history[i].length > LIVE_HISTORY * 2) s.history[i] = s.history[i].slice(-LIVE_HISTORY);
 }

 // One loop per session: measure-all rounds and the live probe at one knob
 async function runLoop(s) {
  const p = getPrinter(s.printerId);
  try {
   s.state = 'preparing';
   if (s.heatBed) {
    s.message = `Heating the bed to ${s.heatBed}°C…`;
    s.heated = true;
    await gcodeLong(s, p, 'M190 S' + s.heatBed, 15 * 60000);
   }
   s.message = 'Homing X, Y and Z…';
   await gcodeLong(s, p, 'G28', 240000);
   s.parkedAt = null;
   while (!s.stopRequested) {
    if (Date.now() - s.lastSeen > WATCH_TIMEOUT_MS) throw Error('Stopped because nobody was watching the page');
    if (Date.now() - Date.parse(s.startedAt) > SESSION_MAX_MS) throw Error(`Stopped after ${SESSION_MAX_MS / 60000} minutes. Start again to keep levelling.`);
    if (s.measureAll) {
     s.state = 'measuring';
     // Reference first so every knob compares against a fresh reading
     const order = [s.config.reference, ...s.config.points.map((_, i) => i).filter(i => i !== s.config.reference)];
     for (const i of order) {
      if (s.stopRequested) break;
      s.message = `Probing ${s.config.points[i].name}…`;
      s.probing = i;
      record(s, i, await probeAt(s, p, i, false));
     }
     s.probing = null;
     s.measureAll = false;
     s.round++;
     s.message = 'All knobs measured. Pick one to adjust live.';
    } else if (s.live != null) {
     s.state = 'live';
     const i = s.live;
     s.message = `Live at ${s.config.points[i].name}: turn the knob, the reading updates every few seconds`;
     s.probing = i;
     try {
      s.liveCount = (s.liveCount || 0) + 1;
      const r = s.config.reference;
      if (r !== i && s.liveCount % 6 === 0) {
       s.message = `Re-checking ${s.config.points[r].name} (the reference)…`;
       s.probing = r;
       record(s, r, await probeAt(s, p, r, false));
       s.probing = i;
       s.message = `Live at ${s.config.points[i].name}: turn the knob, the reading updates every few seconds`;
      }
      record(s, i, await probeAt(s, p, i, true)); s.error = null;
     }
     catch (e) {
      // A knob turned too far can make the probe trigger early: show it and keep going
      if (/prior to movement|No trigger/i.test(e.message)) { s.error = e.message + '. Turn the knob back a little.'; s.parkedAt = null; await gcode(p, `G1 Z${LEVEL_DEFAULTS.travelZ} F600`).catch(() => {}); await sleep(1500); }
      else throw e;
     }
     await sleep(400);
    } else {
     s.state = 'ready';
     s.probing = null;
     await sleep(500);
    }
   }
   s.state = 'stopped';
   s.message = 'Finished';
  } catch (e) {
   s.state = s.stopRequested ? 'stopped' : 'error';
   s.error = s.stopRequested ? null : e.message;
   s.message = s.stopRequested ? 'Finished' : 'Stopped: ' + e.message;
  } finally {
   s.probing = null; s.live = null;
   await gcode(p, `G1 Z${LEVEL_DEFAULTS.travelZ + 10} F600`, 8000).catch(() => {});
   if (s.heated) await gcode(p, 'M140 S0', 8000).catch(() => {});
   s.endedAt = new Date().toISOString();
   onEvent?.(s.printerId, s.error ? `Live bed levelling stopped: ${s.error}` : 'Live bed levelling finished');
   // Keep the final readings visible for a while, then forget the session
   setTimeout(() => { if (sessions.get(s.printerId) === s) sessions.delete(s.printerId); }, 10 * 60000);
  }
 }

 return {
  THREADS, LEVEL_DEFAULTS,
  isActive: id => { const s = sessions.get(id); return Boolean(s && !s.endedAt); },
  async info(printerId) {
   const s = sessions.get(printerId);
   // Saved knob settings come along too, so "Start again" shows the current choices
   if (s) { s.lastSeen = Date.now(); return { session: view(s), config: configFor(printerId, s.setup), area: { min: s.setup.min, max: s.setup.max }, offset: s.setup.offset, setupError: null }; }
   const p = getPrinter(printerId);
   let setup = null, setupError = null;
   if (p?.type !== 'bambu') { try { setup = await printerSetup(p); } catch (e) { setupError = e.message; } }
   return { session: null, config: configFor(printerId, setup), area: setup ? { min: setup.min, max: setup.max } : null, offset: setup?.offset, setupError };
  },
  saveConfig(printerId, body) {
   const onlyDirection = Object.keys(body || {}).every(k => k === 'cwRaises');
   if (this.isActive(printerId) && !onlyDirection) throw Error('Finish levelling before changing the knob layout');
   const c = { ...(saved[printerId] || {}) };
   if (['sides6', 'corners4', 'corners6', 'grid9', 'custom'].includes(body.layout)) { if (body.layout !== c.layout) delete c.reference; c.layout = body.layout; }
   if (Array.isArray(body.points)) {
    const pts = body.points.slice(0, 12).map((x, i) => ({ name: String(x.name || 'Knob ' + (i + 1)).slice(0, 30), x: Number(x.x), y: Number(x.y) }));
    if (pts.some(x => !Number.isFinite(x.x) || !Number.isFinite(x.y))) throw Error('Every knob needs an X and Y position');
    if (pts.length < 3) throw Error('Add at least three knobs');
    c.points = pts; c.layout = 'custom';
   }
   if (body.reference != null) { c.reference = Number(body.reference) || 0; c.refVersion = 2; }
   if (typeof body.cwRaises === 'boolean') c.cwRaises = body.cwRaises;
   if (body.cwRaises === null) delete c.cwRaises;
   if (THREADS[body.thread]) c.thread = body.thread;
   if (body.tolerance != null) c.tolerance = Number(body.tolerance);
   saved[printerId] = c; save();
   const live = sessions.get(printerId);
   if (live && !live.endedAt && 'cwRaises' in (body || {})) live.config.cwRaises = typeof c.cwRaises === 'boolean' ? c.cwRaises : null;
   return configFor(printerId, live?.setup || null);
  },
  async start(printerId, { heatBed }, user) {
   const p = getPrinter(printerId);
   if (!p) throw Error('Printer not found');
   if (p.type === 'bambu') throw Error('Live levelling needs a Klipper printer with a bed probe');
   if (this.isActive(printerId)) throw Error('Live levelling is already running on this printer');
   const busy = isBusy?.(printerId); if (busy) throw Error(busy);
   const cur = getCurrent(printerId);
   if (!cur?.connected) throw Error('The printer is offline');
   if (['printing', 'paused', 'runout'].includes(cur.status)) throw Error('The printer is ' + cur.status + '. Finish or cancel the job first.');
   const setup = await printerSetup(p);
   const config = configFor(printerId, setup);
   const s = { printerId, setup, config, startedAt: new Date().toISOString(), startedBy: user?.email, lastSeen: Date.now(),
    heatBed: heatBed ? Math.round(Math.min(100, Math.max(40, Number(heatBed) || 60))) : 0,
    readings: [], readAt: [], history: [], live: null, measureAll: true, round: 0, state: 'preparing', message: 'Starting…', error: null, parkedAt: null };
   for (const pt of config.points) nozzleFor(s, pt); // refuse unreachable knobs before anything moves
   sessions.set(printerId, s);
   onEvent?.(printerId, `Live bed levelling started by ${user?.email || 'user'}`);
   void runLoop(s);
   return view(s);
  },
  measureAll(printerId) { const s = sessions.get(printerId); if (!s || s.endedAt) throw Error('Levelling is not running'); s.live = null; s.measureAll = true; s.lastSeen = Date.now(); return view(s); },
  live(printerId, index) {
   const s = sessions.get(printerId); if (!s || s.endedAt) throw Error('Levelling is not running');
   const i = Number(index);
   if (index === null || index === undefined) s.live = null;
   else if (Number.isInteger(i) && i >= 0 && i < s.config.points.length) {
    // The live chart starts from the latest reading, so each turn's effect is easy to see
    if (s.live !== i) s.history[i] = (s.history[i] || []).slice(-1);
    s.live = i;
   }
   else throw Error('Unknown knob');
   s.lastSeen = Date.now();
   return view(s);
  },
  stop(printerId) { const s = sessions.get(printerId); if (s && !s.endedAt) { s.stopRequested = true; s.live = null; } return Boolean(s); }
 };
}
