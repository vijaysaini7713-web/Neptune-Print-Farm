// LAN printer discovery.
// Scans the farm host's own local subnets for Moonraker (Klipper) printers, the
// one printer API this app talks to. Each address is probed on the ports
// Moonraker is usually served on: 80 (nginx, Neptune 4 / Fluidd images) and 7125
// (plain Moonraker). Only read-only GET /printer/info and /server/info are sent.
import os from 'node:os';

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
  await pool(targets, CONCURRENCY, async ({ host, port }) => {
   const hit = await probeMoonraker(host, port);
   state.scanned++;
   if (!hit) return;
   // One entry per IP. Prefer port 80 (what Neptune printers and Fluidd use).
   const prev = byHost.get(host);
   if (!prev || (prev.port !== 80 && port === 80)) byHost.set(host, hit);
   state.found = [...byHost.values()].sort((a, b) => ipNum(a.host) - ipNum(b.host));
  });
  state = { ...state, status: 'done', finishedAt: new Date().toISOString() };
  onLog?.(`LAN scan finished: ${state.found.length} printer(s) found on ${subnets.map(s => s.prefix + '.0/24').join(', ')}`);
  return state;
 }

 return {
  get state() { return state; },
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
