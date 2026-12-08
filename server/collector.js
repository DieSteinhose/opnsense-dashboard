import { EventEmitter } from 'node:events';
import { CidrSet, isPublic, ipFamily } from './ip.js';

const LIVE_POINTS = 300; // 10 minutes at 2 s
const NAME_TTL_MS = 3600 * 1000; // re-resolve client names hourly
const NAME_MISS_MS = 30 * 60 * 1000; // retry unresolvable addresses after 30 min
const LEASE_SOURCES = ['dnsmasq', 'kea4', 'kea6', 'isc4', 'isc6'];
const SKIP_IFACES = /^(lo\d*|enc\d*|pfsync\d*|pflog\d*)$/i;

// Polls OPNsense, turns cumulative counters into deltas and rates, classifies
// connections and writes hourly aggregates to the store.
export class Collector extends EventEmitter {
  constructor({ client, store, classifier, dns, config, log = console }) {
    super();
    Object.assign(this, { client, store, classifier, dns, config, log });
    this.ifaces = new Map(); // key -> {key, name, wan, rxBps, txBps, last}
    this.live = []; // [{ts, rx, tx, ifaces: {key: [rx, tx]}}]  (bits per second, WAN aggregated in rx/tx)
    this.localNets = new CidrSet(config.localNets);
    this.ownAddrs = new Set();
    this.clients = new Map(); // ip -> {ip, mac, hostname, vendor, iface}
    this.macs = new Map(); // mac -> {hostname, vendor}; lets IPv4 and IPv6 of one device count as one client
    this.names = new Map(); // ip -> {name, source: 'lease'|'rdns'|null, ts}; client names not known from ARP
    this.seenClients = new Set(); // client IPs that ever showed traffic, candidates for name lookups
    this.leaseSources = new Map(); // lease source -> timestamp until which it is considered unavailable
    this.stateMemo = new Map(); // state id -> [bytes0, bytes1]
    this.statesPrimed = false;
    this.pending = new Map(); // flow aggregation buffer
    this.liveFlows = { ts: 0, services: [], clients: [], categories: [], dests: [] };
    this.topTalkers = { ts: 0, clients: [] };
    this.status = { gateways: [], system: {}, info: {}, states: 0, statesLimit: null };
    this.gwIfaces = new Map(); // gateway name -> interface key, from the gateway configuration
    this.health = {}; // endpoint -> {ok, error, ts}
    this.timers = [];
  }

  async start() {
    await this.safe('meta', () => this.pollMeta());
    // clients from the stored history get names too, not only the ones active right now
    for (const key of this.store.clientKeys(Math.floor(Date.now() / 1000) - 30 * 86400)) {
      if (ipFamily(key)) this.seenClients.add(key);
    }
    this.every(this.config.intervals.meta, 'meta', () => this.pollMeta());
    this.every(this.config.intervals.traffic, 'traffic', () => this.pollTraffic());
    this.every(this.config.intervals.status, 'status', () => this.pollStatus());
    this.every(this.config.intervals.dns, 'dns', () => this.pollDns());
    this.every(this.config.intervals.states, 'states', () => this.pollStates());
    this.every(this.config.intervals.top, 'top', () => this.pollTop());
    this.every(60000, 'flush', () => this.flush());
    this.every(60000, 'names', () => this.resolveNames());
    this.every(3600000, 'prune', () => this.store.prune(this.config.retention));
  }

  stop() {
    this.timers.forEach(clearInterval);
    this.flush();
  }

  every(ms, name, fn) {
    let running = false;
    const run = async () => {
      if (running) return;
      running = true;
      await this.safe(name, fn);
      running = false;
    };
    run();
    this.timers.push(setInterval(run, ms));
  }

  async safe(name, fn) {
    try {
      await fn();
      this.health[name] = { ok: true, ts: Date.now() };
    } catch (err) {
      const prev = this.health[name];
      if (!prev || prev.ok || prev.error !== err.message) this.log.warn(`[collector] ${name}: ${err.message}`);
      this.health[name] = { ok: false, error: err.message, ts: Date.now() };
    }
  }

  isLocal(ip) {
    return this.ownAddrs.has(ip) || this.localNets.has(ip) || (ipFamily(ip) !== 0 && !isPublic(ip));
  }

  // --- interface metadata, local networks, ARP --------------------------------
  async pollMeta() {
    const [cfg, arp, info, ndp, gwc] = await Promise.allSettled([
      this.client.interfaceConfig(),
      this.client.arp(),
      this.client.systemInformation(),
      this.client.ndp(),
      this.client.gatewayConfig(),
    ]);
    // optional: without it gateways are matched to interfaces by name (see gatewayIface)
    if (gwc.status === 'fulfilled') {
      for (const r of gwc.value?.rows || []) if (r?.name && r.interface) this.gwIfaces.set(String(r.name), String(r.interface));
    }
    if (cfg.status === 'fulfilled' && cfg.value && typeof cfg.value === 'object') {
      for (const dev of Object.values(cfg.value)) {
        for (const a of [...(dev?.ipv4 || []), ...(dev?.ipv6 || [])]) {
          const addr = String(a.ipaddr || '').split('%')[0];
          if (!addr || ipFamily(addr) === 0) continue;
          this.ownAddrs.add(addr);
          const isLL = a['link-local'] || /^fe80:/i.test(addr);
          if (isLL || !a.subnetbits) continue;
          // private LAN prefixes, plus delegated IPv6 GUA prefixes (/48../64) which LAN clients use directly
          const bits = Number(a.subnetbits);
          if (!isPublic(addr) || (ipFamily(addr) === 6 && bits >= 48 && bits <= 64)) this.localNets.add(`${addr}/${bits}`);
        }
      }
    }
    for (const res of [arp, ndp]) {
      if (res.status !== 'fulfilled') continue;
      const rows = Array.isArray(res.value) ? res.value : res.value?.rows || [];
      for (const r of rows) {
        if (!r.ip) continue;
        const ip = String(r.ip).split('%')[0];
        const mac = String(r.mac || '').toLowerCase();
        const prev = this.clients.get(ip) || {};
        const entry = {
          ip,
          mac: mac || prev.mac || '',
          hostname: r.hostname || prev.hostname || '',
          vendor: r.manufacturer || prev.vendor || '',
          iface: r.intf_description || r.intf || prev.iface || '',
        };
        this.clients.set(ip, entry);
        if (entry.mac) {
          const m = this.macs.get(entry.mac) || {};
          this.macs.set(entry.mac, { hostname: entry.hostname || m.hostname || '', vendor: entry.vendor || m.vendor || '' });
        }
      }
    }
    if (info.status === 'fulfilled' && info.value) this.status.info = info.value;
    if (cfg.status === 'rejected' && arp.status === 'rejected') throw cfg.reason;
  }

  // which interface a gateway belongs to, so multi-WAN setups can show latency per WAN
  gatewayIface(name) {
    const known = this.gwIfaces.get(name);
    if (known) return known;
    // dynamic gateways are named after the interface description: "WAN2_DHCP", "WAN_PPPOE6", "LTE_GW"
    const norm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]+/g, '_');
    const full = norm(name);
    const prefix = full.replace(/_[A-Z0-9]+$/, '');
    for (const want of [full, prefix]) {
      for (const i of this.ifaces.values()) if (norm(i.name) === want || norm(i.key) === want) return i.key;
    }
    return null;
  }

  clientInfo(ip) {
    const c = this.clients.get(ip);
    const m = c?.mac ? this.macs.get(c.mac) : null;
    const name = c?.hostname || m?.hostname || this.names.get(ip)?.name || '';
    return { ip, key: c?.mac || ip, name, mac: c?.mac || '', vendor: c?.vendor || m?.vendor || '' };
  }

  // --- client names: DHCP leases first, reverse DNS (via OPNsense) second -----
  // a client seen for the first time gets its name a few seconds later, not with the next minute tick
  noteClient(ip) {
    if (this.seenClients.has(ip)) return;
    this.seenClients.add(ip);
    if (this.nameTimer) return;
    this.nameTimer = setTimeout(() => {
      this.nameTimer = null;
      this.safe('names', () => this.resolveNames());
    }, 3000);
    this.nameTimer.unref?.();
  }

  async resolveNames() {
    await this.ingestLeases();
    const now = Date.now();
    const todo = [...this.seenClients].filter((ip) => {
      if (this.clientInfo(ip).name && !this.names.has(ip)) return false; // ARP already knows it
      const n = this.names.get(ip);
      if (!n) return true;
      if (n.source === 'lease') return false;
      return now - n.ts > (n.name ? NAME_TTL_MS : NAME_MISS_MS);
    });
    for (let i = 0; i < todo.length; i += 50) {
      const batch = todo.slice(i, i + 50);
      let res;
      try {
        res = await this.client.reverseLookup(batch);
      } catch (err) {
        if (err.status === 403) throw new Error('reverse DNS needs the privilege "Diagnostics: Network Insight" (HTTP 403)');
        throw err;
      }
      for (const ip of batch) {
        const name = this.shortName(res?.[ip], ip);
        if (name) this.learnName(ip, name, 'rdns');
        // keep a name learned elsewhere, only remember the miss for the retry timer
        else this.names.set(ip, { ...(this.names.get(ip) || { name: '', source: null }), ts: now });
      }
    }
  }

  learnName(ip, raw, source) {
    const name = this.shortName(raw, ip);
    if (!name) return;
    if (source !== 'lease' && this.names.get(ip)?.source === 'lease') return; // the device's own DHCP name wins
    this.names.set(ip, { name, source, ts: Date.now() });
  }

  async ingestLeases() {
    const now = Date.now();
    for (const source of LEASE_SOURCES) {
      if ((this.leaseSources.get(source) || 0) > now) continue;
      let res;
      try {
        res = await this.client.leases(source);
      } catch {
        // not installed (404) or no privilege (403): ask again in an hour
        this.leaseSources.set(source, now + 3600 * 1000);
        continue;
      }
      for (const r of res?.rows || []) {
        const ip = String(r.address || r.ip || '').split('%')[0];
        const name = this.shortName(r.hostname, ip);
        if (!ip || !name) continue;
        this.learnName(ip, name, 'lease');
        const mac = String(r.hwaddr || r.mac || '').toLowerCase();
        if (mac) {
          const m = this.macs.get(mac) || { hostname: '', vendor: '' };
          if (!m.hostname) this.macs.set(mac, { ...m, hostname: name });
        }
      }
    }
  }

  // "gaming-pc.home.arpa." -> "gaming-pc" when it is the firewall's own domain
  shortName(name, ip) {
    if (!name || typeof name !== 'string') return '';
    let n = name.trim().replace(/\.$/, '');
    if (!n || n === ip) return '';
    const domain = String(this.status.info?.name || '').split('.').slice(1).join('.');
    if (domain && n.toLowerCase().endsWith('.' + domain.toLowerCase())) n = n.slice(0, -(domain.length + 1));
    return n;
  }

  // breakdown keys are MAC addresses where known, IPs otherwise
  clientByKey(key) {
    const m = this.macs.get(key);
    if (!m) return this.clientInfo(key);
    let name = m.hostname;
    // no hostname for the MAC itself: use a resolved name of any of its addresses
    for (const c of this.clients.values()) {
      if (name) break;
      if (c.mac === key) name = this.names.get(c.ip)?.name || '';
    }
    return { name, vendor: m.vendor };
  }

  // --- interface counters -> realtime rates + minute/hour totals -------------
  async pollTraffic() {
    const res = await this.client.interfaceTraffic();
    const now = Date.now();
    const ts = Math.floor(now / 1000);
    const point = { ts: now, rx: 0, tx: 0, ifaces: {} };
    const writes = [];
    for (const [key, it] of Object.entries(res?.interfaces || {})) {
      if (SKIP_IFACES.test(key)) continue;
      const rxB = Number(it['bytes received']);
      const txB = Number(it['bytes transmitted']);
      if (!Number.isFinite(rxB) || !Number.isFinite(txB)) continue;
      let entry = this.ifaces.get(key);
      if (!entry) {
        entry = { key, name: it.name || key, wan: false, rxBps: 0, txBps: 0, last: null };
        this.ifaces.set(key, entry);
      }
      entry.name = it.name || key;
      if (entry.last) {
        const dt = (now - entry.last.ts) / 1000;
        const dRx = rxB - entry.last.rx;
        const dTx = txB - entry.last.tx;
        if (dt > 0 && dRx >= 0 && dTx >= 0) {
          entry.rxBps = (dRx * 8) / dt;
          entry.txBps = (dTx * 8) / dt;
          writes.push([key, dRx, dTx]);
          point.ifaces[key] = [entry.rxBps, entry.txBps];
        }
      }
      entry.last = { ts: now, rx: rxB, tx: txB };
    }
    this.resolveWan();
    for (const [key, [rx, tx]] of Object.entries(point.ifaces)) {
      if (!this.ifaces.get(key)?.wan) continue;
      point.rx += rx;
      point.tx += tx;
    }
    if (writes.length) {
      this.store.tx(() => writes.forEach(([k, rx, tx]) => this.store.addTraffic(ts, k, rx, tx)));
      this.live.push(point);
      if (this.live.length > LIVE_POINTS) this.live.shift();
      this.emit('tick', point);
    }
  }

  // WAN_INTERFACES takes interface keys (wan, opt7) or descriptions (WAN5G, "WAN 5G");
  // a key match wins, descriptions are compared without case, spaces and punctuation
  resolveWan() {
    const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const wan = new Set();
    const unmatched = [];
    for (const want of this.config.wanInterfaces) {
      if (this.ifaces.has(want)) {
        wan.add(want);
        continue;
      }
      const hits = [...this.ifaces.values()].filter((i) => norm(i.name) === norm(want) || norm(i.key) === norm(want));
      hits.forEach((i) => wan.add(i.key));
      if (!hits.length) unmatched.push(want);
    }
    for (const i of this.ifaces.values()) i.wan = wan.has(i.key);
    if (unmatched.length && this.ifaces.size) {
      const known = [...this.ifaces.values()].map((i) => (norm(i.name) === norm(i.key) ? i.key : `${i.key} (${i.name})`)).join(', ');
      const error = `WAN_INTERFACES: ${unmatched.join(', ')} not found, interfaces: ${known}`;
      if (this.health.wanConfig?.error !== error) this.log.warn(`[collector] ${error}`);
      this.health.wanConfig = { ok: false, error, ts: Date.now() };
    } else delete this.health.wanConfig;
  }

  // --- pf states -> per service / client / network / destination ------------
  async pollStates() {
    const res = await this.client.states(this.config.maxStates);
    const rows = res?.rows || [];
    this.status.states = Number(res?.total ?? rows.length);
    const now = Date.now();
    const hour = Math.floor(now / 1000 / 3600) * 3600;
    const seen = new Set();
    const agg = { service: new Map(), category: new Map(), client: new Map(), asn: new Map(), country: new Map(), dest: new Map() };

    for (const s of rows) {
      if (s.direction !== 'in' || !s.id || !Array.isArray(s.bytes)) continue;
      seen.add(s.id);
      const b0 = Number(s.bytes[0]) || 0;
      const b1 = Number(s.bytes[1]) || 0;
      const prev = this.stateMemo.get(s.id);
      this.stateMemo.set(s.id, [b0, b1]);
      if (!this.statesPrimed) continue; // first poll only establishes the baseline
      const d0 = prev ? b0 - prev[0] : b0;
      const d1 = prev ? b1 - prev[1] : b1;
      if (d0 <= 0 && d1 <= 0) continue;

      const srcLocal = this.isLocal(s.src_addr);
      const dstLocal = this.isLocal(s.dst_addr);
      let client, remote, rport, up, down;
      if (srcLocal && !dstLocal) {
        [client, remote, rport, up, down] = [s.src_addr, s.dst_addr, s.dst_port, d0, d1];
      } else if (!srcLocal && dstLocal) {
        // inbound (port forward): first counter is what the remote sent us
        // the service is identified by our local port (e.g. 22 for an SSH port forward)
        [client, remote, rport, up, down] = [s.dst_addr, s.src_addr, s.dst_port, d1, d0];
      } else continue; // LAN <-> LAN or transit

      const { service, domain, network } = this.classifier.classify(remote, rport, s.proto);
      const cat = this.classifier.category(service.category);
      add(agg.service, service.id, service.name, { category: cat.id }, down, up);
      add(agg.category, cat.id, cat.label, null, down, up);
      this.noteClient(client);
      const ci = this.clientInfo(client);
      add(agg.client, ci.key, ci.name || null, { ip: client, mac: ci.mac, vendor: ci.vendor }, down, up);
      if (network) {
        add(agg.asn, String(network.asn), network.name, { country: network.country }, down, up);
        if (network.country) add(agg.country, network.country, network.country, null, down, up);
      }
      const destKey = domain ? baseDomain(domain) : remote;
      add(agg.dest, destKey, domain ? destKey : null, { service: service.id, host: domain || '', asn: network?.name || '' }, down, up);
    }
    for (const id of this.stateMemo.keys()) if (!seen.has(id)) this.stateMemo.delete(id);

    const dt = this.lastStatesTs ? (now - this.lastStatesTs) / 1000 : 0;
    this.lastStatesTs = now;
    if (!this.statesPrimed) {
      this.statesPrimed = true;
      return;
    }
    for (const [kind, map] of Object.entries(agg)) {
      for (const [key, v] of map) {
        const pk = `${hour}|${kind}|${key}`;
        const p = this.pending.get(pk) || { hour, kind, key, label: v.label, extra: v.extra, rx: 0, tx: 0 };
        p.rx += v.rx;
        p.tx += v.tx;
        this.pending.set(pk, p);
      }
    }
    if (dt > 0) {
      const rates = (map, n = 12) =>
        [...map.entries()]
          .map(([key, v]) => ({ key, label: v.label, extra: v.extra, rx: (v.rx * 8) / dt, tx: (v.tx * 8) / dt }))
          .sort((a, b) => b.rx + b.tx - (a.rx + a.tx))
          .slice(0, n);
      this.liveFlows = {
        ts: now,
        interval: dt,
        services: rates(agg.service),
        categories: rates(agg.category),
        clients: rates(agg.client),
        dests: rates(agg.dest),
        asns: rates(agg.asn),
      };
    }
  }

  // --- iftop top talkers on LAN-side interfaces -------------------------------
  async pollTop() {
    const lan = [...this.ifaces.values()].filter((i) => !i.wan).map((i) => i.key);
    if (!lan.length) return;
    const res = await this.client.topTalkers(lan);
    const list = [];
    for (const [iface, data] of Object.entries(res || {})) {
      for (const r of data?.records || []) {
        for (const d of r.details || []) if (d.address && !this.isLocal(d.address)) this.dns.addReverse(d.address, d.rname);
        if (r.rname && !this.isLocal(r.address)) this.dns.addReverse(r.address, r.rname);
        if (!this.isLocal(r.address) || this.ownAddrs.has(r.address)) continue;
        this.noteClient(r.address);
        // the firewall's top-talker script resolves names itself; keep them for "Top clients" too
        if (r.rname) this.learnName(r.address, r.rname, 'rdns');
        const ci = this.clientInfo(r.address);
        list.push({
          ip: r.address,
          name: ci.name,
          vendor: ci.vendor,
          iface: this.ifaces.get(iface)?.name || iface,
          rx: Number(r.rate_bits_in) || 0,
          tx: Number(r.rate_bits_out) || 0,
          peers: (r.details || []).length,
        });
      }
    }
    list.sort((a, b) => b.rx + b.tx - (a.rx + a.tx));
    this.topTalkers = { ts: Date.now(), clients: list.slice(0, 25) };
  }

  async pollDns() {
    const res = await this.client.dnsCache();
    this.dns.ingestCache(res?.data ?? res);
  }

  async pollStatus() {
    const [gw, time, resources] = await Promise.allSettled([
      this.client.gateways(),
      this.client.systemTime(),
      this.client.systemResources(),
    ]);
    if (gw.status === 'fulfilled') {
      this.status.gateways = (gw.value?.items || []).map((g) => ({
        name: g.name,
        iface: this.gatewayIface(g.name),
        address: g.address,
        status: g.status,
        label: g.status_translated || g.status,
        delay: parseFloat(g.delay) || null,
        stddev: parseFloat(g.stddev) || null,
        loss: parseFloat(g.loss) || 0,
      }));
    }
    if (time.status === 'fulfilled') this.status.system.time = time.value;
    if (resources.status === 'fulfilled') this.status.system.memory = resources.value?.memory;
    if ([gw, time, resources].every((r) => r.status === 'rejected')) throw gw.reason;
  }

  flush() {
    if (!this.pending.size) return;
    const items = [...this.pending.values()];
    this.pending.clear();
    this.store.tx(() => items.forEach((p) => this.store.addFlow(p.hour, p.kind, p.key, p.label, p.extra, p.rx, p.tx)));
  }
}

function add(map, key, label, extra, rx, tx) {
  const v = map.get(key) || { label, extra, rx: 0, tx: 0 };
  v.rx += Math.max(0, rx);
  v.tx += Math.max(0, tx);
  map.set(key, v);
}

// "cache12.steamcontent.com" -> "steamcontent.com", keeps "co.uk"-style suffixes intact
function baseDomain(name) {
  const parts = name.split('.');
  if (parts.length <= 2) return name;
  const sld = parts[parts.length - 2];
  const n = sld.length <= 3 && parts[parts.length - 1].length === 2 ? 3 : 2;
  return parts.slice(-n).join('.');
}
