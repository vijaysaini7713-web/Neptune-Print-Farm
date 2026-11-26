// Bambu Lab printers over the local network.
// Bambu printers (X1, P1, A1, H2 series) speak MQTT over TLS on port 8883.
// Login: user "bblp", password = the printer's 8-character LAN Access Code.
// Status arrives on device/<serial>/report, commands go to device/<serial>/request.
// P1/A1 send only changed fields, so reports are merged into one state object.
// Newer firmware only lets third-party apps connect when the printer is in
// "LAN Only" mode with "Developer Mode" switched on.
import mqtt from 'mqtt';

export const BAMBU_PORT = 8883;
export const BAMBU_MODELS = {
 '3DPrinter-X1-Carbon': 'X1 Carbon', '3DPrinter-X1': 'X1', BL_P001: 'X1 Carbon', BL_P002: 'X1', C13: 'X1E',
 C11: 'P1P', C12: 'P1S', N1: 'A1 mini', N2S: 'A1', O1D: 'H2D', O1S: 'H2S', N7: 'P2S'
};
export const bambuModelName = code => BAMBU_MODELS[code] || code || '';

// Print error codes worth naming; anything else is shown as its code
const PRINT_ERRORS = {
 '0300400C': 'Print cancelled',
 '0300400D': 'Print resumed after a power loss',
 '07FF8011': 'External spool ran out of filament',
 '07008011': 'AMS filament ran out',
 '0C004022': 'First layer problem detected by the camera',
 '0C00C003': 'Spaghetti / failed print detected by the camera',
 '03008001': 'Paused by the user',
 '0500400E': 'Printing paused: front door / lid is open'
};
const hex8 = n => (Number(n) >>> 0).toString(16).toUpperCase().padStart(8, '0');
export const printErrorCode = n => (n ? hex8(n) : '');
export function describePrintError(n) {
 if (!n) return '';
 const c = hex8(n);
 return PRINT_ERRORS[c] || `Printer error ${c.slice(0, 4)}_${c.slice(4)}`;
}
export const isCancelCode = n => hex8(n) === '0300400C';
export const isRunoutCode = n => /^07(FF|00|01|02|03)8011$/.test(hex8(n));
// HMS (health management) code, e.g. HMS_0300_0100_0001_0007
export function hmsCode(h) {
 const a = hex8(h.attr), c = hex8(h.code);
 return `${a.slice(0, 4)}_${a.slice(4)}_${c.slice(0, 4)}_${c.slice(4)}`;
}
const HMS_SEVERITY = { 1: 'critical', 2: 'error', 3: 'warning', 4: 'info' };
export const hmsSeverity = h => HMS_SEVERITY[(Number(h.code) >>> 16) & 0xff] || 'warning';
export const hmsLink = code => 'https://wiki.bambulab.com/en/x1/troubleshooting/hmscode/' + code;

const SPEED = { 1: 0.5, 2: 1, 3: 1.24, 4: 1.66 }; // silent / standard / sport / ludicrous

export function createBambuManager({ onReport, log = () => {} } = {}) {
 const conns = new Map(); // printerId -> {client, key, state, ...}

 function keyOf(p) { return [p.host, p.serial, p.accessCode].join('|'); }

 function connect(p) {
  const c = {
   key: keyOf(p), state: {}, connected: false, error: null, lastMessageAt: 0, connectedAt: 0,
   authFailed: false, seq: 1
  };
  const client = mqtt.connect(`mqtts://${p.host}:${BAMBU_PORT}`, {
   username: 'bblp', password: String(p.accessCode || ''), clientId: 'neptune-farm-' + Math.random().toString(16).slice(2, 10),
   rejectUnauthorized: false, // the printer uses a self-signed certificate
   reconnectPeriod: 15000, connectTimeout: 10000, keepalive: 30, protocolVersion: 4
  });
  c.client = client;
  client.on('connect', () => {
   c.connected = true; c.error = null; c.authFailed = false; c.connectedAt = Date.now();
   client.subscribe(`device/${p.serial}/report`, err => {
    if (err) c.error = 'Subscribe failed: ' + err.message;
    else publish(c, p, { pushing: { command: 'pushall' } });
   });
  });
  client.on('message', (_topic, buf) => {
   let msg;
   try { msg = JSON.parse(buf.toString('utf8')); } catch { return; }
   c.lastMessageAt = Date.now();
   if (msg.print && typeof msg.print === 'object') {
    // gcode_line / pause acks also arrive here; keep only status fields
    const { command, sequence_id, ...rest } = msg.print;
    if (command === 'push_status' || !command) Object.assign(c.state, rest);
    if (command && command !== 'push_status') c.lastAck = { command, result: msg.print.result, reason: msg.print.reason, at: Date.now() };
   }
   if (msg.info?.module) c.modules = msg.info.module;
   onReport?.(p.id);
  });
  client.on('error', err => {
   const m = String(err?.message || err);
   c.error = /not authorized|bad user name or password|connack.*(4|5)/i.test(m) ? 'Wrong access code or serial number (printer refused the login)' : m;
   if (/not authorized|bad user/i.test(m)) c.authFailed = true;
  });
  client.on('close', () => { if (c.connected) log(`[Bambu] ${p.name}: connection closed`); c.connected = false; });
  client.on('offline', () => { c.connected = false; });
  // Ask for a full report now and then: P1/A1 only push deltas
  c.timer = setInterval(() => { if (c.connected) publish(c, p, { pushing: { command: 'pushall' } }); }, 5 * 60 * 1000);
  conns.set(p.id, c);
  return c;
 }

 function publish(c, p, payload) {
  const body = { ...payload };
  const inner = body.print || body.pushing || body.system;
  if (inner) inner.sequence_id = String(c.seq++);
  c.client.publish(`device/${p.serial}/request`, JSON.stringify(body));
 }

 function drop(id) {
  const c = conns.get(id);
  if (!c) return;
  clearInterval(c.timer);
  try { c.client.end(true); } catch {}
  conns.delete(id);
 }

 return {
  // Keep one connection per enabled Bambu printer; reconnect when its settings change
  sync(printers) {
   const want = new Map(printers.filter(p => p.type === 'bambu' && p.enabled && p.serial && p.accessCode).map(p => [p.id, p]));
   for (const id of [...conns.keys()]) if (!want.has(id) || conns.get(id).key !== keyOf(want.get(id))) drop(id);
   for (const p of want.values()) if (!conns.has(p.id)) connect(p);
  },
  get(id) { return conns.get(id) || null; },
  // Send a command; resolves once published (Bambu acks asynchronously, if at all)
  send(p, payload) {
   const c = conns.get(p.id);
   if (!c?.connected) throw Error('Not connected to the printer');
   publish(c, p, payload);
  },
  command(p, action, gcode) {
   if (action === 'pause') return this.send(p, { print: { command: 'pause' } });
   if (action === 'resume') return this.send(p, { print: { command: 'resume' } });
   if (action === 'cancel' || action === 'emergency_stop') return this.send(p, { print: { command: 'stop' } });
   if (action === 'cooldown') return this.gcode(p, 'M104 S0\nM140 S0\nM106 S0');
   if (action === 'home') return this.gcode(p, 'G28');
   if (action === 'gcode') return this.gcode(p, gcode);
   throw Error(`"${action}" is not available for Bambu Lab printers`);
  },
  gcode(p, script) {
   const text = String(script || '').trim();
   if (!text) throw Error('Empty G-code command');
   return this.send(p, { print: { command: 'gcode_line', param: text + '\n' } });
  },
  // Check an IP / serial / access code by logging in and waiting for a status report
  test({ host, serial, accessCode }, timeoutMs = 9000) {
   return new Promise(resolve => {
    let done = false;
    const finish = r => { if (done) return; done = true; clearTimeout(t); try { client.end(true); } catch {} resolve(r); };
    const client = mqtt.connect(`mqtts://${host}:${BAMBU_PORT}`, { username: 'bblp', password: String(accessCode || ''), clientId: 'neptune-farm-test-' + Date.now().toString(36), rejectUnauthorized: false, reconnectPeriod: 0, connectTimeout: timeoutMs - 500, protocolVersion: 4 });
    const t = setTimeout(() => finish({ ok: false, error: 'The printer did not answer. Check the IP, that LAN mode is on, and (on newer firmware) that Developer Mode is enabled.' }), timeoutMs);
    client.on('connect', () => {
     client.subscribe(`device/${serial}/report`, err => {
      if (err) return finish({ ok: false, error: 'Logged in, but could not subscribe: ' + err.message });
      client.publish(`device/${serial}/request`, JSON.stringify({ pushing: { sequence_id: '1', command: 'pushall' } }));
     });
    });
    client.on('message', (_t, buf) => {
     try { const m = JSON.parse(buf.toString()); if (m.print) finish({ ok: true, state: m.print }); } catch {}
    });
    client.on('error', err => {
     const m = String(err?.message || err);
     finish({ ok: false, error: /not authorized|bad user/i.test(m) ? 'Wrong access code: the printer refused the login. Read it again on the printer screen (Settings → LAN / WLAN).' : 'Could not connect: ' + m });
    });
   });
  },
  closeAll() { for (const id of [...conns.keys()]) drop(id); }
 };
}

// Turn the merged Bambu report into the same shape the dashboard uses for Klipper printers
export function normalizeBambu(p, c) {
 const s = c?.state || {};
 const stale = !c?.lastMessageAt || Date.now() - c.lastMessageAt > 3 * 60 * 1000;
 const base = { ...p, protocol: 'bambu', model: bambuModelName(p.model), updatedAt: new Date().toISOString() };
 if (!c || !c.connected || stale) {
  return { ...base, connected: false, status: 'offline', rawState: 'offline', error: c?.error || (c?.connected ? 'No status received from the printer' : 'Connecting to the printer…'), isShutdown: false };
 }
 const gs = String(s.gcode_state || 'IDLE').toUpperCase();
 const map = { RUNNING: 'printing', PREPARE: 'printing', SLICING: 'printing', PAUSE: 'paused', FINISH: 'completed', FAILED: 'cancelled', IDLE: 'idle', INIT: 'idle', OFFLINE: 'offline' };
 let status = map[gs] || 'idle';
 const err = Number(s.print_error) || 0;
 if (gs === 'FAILED' && err && !isCancelCode(err)) status = 'error';
 const runout = status === 'paused' && isRunoutCode(err);
 if (runout) status = 'runout';
 const progress = Math.max(0, Math.min(100, Number(s.mc_percent) || 0));
 const remainingTime = typeof s.mc_remaining_time === 'number' ? s.mc_remaining_time * 60 : null;
 const active = ['printing', 'paused', 'runout'].includes(status);
 const startSec = Number(s.gcode_start_time) || 0;
 const startedAt = startSec > 1e9 ? new Date(startSec * 1000).toISOString() : (c.jobStartedAt || null);
 const duration = startedAt ? Math.max(0, Math.round((Date.now() - Date.parse(startedAt)) / 1000)) : 0;
 const hms = Array.isArray(s.hms) ? s.hms.map(h => ({ code: hmsCode(h), severity: hmsSeverity(h) })) : [];
 const ams = Array.isArray(s.ams?.ams) ? s.ams.ams.map(u => ({
  id: Number(u.id), humidity: u.humidity, temp: u.temp,
  trays: (u.tray || []).map(t => ({ id: Number(t.id), type: t.tray_type || '', color: t.tray_color ? '#' + String(t.tray_color).slice(0, 6) : null, remain: typeof t.remain === 'number' && t.remain >= 0 ? t.remain : null }))
 })) : [];
 const errText = err && !isCancelCode(err) ? describePrintError(err) : '';
 return {
  ...base,
  connected: true,
  status,
  rawState: gs.toLowerCase(),
  isShutdown: false,
  shutdownReason: null,
  error: status === 'error' ? errText : null,
  pauseReason: status === 'paused' || status === 'runout' ? errText : '',
  printErrorCode: printErrorCode(err),
  file: s.subtask_name || (s.gcode_file ? String(s.gcode_file).split('/').pop() : ''),
  progress: status === 'completed' ? 100 : progress,
  duration,
  totalDuration: remainingTime != null && active ? duration + remainingTime : duration,
  remainingTime: active ? remainingTime : null,
  eta: active && remainingTime != null ? new Date(Date.now() + remainingTime * 1000).toISOString() : null,
  speedFactor: SPEED[s.spd_lvl] || 1,
  filamentUsed: 0,
  filamentTotal: null,
  layer: typeof s.layer_num === 'number' && s.layer_num > 0 ? s.layer_num : null,
  totalLayers: typeof s.total_layer_num === 'number' && s.total_layer_num > 0 ? s.total_layer_num : null,
  z: null,
  nozzle: typeof s.nozzle_temper === 'number' ? s.nozzle_temper : null,
  nozzleTarget: typeof s.nozzle_target_temper === 'number' ? s.nozzle_target_temper : null,
  bed: typeof s.bed_temper === 'number' ? s.bed_temper : null,
  bedTarget: typeof s.bed_target_temper === 'number' ? s.bed_target_temper : null,
  chamber: typeof s.chamber_temper === 'number' ? s.chamber_temper : null,
  filamentDetected: runout ? false : null,
  filamentRunout: runout,
  filamentSensors: [],
  wifiSignal: s.wifi_signal || null,
  hms,
  ams,
  startedAt,
  completedAt: status === 'completed' ? (c.completedAt || null) : null,
  idleSec: null, errorSec: null, pausedSec: null, jobHoldSec: null
 };
}
