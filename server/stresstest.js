// Printer stress test: axes (homing, travel, endstops), heaters (time to target and
// stability) and bed level (probed mesh). Runs on the server so it keeps going if
// the browser is closed, and every result is graded pass / warn / fail.
import fs from 'node:fs';
import crypto from 'node:crypto';

export const LIMITS = {
 homeSec: { pass: 60, warn: 120 },
 travelSlowFactor: { pass: 1.6, warn: 3 },      // actual / expected move time
 nozzleHeatSec: { pass: 120, warn: 240, timeout: 360 },
 bedHeatSec: { pass: 300, warn: 600, timeout: 900 },
 tempStabilityC: { pass: 1.5, warn: 3 },        // max deviation while holding target
 holdSec: 45,
 settleSec: 20,                                 // overshoot right after reaching target isn't counted
 meshRangeMm: { pass: 0.25, warn: 0.5 }         // highest minus lowest probe point
};
const MAX_HISTORY = 100;

const grade = (value, { pass, warn }) => value == null ? 'warn' : value <= pass ? 'pass' : value <= warn ? 'warn' : 'fail';
const worst = list => list.includes('fail') ? 'fail' : list.includes('warn') ? 'warn' : list.length ? 'pass' : 'skipped';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const round = (n, d = 1) => typeof n === 'number' ? Number(n.toFixed(d)) : null;

// getDriver(p) may return {gcode(script), query()} for printers that are not Moonraker (Bambu Lab)
export function createStressTests({ file, getPrinter, getCurrent, onFinished, getDriver }) {
 let history = [];
 try { history = JSON.parse(fs.readFileSync(file, 'utf8')); if (!Array.isArray(history)) history = []; } catch {}
 const saveHistory = () => { try { fs.writeFileSync(file, JSON.stringify(history.slice(0, MAX_HISTORY)), { mode: 0o600 }); } catch {} };
 const active = new Map(); // printerId -> job

 const base = p => `http://${p.host}:${p.port}`;
 async function gcode(p, script, timeoutMs = 60000) {
  const d = getDriver?.(p);
  if (d) return d.gcode(script);
  const r = await fetch(base(p) + '/printer/gcode/script', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ script }), signal: AbortSignal.timeout(Math.round(timeoutMs)) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.error) throw Error(data?.error?.message || `Printer rejected "${script.split('\n')[0]}" (HTTP ${r.status})`);
  return data.result;
 }
 async function query(p, objects, timeoutMs = 5000) {
  const d = getDriver?.(p);
  if (d) return d.query(objects);
  const r = await fetch(base(p) + '/printer/objects/query?' + objects, { signal: AbortSignal.timeout(timeoutMs) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.error) throw Error(data?.error?.message || 'Status query failed (HTTP ' + r.status + ')');
  return data.result?.status || {};
 }

 // Neptune printers put Moonraker behind nginx, which drops any request after 60 s
 // (HTTP 504) while Klipper keeps running the command. For long commands, treat
 // that as "still running", wait until Klipper is idle again, then check the
 // console for an error from that command.
 async function consoleTail(p, count) {
  const r = await fetch(base(p) + '/server/gcode_store?count=' + count, { signal: AbortSignal.timeout(5000) });
  const data = await r.json().catch(() => ({}));
  return data.result?.gcode_store || [];
 }
 async function gcodeLong(job, p, script, maxMs) {
  if (getDriver?.(p)) return gcode(p, script, maxMs);
  const started = Date.now();
  let lastTime = 0;
  try { lastTime = (await consoleTail(p, 1)).at(-1)?.time || 0; } catch {}
  try {
   await gcode(p, script, maxMs);
  } catch (e) {
   if (!/HTTP 50[234]|timeout|aborted|fetch failed/i.test(e.message)) throw e;
   let idleCount = 0;
   while (idleCount < 2) {
    checkCancel(job);
    if (Date.now() - started > maxMs) throw Error(`"${script}" did not finish within ${Math.round(maxMs / 60000)} min`);
    await sleep(3000);
    let st;
    try { st = await query(p, 'idle_timeout=state&webhooks=state,state_message'); } catch { idleCount = 0; continue; }
    if (st.webhooks?.state === 'shutdown') throw Error('Printer shut down: ' + String(st.webhooks.state_message || '').split('\n')[0]);
    idleCount = st.idle_timeout?.state === 'Printing' ? 0 : idleCount + 1;
   }
  }
  let errors = [];
  try { errors = (await consoleTail(p, 60)).filter(x => x.time > lastTime && x.type === 'response' && /^!!/.test(x.message || '')); } catch {}
  if (errors.length) throw Error(errors.at(-1).message.replace(/^!!\s*/, '').split('\n')[0]);
 }

 function step(job, key) { return job.steps.find(s => s.key === key); }
 function setStep(job, key, patch) { Object.assign(step(job, key), patch); job.updatedAt = new Date().toISOString(); }
 function checkCancel(job) { if (job.cancelRequested) throw Object.assign(Error('Stopped by user'), { cancelled: true }); }

 // ---- Axes ------------------------------------------------------------------
 async function testAxes(job, p) {
  setStep(job, 'home', { status: 'running', detail: 'Homing X, Y and Z (G28)…' });
  let t = Date.now();
  try {
   await gcodeLong(job, p, 'G28', 240000);
  } catch (e) {
   if (e.cancelled) throw e;
   setStep(job, 'home', { status: 'fail', detail: 'Homing failed: ' + e.message });
   setStep(job, 'travel', { status: 'skipped', detail: 'Skipped: the printer did not home' });
   setStep(job, 'endstops', { status: 'skipped', detail: 'Skipped: the printer did not home' });
   return;
  }
  const homeSec = (Date.now() - t) / 1000;
  const th = (await query(p, 'toolhead=homed_axes,axis_minimum,axis_maximum')).toolhead || {};
  const homed = String(th.homed_axes || '');
  const allHomed = ['x', 'y', 'z'].every(a => homed.includes(a));
  setStep(job, 'home', {
   status: allHomed ? grade(homeSec, LIMITS.homeSec) : 'fail',
   detail: allHomed ? `All axes homed in ${round(homeSec)} s` : `Only "${homed || 'none'}" homed after G28`,
   metrics: { seconds: round(homeSec), homedAxes: homed }
  });
  if (!allHomed) { setStep(job, 'travel', { status: 'skipped', detail: 'Skipped: not all axes homed' }); setStep(job, 'endstops', { status: 'skipped' }); return; }
  checkCancel(job);

  // Travel the full usable range of each axis
  setStep(job, 'travel', { status: 'running', detail: 'Moving X, Y and Z across their range…' });
  const min = th.axis_minimum || [0, 0, 0], max = th.axis_maximum || [220, 220, 250];
  const m = 15;
  const x0 = min[0] + m, x1 = max[0] - m, y0 = min[1] + m, y1 = max[1] - m;
  const cx = round((x0 + x1) / 2, 0), cy = round((y0 + y1) / 2, 0);
  const zTop = Math.max(20, Math.min(max[2] - 10, 120));
  const XY = 6000, Z = 600; // mm/min
  const moves = [
   { axis: 'Z', label: 'Z up to 10 mm', to: { Z: 10 }, f: Z },
   { axis: 'X', label: `X to ${x0}`, to: { X: x0 }, f: XY }, { axis: 'X', label: `X to ${x1}`, to: { X: x1 }, f: XY },
   { axis: 'Y', label: `Y to ${y0}`, to: { Y: y0 }, f: XY }, { axis: 'Y', label: `Y to ${y1}`, to: { Y: y1 }, f: XY },
   { axis: 'XY', label: 'Diagonal', to: { X: x0, Y: y0 }, f: XY },
   { axis: 'XY', label: 'Centre', to: { X: cx, Y: cy }, f: XY },
   { axis: 'Z', label: `Z up to ${zTop} mm`, to: { Z: zTop }, f: Z }, { axis: 'Z', label: 'Z down to 10 mm', to: { Z: 10 }, f: Z }
  ];
  const pos = { X: null, Y: null, Z: null };
  try {
   const gm = (await query(p, 'toolhead=position')).toolhead?.position || [];
   pos.X = gm[0]; pos.Y = gm[1]; pos.Z = gm[2];
  } catch {}
  await gcode(p, 'G90');
  const results = [];
  for (const mv of moves) {
   checkCancel(job);
   const dist = Math.hypot(...Object.entries(mv.to).map(([a, v]) => pos[a] == null ? 0 : v - pos[a]));
   const expected = dist / (mv.f / 60);
   t = Date.now();
   let error = null;
   try {
    await gcode(p, `G1 ${Object.entries(mv.to).map(([a, v]) => a + v).join(' ')} F${mv.f}\nM400`, Math.max(30000, expected * 6000 + 20000));
   } catch (e) { error = e.message; }
   const seconds = (Date.now() - t) / 1000;
   Object.assign(pos, mv.to);
   // Allow ~1.5 s for the request round trip and acceleration on short moves
   const factor = dist > 1 ? seconds / (expected + 1.5) : 1;
   const status = error ? 'fail' : grade(factor, LIMITS.travelSlowFactor);
   results.push({ axis: mv.axis, label: mv.label, distance: round(dist), seconds: round(seconds, 2), expected: dist > 1 ? round(expected + 1.5, 2) : null, status, error });
   setStep(job, 'travel', { metrics: { moves: results, range: { x: [x0, x1], y: [y0, y1], z: [10, zTop] } } });
   if (error) break;
  }
  const axisStatus = {};
  for (const r of results) for (const a of r.axis.split('')) axisStatus[a] = worst([axisStatus[a], r.status].filter(Boolean));
  const tStatus = worst(results.map(r => r.status));
  const failed = results.find(r => r.error);
  setStep(job, 'travel', {
   status: tStatus,
   detail: failed ? `${failed.label} failed: ${failed.error}` : `X ${axisStatus.X || '—'}, Y ${axisStatus.Y || '—'}, Z ${axisStatus.Z || '—'} · ${results.length} moves, ${round(results.reduce((a, r) => a + r.distance, 0), 0)} mm total`,
   metrics: { moves: results, axes: axisStatus, range: { x: [x0, x1], y: [y0, y1], z: [10, zTop] } }
  });
  checkCancel(job);

  // Endstops: away from home, X and Y must read "open"
  setStep(job, 'endstops', { status: 'running', detail: 'Checking endstops away from home…' });
  try {
   const r = await fetch(base(p) + '/printer/query_endstops/status', { signal: AbortSignal.timeout(8000) });
   const es = (await r.json())?.result || {};
   const stuck = Object.entries(es).filter(([name, v]) => /^[xy]$/i.test(name) && String(v).toLowerCase() === 'triggered').map(([n]) => n.toUpperCase());
   const names = Object.entries(es).map(([n, v]) => `${n.toUpperCase()}: ${v}`).join(', ');
   setStep(job, 'endstops', {
    status: Object.keys(es).length ? (stuck.length ? 'fail' : 'pass') : 'warn',
    detail: stuck.length ? `${stuck.join(', ')} endstop reads TRIGGERED while away from home — stuck switch or wiring fault` : names ? `Endstops open away from home (${names})` : 'Printer did not report endstop states',
    metrics: { endstops: es }
   });
  } catch (e) {
   setStep(job, 'endstops', { status: 'warn', detail: 'Could not read endstops: ' + e.message });
  }
 }

 // ---- Heaters -------------------------------------------------------------
 async function testTemps(job, p, { nozzle, bed, keepBedHot }) {
  setStep(job, 'temps', { status: 'running', detail: `Heating nozzle to ${nozzle}°C and bed to ${bed}°C…` });
  job.heated = true;
  await gcode(p, `M104 S${nozzle}\nM140 S${bed}`);
  const start = Date.now();
  const h = {
   nozzle: { target: nozzle, startTemp: null, reachedSec: null, hold: [], overshoot: 0, samples: [], limits: LIMITS.nozzleHeatSec, done: false },
   bed: { target: bed, startTemp: null, reachedSec: null, hold: [], overshoot: 0, samples: [], limits: LIMITS.bedHeatSec, done: false }
  };
  job.live = h;
  while (!(h.nozzle.done && h.bed.done)) {
   checkCancel(job);
   const sec = (Date.now() - start) / 1000;
   let st;
   try { st = await query(p, 'extruder=temperature,target,power&heater_bed=temperature,target,power&webhooks=state,state_message'); } catch { await sleep(1000); continue; }
   if (st.webhooks?.state === 'shutdown') throw Error('Printer shut down while heating: ' + String(st.webhooks.state_message || '').split('\n')[0]);
   for (const [key, obj] of [['nozzle', st.extruder], ['bed', st.heater_bed]]) {
    const x = h[key];
    const temp = obj?.temperature;
    if (typeof temp !== 'number' || x.done) continue;
    if (x.startTemp == null) x.startTemp = round(temp);
    if (!x.samples.length || sec - x.samples[x.samples.length - 1][0] >= 2) x.samples.push([round(sec, 0), round(temp)]);
    x.current = round(temp); x.power = round((obj.power || 0) * 100, 0);
    if (x.reachedSec == null && temp >= x.target - 1.5) x.reachedSec = round(sec, 0);
    if (x.reachedSec != null) {
     const held = sec - x.reachedSec;
     if (held < LIMITS.settleSec) x.overshoot = Math.max(x.overshoot, temp - x.target);
     else x.hold.push(temp - x.target);
     if (held >= LIMITS.settleSec + LIMITS.holdSec) x.done = true;
    } else if (sec > x.limits.timeout) x.done = true;
   }
   job.updatedAt = new Date().toISOString();
   await sleep(1000);
  }
  // Leave the bed warm for probing if the mesh test follows
  await gcode(p, keepBedHot ? 'M104 S0' : 'M104 S0\nM140 S0').catch(() => {});
  const result = {};
  const statuses = [];
  for (const [key, label] of [['nozzle', 'Nozzle'], ['bed', 'Bed']]) {
   const x = h[key];
   const maxDev = x.hold.length ? Math.max(...x.hold.map(Math.abs)) : null;
   const timeStatus = x.reachedSec == null ? 'fail' : grade(x.reachedSec, x.limits);
   const stableStatus = x.reachedSec == null ? 'fail' : grade(maxDev, LIMITS.tempStabilityC);
   const status = worst([timeStatus, stableStatus]);
   statuses.push(status);
   result[key] = {
    label, target: x.target, startTemp: x.startTemp, reachedSec: x.reachedSec, timeStatus,
    maxDeviation: round(maxDev, 2), stableStatus, status, overshoot: round(x.overshoot, 1), holdSec: LIMITS.holdSec, settleSec: LIMITS.settleSec,
    rate: x.reachedSec ? round((x.target - x.startTemp) / x.reachedSec * 60, 1) : null, // °C per minute
    samples: x.samples
   };
  }
  const desc = k => {
   const r = result[k];
   return r.reachedSec == null ? `${r.label} never reached ${r.target}°C` : `${r.label} ${r.target}°C in ${r.reachedSec} s, ±${r.maxDeviation}°C`;
  };
  setStep(job, 'temps', { status: worst(statuses), detail: desc('nozzle') + ' · ' + desc('bed'), metrics: result });
  job.live = null;
 }

 // ---- Bed level -----------------------------------------------------------
 function analyseMesh(matrix, meshMin, meshMax) {
  const rows = matrix.filter(r => Array.isArray(r) && r.length);
  const flat = rows.flat().filter(v => typeof v === 'number');
  if (!flat.length) return null;
  const lo = Math.min(...flat), hi = Math.max(...flat);
  const mean = flat.reduce((a, b) => a + b, 0) / flat.length;
  const find = v => { for (let y = 0; y < rows.length; y++) { const x = rows[y].indexOf(v); if (x >= 0) return { x, y }; } return null; };
  const ny = rows.length, nx = rows[0].length;
  const corners = { 'front-left': rows[0][0], 'front-right': rows[0][nx - 1], 'back-left': rows[ny - 1][0], 'back-right': rows[ny - 1][nx - 1] };
  const range = hi - lo;
  // Which corners stick out from the average the most
  const advice = Object.entries(corners)
   .map(([name, v]) => ({ name, offset: v - mean }))
   .filter(c => Math.abs(c.offset) > Math.max(0.05, range * 0.25))
   .sort((a, b) => Math.abs(b.offset) - Math.abs(a.offset))
   .map(c => `${c.name} corner is ${Math.abs(c.offset).toFixed(2)} mm ${c.offset > 0 ? 'high' : 'low'}`);
  return {
   matrix: rows.map(r => r.map(v => round(v, 3))), rows: ny, cols: nx,
   min: round(lo, 3), max: round(hi, 3), mean: round(mean, 3), range: round(range, 3),
   lowest: find(lo), highest: find(hi), corners: Object.fromEntries(Object.entries(corners).map(([k, v]) => [k, round(v - mean, 3)])),
   meshMin, meshMax, advice
  };
 }

 async function testMesh(job, p, mode) {
  setStep(job, 'mesh', { status: 'running', detail: mode === 'probe' ? 'Probing the bed mesh (this can take several minutes)…' : 'Reading the saved bed mesh…' });
  if (mode === 'probe') {
   const th = (await query(p, 'toolhead=homed_axes')).toolhead || {};
   if (!['x', 'y', 'z'].every(a => String(th.homed_axes || '').includes(a))) await gcodeLong(job, p, 'G28', 240000);
   checkCancel(job);
   if (job.options.meshBedTemp && !job.options.temps) {
    setStep(job, 'mesh', { detail: `Heating the bed to ${job.options.meshBedTemp}°C before probing…` });
    job.heated = true;
    const heatStart = Date.now();
    await gcodeLong(job, p, 'M190 S' + job.options.meshBedTemp, 15 * 60000);
    setStep(job, 'mesh', { detail: `Bed at ${job.options.meshBedTemp}°C after ${Math.round((Date.now() - heatStart) / 1000)} s. Probing the bed mesh (this can take several minutes)…` });
    checkCancel(job);
   }
   const probeStart = Date.now();
   await gcodeLong(job, p, 'BED_MESH_CALIBRATE', 25 * 60000);
   setStep(job, 'mesh', { detail: `Probing finished in ${Math.round((Date.now() - probeStart) / 1000)} s, reading the mesh…` });
  }
  const bm = (await query(p, 'bed_mesh')).bed_mesh || {};
  let matrix = bm.probed_matrix, profile = bm.profile_name || '';
  let meshMin = bm.mesh_min, meshMax = bm.mesh_max;
  if (!(Array.isArray(matrix) && matrix.length && matrix[0]?.length) && bm.profiles) {
   const [name, prof] = Object.entries(bm.profiles)[0] || [];
   if (prof?.points?.length) {
    matrix = prof.points; profile = name;
    meshMin = [prof.mesh_params?.min_x, prof.mesh_params?.min_y]; meshMax = [prof.mesh_params?.max_x, prof.mesh_params?.max_y];
   }
  }
  const a = Array.isArray(matrix) ? analyseMesh(matrix, meshMin, meshMax) : null;
  if (!a) {
   setStep(job, 'mesh', { status: mode === 'probe' ? 'fail' : 'warn', detail: mode === 'probe' ? 'Probing finished but the printer returned no mesh' : 'No saved bed mesh on this printer. Run the test with "Probe a new mesh".' });
   return;
  }
  a.profile = profile;
  a.source = mode;
  const status = grade(a.range, LIMITS.meshRangeMm);
  setStep(job, 'mesh', {
   status,
   detail: `${a.cols}×${a.rows} points, flatness ${a.range.toFixed(3)} mm (${a.min.toFixed(3)} to +${a.max.toFixed(3)})${a.advice.length ? ' · ' + a.advice[0] : ''}`,
   metrics: a
  });
 }

 // ---- Runner ----------------------------------------------------------------
 async function run(job) {
  const p = getPrinter(job.printerId);
  const o = job.options;
  try {
   // Pre-flight: reachable, Klipper ready, not busy
   setStep(job, 'preflight', { status: 'running' });
   const st = await query(p, 'print_stats=state&webhooks=state,state_message');
   if (st.webhooks?.state && st.webhooks.state !== 'ready') throw Error('Klipper is not ready: ' + String(st.webhooks.state_message || st.webhooks.state).split('\n')[0]);
   if (['printing', 'paused'].includes(st.print_stats?.state)) throw Error('The printer is ' + st.print_stats.state + '. Finish or cancel the job first.');
   setStep(job, 'preflight', { status: 'pass', detail: getDriver?.(p) ? 'Printer connected and idle' : 'Printer connected, Klipper ready and idle' });

   if (o.axes) await testAxes(job, p);
   checkCancel(job);
   if (o.temps) await testTemps(job, p, { nozzle: o.nozzleTarget, bed: o.bedTarget, keepBedHot: o.mesh === 'probe' });
   checkCancel(job);
   if (o.mesh !== 'off') await testMesh(job, p, o.mesh);
   job.status = 'done';
  } catch (e) {
   job.status = e.cancelled ? 'cancelled' : 'failed';
   job.error = e.message;
   const running = job.steps.find(s => s.status === 'running');
   if (running) Object.assign(running, { status: e.cancelled ? 'skipped' : 'fail', detail: (e.cancelled ? 'Stopped: ' : 'Failed: ') + e.message + (e.cancelled && running.key === 'mesh' ? '. The printer finishes the probing pass it already started; use Emergency stop to halt it at once.' : '') });
   if (job.steps[0].status === 'running' || job.steps[0].status === 'pending') job.steps[0].status = 'fail';
  } finally {
   if (job.heated || job.options.mesh === 'probe') await gcode(p, 'M104 S0\nM140 S0', 8000).catch(() => {}); // queued in Klipper even if the reply is slow
   for (const s of job.steps) if (s.status === 'pending') { s.status = 'skipped'; s.detail = s.detail || (job.status === 'done' ? 'Not selected' : 'Not run'); }
   job.live = null;
   job.finishedAt = new Date().toISOString();
   job.durationSec = Math.round((Date.parse(job.finishedAt) - Date.parse(job.startedAt)) / 1000);
   const graded = job.steps.filter(s => ['pass', 'warn', 'fail'].includes(s.status)).map(s => s.status);
   job.verdict = job.status === 'done' ? worst(graded) : job.status === 'cancelled' ? 'cancelled' : 'fail';
   active.delete(job.printerId);
   history.unshift(job);
   history = history.slice(0, MAX_HISTORY);
   saveHistory();
   try { onFinished?.(job); } catch {}
  }
 }

 return {
  LIMITS,
  get(printerId) { return active.get(printerId) || history.find(h => h.printerId === printerId) || null; },
  history(printerIds) { return history.filter(h => !printerIds || printerIds.has(h.printerId)).map(({ steps, ...h }) => ({ ...h, steps: steps.map(({ metrics, ...s }) => s) })); },
  report(id) { return history.find(h => h.id === id) || [...active.values()].find(j => j.id === id) || null; },
  isRunning(printerId) { return active.has(printerId); },
  start(printerId, opts, user) {
   if (active.has(printerId)) throw Error('A stress test is already running on this printer');
   const p = getPrinter(printerId);
   const cur = getCurrent(printerId);
   if (!cur?.connected) throw Error('The printer is offline');
   if (['printing', 'paused', 'runout'].includes(cur.status)) throw Error('The printer is busy (' + cur.status + '). Finish or cancel the job first.');
   const options = {
    axes: Boolean(opts.axes),
    temps: Boolean(opts.temps),
    mesh: ['probe', 'saved', 'off'].includes(opts.mesh) ? opts.mesh : 'off',
    nozzleTarget: Math.round(Math.min(260, Math.max(150, Number(opts.nozzleTarget) || 200))),
    bedTarget: Math.round(Math.min(100, Math.max(40, Number(opts.bedTarget) || 60))),
    // Bed level only: optionally bring the bed to printing temperature before probing
    meshBedTemp: opts.meshBedTemp ? Math.round(Math.min(100, Math.max(40, Number(opts.meshBedTemp) || 60))) : 0
   };
   // Bambu Lab printers don't report positions or the bed mesh over LAN: heaters only
   if (getDriver?.(p)) {
    if (!options.temps) throw Error('Bambu Lab printers only support the heater test over LAN');
    options.axes = false; options.mesh = 'off';
   }
   if (!options.axes && !options.temps && options.mesh === 'off') throw Error('Choose at least one test');
   const steps = [
    { key: 'preflight', label: 'Printer ready', group: 'setup' },
    ...(options.axes ? [{ key: 'home', label: 'Homing X / Y / Z', group: 'axes' }, { key: 'travel', label: 'Axis travel', group: 'axes' }, { key: 'endstops', label: 'Endstops', group: 'axes' }] : []),
    ...(options.temps ? [{ key: 'temps', label: 'Heaters', group: 'temps' }] : []),
    ...(options.mesh !== 'off' ? [{ key: 'mesh', label: 'Bed level', group: 'mesh' }] : [])
   ].map(s => ({ ...s, status: 'pending', detail: '', metrics: null }));
   const job = { id: crypto.randomUUID(), printerId, printerName: p.name, startedAt: new Date().toISOString(), finishedAt: null, startedBy: user?.email || 'user', status: 'running', options, steps, live: null, verdict: null };
   active.set(printerId, job);
   void run(job);
   return job;
  },
  cancel(printerId) {
   const job = active.get(printerId);
   if (!job) return false;
   job.cancelRequested = true;
   return true;
  }
 };
}
