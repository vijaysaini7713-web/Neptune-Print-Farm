// LAN printer discovery.
// Klipper: scans the farm host's own local subnets for Moonraker on ports 80
// (nginx, Neptune 4 / Fluidd images) and 7125 (plain Moonraker). Only read-only
// GET /printer/info and /server/info are sent.
// Bambu Lab: printers announce themselves with SSDP on UDP port 2021 (serial,
// model, name). A passive listener collects those; the sweep also checks TCP
// port 8883 (Bambu's MQTT port) so printers that stay quiet still show up.
import os from 'node:os';
import dgram from 'node:dgram';
import net from 'node:net';
import { bambuModelName } from './bambu.js';

const PORTS = [80, 7125];
const PROBE_TIMEOUT_MS = 1500;
const CONCURRENCY = 96;
const CACHE_MS = 2 * 60 * 1000;

const isPrivateV4 = ip => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);

// The /24 around each private IPv4 interface. Bigger subnets are capped to the
// host's own /24 so one scan stays a few hundred requests.
export function localSubnets() {
 const out = new Map();
 for (const [name, list] of Object.entries(os.networkInterfaces())) {
  for (const net of list || []) {
   if (net.family !== 'IPv4' || net.internal || !isPrivateV4(net.address)) continue;
   // Skip virtual adapters that are never the printer network
   if (/vEthernet|VirtualBox|VMware|WSL|Hyper-V|docker|Loopback|Tailscale|ZeroTier/i.test(name)) continue;
   const prefix = net.address.split('.').slice(0, 3).join('.');
   if (!out.has(prefix)) out.set(prefix, { prefix, interface: name, hostIp: net.address });
  }
 }
 return [...out.values()];
}

async function getJson(url, timeout = PROBE_TIMEOUT_MS) {
 const r = await fetch(url, { signal: AbortSignal.timeout(timeout) });
 if (!r.ok) throw Error('HTTP ' + r.status);
 return r.json();
}

// Ask one host:port whether it is a Moonraker printer. Returns null if not.
export async function probeMoonraker(host, port, timeout = PROBE_TIMEOUT_MS) {
 const base = `http://${host}:${port}`;
 let info;
 try {
  info = (await getJson(base + '/printer/info', timeout))?.result;
 } catch {
  return null;
 }
 // Moonraker answers /printer/info with a Klipper state; anything else is not a printer
 if (!info || (typeof info.state !== 'string' && typeof info.hostname !== 'string')) return null;
 let server = null;
 try { server = (await getJson(base + '/server/info', timeout))?.result || null; } catch {}
 let model = '';
 try {
  const q = (await getJson(base + '/printer/objects/query?print_stats=state&toolhead=axis_maximum', timeout))?.result?.status;
  const max = q?.toolhead?.axis_maximum;
  if (Array.isArray(max) && max[0] > 0) model = `${Math.round(max[0])}×${Math.round(max[1])}×${Math.round(max[2])} mm`;
 } catch {}
 return {
  host,
  port,
  protocol: 'moonraker',
  hostname: info.hostname || '',
  state: info.state || 'unknown',
  stateMessage: String(info.state_message || '').split('\n')[0].slice(0, 160),
  klipperVersion: info.software_version || '',
  moonrakerVersion: server?.moonraker_version || '',
  buildVolume: model,
  seenAt: new Date().toISOString()
 };
}

// Is a TCP port open? (used for Bambu's MQTT port 8883)
function portOpen(host, port, timeout = 1200) {
 return new Promise(resolve => {
  const sock = net.connect({ host, port });
  const done = ok => { sock.destroy(); resolve(ok); };
  sock.setTimeout(timeout, () => done(false));
  sock.once('connect', () => done(true));
  sock.once('error', () => done(false));
 });
}

// Parse a Bambu SSDP NOTIFY / response into {host, serial, model, name}
function parseBambuSsdp(text, from) {
 if (!/bambu/i.test(text)) return null;
 const h = {};
 for (const line of text.split(/\r?\n/)) { const i = line.indexOf(':'); if (i > 0) h[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim(); }
 const host = (h.location || from || '').replace(/^https?:\/\//, '').split(/[:/]/)[0];
 if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return null;
 return { host, serial: (h.usn || '').replace(/^uuid:/i, '').split('::')[0].toUpperCase(), modelCode: h['devmodel.bambu.com'] || '', name: h['devname.bambu.com'] || '', connect: h['devconnect.bambu.com'] || '', bind: h['devbind.bambu.com'] || '', version: h['devversion.bambu.com'] || '' };
}

async function pool(items, limit, fn) {
 let i = 0;
 const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
  while (i < items.length) { const item = items[i++]; await fn(item); }
 });
 await Promise.all(workers);
}

export function createDiscovery({ onLog } = {}) {
 let state = { status: 'idle', startedAt: null, finishedAt: null, scanned: 0, total: 0, subnets: [], found: [], error: null };
 let running = null;
 const ssdpSeen = new Map(); // host -> Bambu announcement
 let ssdpSock = null;

 // Listen for Bambu SSDP announcements in the background (UDP 2021)
 function startPassive() {
  if (ssdpSock) return;
  try {
   const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
   sock.on('message', (buf, rinfo) => {
    const d = parseBambuSsdp(buf.toString('utf8'), rinfo.address);
    if (d) ssdpSeen.set(d.host, { ...d, seenAt: Date.now() });
   });
   sock.on('error', () => { try { sock.close(); } catch {} ssdpSock = null; });
   sock.bind(2021, () => {
    try { sock.setBroadcast(true); } catch {}
    for (const s of localSubnets()) { try { sock.addMembership('239.255.255.250', s.hostIp); } catch {} }
   });
   ssdpSock = sock;
  } catch {}
 }
 // Ask Bambu printers to announce themselves now
 function ssdpSearch() {
  if (!ssdpSock) return;
  const msg = Buffer.from('M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 3\r\nST: urn:bambulab-com:device:3dprinter:1\r\n\r\n');
  for (const [addr, port] of [['239.255.255.250', 1990], ['239.255.255.250', 2021], ['255.255.255.255', 2021]]) {
   try { ssdpSock.send(msg, port, addr); } catch {}
  }
 }
 function bambuEntry(host, d) {
  return { host, port: 8883, protocol: 'bambu', hostname: d?.name || '', serial: d?.serial || '', model: bambuModelName(d?.modelCode) || '', modelCode: d?.modelCode || '',
   state: d ? (/lan/i.test(d.connect) ? 'LAN mode' : d.connect ? 'Cloud mode' : 'found') : 'port 8883 open', klipperVersion: '', moonrakerVersion: '', buildVolume: '', firmware: d?.version || '', seenAt: new Date().toISOString() };
 }

 async function run() {
  const subnets = localSubnets();
  const targets = [];
  for (const s of subnets) for (let n = 1; n <= 254; n++) {
   const host = `${s.prefix}.${n}`;
   for (const port of PORTS) targets.push({ host, port });
  }
  state = { status: 'scanning', startedAt: new Date().toISOString(), finishedAt: null, scanned: 0, total: targets.length, subnets, found: [], error: null };
  if (!subnets.length) {
   state = { ...state, status: 'done', finishedAt: new Date().toISOString(), error: 'No local network found on the farm host. Connect it to the printers’ Wi-Fi/LAN, or add a printer by IP.' };
   return state;
  }
  const byHost = new Map();
  startPassive();
  ssdpSearch();
  const publish = () => { state.found = [...byHost.values()].sort((a, b) => ipNum(a.host) - ipNum(b.host)); };
  const addBambu = (host, d) => { if (!byHost.has(host) || (d && !byHost.get(host).serial)) { byHost.set(host, bambuEntry(host, d)); publish(); } };
  for (const [host, d] of ssdpSeen) if (Date.now() - d.seenAt < 15 * 60 * 1000) addBambu(host, d);
  // Bambu MQTT port on every address of the subnets
  const bambuHosts = [...new Set(targets.map(t => t.host))];
  state.total += bambuHosts.length;
  const bambuSweep = pool(bambuHosts, CONCURRENCY, async host => {
   const open = await portOpen(host, 8883);
   state.scanned++;
   if (open && !byHost.has(host)) addBambu(host, ssdpSeen.get(host));
  });
  await pool(targets, CONCURRENCY, async ({ host, port }) => {
   const hit = await probeMoonraker(host, port);
   state.scanned++;
   if (!hit) return;
   // One entry per IP. Prefer port 80 (what Neptune printers and Fluidd use).
   const prev = byHost.get(host);
   if (!prev || (prev.port !== 80 && port === 80)) byHost.set(host, hit);
   publish();
  });
  await bambuSweep;
  // Late SSDP answers
  ssdpSearch();
  await new Promise(r => setTimeout(r, 2500));
  for (const [host, d] of ssdpSeen) if (Date.now() - d.seenAt < 15 * 60 * 1000) addBambu(host, d);
  state = { ...state, status: 'done', finishedAt: new Date().toISOString() };
  onLog?.(`LAN scan finished: ${state.found.length} printer(s) found on ${subnets.map(s => s.prefix + '.0/24').join(', ')}`);
  return state;
 }

 return {
  get state() { return state; },
  startPassive,
  // Start a scan unless one is running, or a recent one can be reused.
  scan({ force = false } = {}) {
   if (running) return running;
   const fresh = state.status === 'done' && state.finishedAt && Date.now() - Date.parse(state.finishedAt) < CACHE_MS;
   if (fresh && !force) return Promise.resolve(state);
   running = run().catch(e => { state = { ...state, status: 'done', error: e.message, finishedAt: new Date().toISOString() }; return state; })
    .finally(() => { running = null; });
   return running;
  }
 };
}

const ipNum = ip => ip.split('.').reduce((n, p) => n * 256 + Number(p), 0);
