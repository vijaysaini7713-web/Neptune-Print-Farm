// Troubleshooting / maintenance log.
// Collects warnings and errors from three places and keeps them in one
// persistent log the farm can work through:
//  1. A health check of every printer every few minutes (and on demand): console
//     errors/warnings, Klipper + Moonraker config warnings, connection state,
//     heaters, host throttling and free disk space.
//  2. The farm app itself: server console.warn / console.error, crashes, and
//     errors reported by the browser dashboard.
//  3. Other features (stress test results, printer alerts).
// Repeats of an open entry are folded into it (count + lastSeen) so a printer
// that stays offline doesn't flood the log.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { hmsLink, describePrintError, isCancelCode } from './bambu.js';

export const SEVERITIES = ['info', 'warning', 'error', 'critical'];
export const CATEGORIES = ['console', 'connection', 'temperature', 'firmware', 'storage', 'host', 'app', 'stress-test', 'alert'];
const MAX_ENTRIES = 3000;
export const CHECK_INTERVAL_MS = 5 * 60 * 1000;

// Console lines worth a maintenance entry. Harmless slicer/firmware noise is ignored.
const CONSOLE_PATTERNS = [
 { re: /Lost communication with MCU|Timer too close|Got EOF when reading|MCU '.*' shutdown|Rescheduled timer in the past/i, severity: 'critical', category: 'firmware', hint: 'Check the USB/board cable and the printer power supply.' },
 { re: /not heating at expected rate|thermal runaway|ADC out of range|Heater .* not heating/i, severity: 'critical', category: 'temperature', hint: 'Check the thermistor and heater wiring.' },
 { re: /TMC .*(error|reports|uv_cp|ot=1|otpw)|TMC.*GSTAT|drv_status/i, severity: 'error', category: 'firmware', hint: 'Stepper driver fault: check motor wiring and driver cooling.' },
 { re: /Move out of range|Must home axis first|Endstop .* still triggered|No trigger on .* after full movement/i, severity: 'error', category: 'console', hint: 'Check the endstops / homing and the slicer bed size.' },
 { re: /Probe triggered prior to movement|probe.*(failed|error)|Probe samples exceed/i, severity: 'error', category: 'console', hint: 'Clean the nozzle/probe and check the probe wiring.' },
 { re: /filament runout|Filament detection is triggered/i, severity: 'warning', category: 'console', hint: 'Load filament and check the runout sensor.' },
 { re: /^!!\s*/, severity: 'error', category: 'console' },
 { re: /\bwarning\b|\bdeprecated\b/i, severity: 'warning', category: 'console' }
];
const CONSOLE_IGNORE = /Unknown command:"(T0|SAVE_VARIABLE|RUN_SHELL_COMMAND|CLEAR_LAST_FILE)"|EXCLUDE_OBJECT_END .* does not match/i;
const LOW_DISK_BYTES = 500 * 1024 * 1024;

export function createMaintenance({ file, getPrinters, getCurrent, validHost, getBambu }) {
 let entries = [];
 try { entries = JSON.parse(fs.readFileSync(file, 'utf8')); if (!Array.isArray(entries)) entries = []; } catch {}
 let saveTimer = null;
 // New entries are saved within 1.5 s; repeat counts of an open entry can wait 30 s
 const persist = (delay = 1500) => {
  if (saveTimer && delay >= saveTimer.delay) return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
   saveTimer = null;
   try { fs.writeFileSync(file, JSON.stringify(entries, null, 1), { mode: 0o600 }); } catch {}
  }, delay);
  saveTimer.delay = delay;
 };
 const consoleSeen = new Map(); // printerId -> newest console time already checked
 let lastCheck = null, checking = null;

 function add({ printerId = 'system', printerName, severity = 'warning', category = 'app', message, hint = '', source = 'health-check' }) {
  if (!message) return null;
  if (!SEVERITIES.includes(severity)) severity = 'warning';
  if (!CATEGORIES.includes(category)) category = 'app';
  const msg = String(message).replace(/\s+/g, ' ').trim().slice(0, 500);
  const name = printerName || (printerId === 'system' ? 'Farm app' : getPrinters().find(p => p.id === printerId)?.name || printerId);
  const now = new Date().toISOString();
  // Fold repeats of an open entry with the same printer, category and message
  const key = printerId + '|' + category + '|' + msg.replace(/\d+(\.\d+)?/g, '#');
  const open = entries.find(e => !e.resolved && e.key === key);
  if (open) {
   open.count = (open.count || 1) + 1;
   open.lastSeen = now;
   if (SEVERITIES.indexOf(severity) > SEVERITIES.indexOf(open.severity)) open.severity = severity;
   open.message = msg;
   persist(30000);
   return open;
  }
  const entry = { id: crypto.randomUUID(), key, time: now, lastSeen: now, count: 1, printerId, printerName: name, severity, category, message: msg, hint: String(hint || '').slice(0, 300), source, resolved: false, resolvedAt: null, resolvedBy: null };
  entries.unshift(entry);
  if (entries.length > MAX_ENTRIES) entries = entries.slice(0, MAX_ENTRIES);
  persist();
  return entry;
 }

 // ---- Printer health check ----------------------------------------------------
 async function q(p, path, timeout = 5000) {
  const r = await fetch(`http://${p.host}:${p.port}${path}`, { signal: AbortSignal.timeout(timeout) });
  if (!r.ok) throw Error('HTTP ' + r.status);
  return (await r.json())?.result;
 }

 // Bambu Lab: connection, health (HMS) codes, print errors, Wi-Fi and firmware
 function checkBambu(p) {
  const base = { printerId: p.id, printerName: p.name };
  let found = 0;
  const flag = e => { if (add({ ...base, ...e })) found++; };
  const c = getBambu?.(p.id);
  if (!c || !c.connected) {
   flag({ severity: 'error', category: 'connection', message: `Not connected to the Bambu Lab printer at ${p.host}: ${c?.error || 'no connection yet'}`, hint: 'Check the printer is on and in LAN mode, Developer Mode is on (newer firmware), and the access code has not changed.' });
   return found;
  }
  const ageMin = (Date.now() - c.lastMessageAt) / 60000;
  if (ageMin > 3) flag({ severity: 'warning', category: 'connection', message: `No status from the printer for ${Math.round(ageMin)} min` });
  const s = c.state || {};
  for (const h of Array.isArray(s.hms) ? s.hms : []) {
   const a = (Number(h.attr) >>> 0).toString(16).toUpperCase().padStart(8, '0'), k = (Number(h.code) >>> 0).toString(16).toUpperCase().padStart(8, '0');
   const code = `${a.slice(0, 4)}_${a.slice(4)}_${k.slice(0, 4)}_${k.slice(4)}`;
   const sev = { 1: 'critical', 2: 'error', 3: 'warning', 4: 'info' }[(Number(h.code) >>> 16) & 0xff] || 'warning';
   flag({ severity: sev, category: 'firmware', message: `Bambu health alert HMS_${code}`, hint: 'Look the code up: ' + hmsLink(code) });
  }
  if (s.print_error && !isCancelCode(s.print_error)) flag({ severity: 'error', category: 'console', message: describePrintError(s.print_error) });
  const dbm = parseInt(String(s.wifi_signal || ''), 10);
  if (dbm && dbm < -75) flag({ severity: 'warning', category: 'connection', message: `Weak Wi-Fi signal on the printer (${dbm} dBm)`, hint: 'Move the router/access point closer or use a wired connection.' });
  if (s.upgrade_state?.new_version_state === 1) flag({ severity: 'info', category: 'firmware', message: 'A firmware update is available for this printer' });
  return found;
 }

 async function checkPrinter(p) {
  const base = { printerId: p.id, printerName: p.name };
  if (!p.enabled) return 0;
  if (p.type === 'bambu') return checkBambu(p);
  if (!validHost(p.host)) { add({ ...base, severity: 'error', category: 'connection', message: `Invalid IP/host "${p.host}" in printer settings`, hint: 'Fix the address in Printer settings.' }); return 1; }
  let found = 0;
  const flag = e => { if (add({ ...base, ...e })) found++; };
  const cur = getCurrent(p.id);

  // Connection
  let info;
  try {
   info = await q(p, '/printer/info', 5000);
  } catch (e) {
   const since = cur?.offlineSince ? Math.round((Date.now() - cur.offlineSince) / 60000) : null;
   flag({ severity: 'error', category: 'connection', message: `Cannot reach Moonraker at ${p.host}:${p.port}${since ? ` (offline ${since} min)` : ''}: ${e.message}`, hint: 'Check the printer is powered on and on the same network, and that the IP has not changed.' });
   return found;
  }
  if (info?.state && info.state !== 'ready') {
   flag({ severity: info.state === 'shutdown' || info.state === 'error' ? 'critical' : 'warning', category: 'firmware', message: `Klipper is "${info.state}": ${String(info.state_message || '').split('\n')[0].slice(0, 200)}`, hint: 'Read the message, fix the cause, then FIRMWARE_RESTART.' });
  }

  // Moonraker warnings and failed components
  try {
   const s = await q(p, '/server/info');
   for (const w of s?.warnings || []) flag({ severity: 'warning', category: 'firmware', message: 'Moonraker: ' + w });
   for (const c of s?.failed_components || []) flag({ severity: 'warning', category: 'firmware', message: `Moonraker component failed to load: ${c}` });
  } catch {}

  // Klipper config warnings, heaters, MCU and host stats
  try {
   const st = (await q(p, '/printer/objects/query?configfile=warnings&extruder&heater_bed&print_stats=state&system_stats'))?.status || {};
   for (const w of st.configfile?.warnings || []) flag({ severity: 'warning', category: 'firmware', message: 'Klipper config: ' + (w.message || JSON.stringify(w)), hint: 'Update printer.cfg to remove deprecated options.' });
   const printing = st.print_stats?.state === 'printing';
   for (const [label, h] of [['Nozzle', st.extruder], ['Bed', st.heater_bed]]) {
    if (!h || typeof h.temperature !== 'number') continue;
    if (h.temperature < -10 || h.temperature > 320) flag({ severity: 'critical', category: 'temperature', message: `${label} thermistor reads ${h.temperature.toFixed(1)}°C — likely a broken or loose sensor`, hint: 'Check the thermistor cable.' });
    else if (printing && h.target > 0 && Math.abs(h.temperature - h.target) > 10) flag({ severity: 'warning', category: 'temperature', message: `${label} is ${h.temperature.toFixed(1)}°C while printing, target ${h.target}°C (off by ${Math.abs(h.temperature - h.target).toFixed(1)}°C)`, hint: 'Check for a draft, a failing heater or a loose thermistor.' });
    else if (!printing && h.target === 0 && h.temperature > 60 && label === 'Nozzle' && cur?.status === 'idle') flag({ severity: 'info', category: 'temperature', message: `Nozzle still ${h.temperature.toFixed(0)}°C with the heater off` });
   }
   const load = st.system_stats?.sysload;
   if (typeof load === 'number' && load > 3) flag({ severity: 'warning', category: 'host', message: `Printer host CPU load is high (${load.toFixed(2)})`, hint: 'Too many webcams/plugins can cause "Timer too close" errors.' });
  } catch {}

  // Host throttling (under-voltage / overheating) and memory
  try {
   const ps = await q(p, '/machine/proc_stats');
   const flags = ps?.throttled_state?.flags || [];
   if (flags.length) flag({ severity: 'error', category: 'host', message: 'Printer host is throttled: ' + flags.join(', '), hint: 'Under-voltage or overheating — check the power supply and board cooling.' });
   if (typeof ps?.cpu_temp === 'number' && ps.cpu_temp > 80) flag({ severity: 'warning', category: 'host', message: `Printer host CPU is ${ps.cpu_temp.toFixed(0)}°C`, hint: 'Check the mainboard fan.' });
  } catch {}

  // Free disk space on the printer
  try {
   const d = await q(p, '/server/files/directory?path=gcodes&extended=false');
   const free = d?.disk_usage?.free;
   if (typeof free === 'number' && free < LOW_DISK_BYTES) flag({ severity: 'warning', category: 'storage', message: `Only ${(free / 1048576).toFixed(0)} MB free on the printer`, hint: 'Delete old G-code files and logs.' });
  } catch {}

  // New console lines since the last check
  try {
   const store = (await q(p, '/server/gcode_store?count=200'))?.gcode_store || [];
   const seen = consoleSeen.get(p.id);
   const newest = Math.max(0, ...store.map(e => e.time || 0));
   consoleSeen.set(p.id, Math.max(newest, seen || 0));
   for (const e of store) {
    if (e.type === 'command' || (seen != null && !(e.time > seen))) continue;
    // First check after start-up: only look at the last hour
    if (seen == null && e.time && Date.now() / 1000 - e.time > 3600) continue;
    const line = String(e.message || '').trim();
    if (!line || CONSOLE_IGNORE.test(line)) continue;
    const rule = CONSOLE_PATTERNS.find(r => r.re.test(line));
    if (!rule) continue;
    flag({ severity: rule.severity, category: rule.category, message: 'Console: ' + line.replace(/^(\/\/|!!)\s*/, '').slice(0, 300), hint: rule.hint });
   }
  } catch {}
  return found;
 }

 async function runCheck(trigger = 'scheduled') {
  if (checking) return checking;
  checking = (async () => {
   const started = Date.now();
   const printers = getPrinters().filter(p => p.enabled);
   const results = await Promise.all(printers.map(p => checkPrinter(p).catch(e => { add({ printerId: p.id, severity: 'warning', category: 'app', message: `Health check failed: ${e.message}` }); return 1; })));
   // The farm host itself
   const mem = process.memoryUsage().rss;
   if (mem > 800 * 1048576) add({ severity: 'warning', category: 'host', message: `Farm server is using ${(mem / 1048576).toFixed(0)} MB of memory`, hint: 'Restart the farm server if this keeps growing.' });
   lastCheck = { at: new Date().toISOString(), trigger, printers: printers.length, issues: results.reduce((a, b) => a + b, 0), ms: Date.now() - started };
   return lastCheck;
  })().finally(() => { checking = null; });
  return checking;
 }

 // ---- App runtime warnings -----------------------------------------------------
 // Wrap console.warn/error once so every server warning also lands in the log.
 function captureConsole() {
  const fmt = args => args.map(a => a instanceof Error ? a.message : typeof a === 'string' ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })()).join(' ');
  for (const [level, severity] of [['warn', 'warning'], ['error', 'error']]) {
   const orig = console[level].bind(console);
   console[level] = (...args) => {
    orig(...args);
    try {
     const text = fmt(args);
     // Printer poll failures belong to that printer, as a connection entry
     const scan = /^\[Scan Error\] (.+?) \((.+?)\): (.*)$/.exec(text);
     if (scan) {
      const p = getPrinters().find(x => x.name === scan[1]);
      add({ printerId: p?.id || 'system', printerName: scan[1], severity: 'warning', category: 'connection', message: `Status poll failed: ${scan[3]}`, source: 'server' });
      return;
     }
     add({ severity: /Uncaught|Unhandled/.test(text) ? 'critical' : severity, category: 'app', message: text, source: 'server' });
    } catch {}
   };
  }
 }

 function start() {
  captureConsole();
  setTimeout(() => void runCheck('startup'), 20000);
  setInterval(() => void runCheck('scheduled'), CHECK_INTERVAL_MS);
 }

 return {
  add,
  runCheck,
  start,
  get entries() { return entries; },
  get lastCheck() { return lastCheck; },
  get checking() { return Boolean(checking); },
  update(ids, changes, user) {
   const set = new Set(ids);
   let n = 0;
   for (const e of entries) {
    if (!set.has(e.id)) continue;
    if (typeof changes.resolved === 'boolean') {
     e.resolved = changes.resolved;
     e.resolvedAt = changes.resolved ? new Date().toISOString() : null;
     e.resolvedBy = changes.resolved ? (user?.email || user?.name || 'user') : null;
    }
    n++;
   }
   persist();
   return n;
  },
  remove(predicate) {
   const before = entries.length;
   entries = entries.filter(e => !predicate(e));
   persist();
   return before - entries.length;
  },
  nextCheckAt() {
   return lastCheck ? new Date(Date.parse(lastCheck.at) + CHECK_INTERVAL_MS).toISOString() : null;
  }
 };
}
