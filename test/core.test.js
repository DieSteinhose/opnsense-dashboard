import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { CidrSet, isPublic, ipToBigInt } from '../server/ip.js';
import { DnsMap } from '../server/dnsmap.js';
import { Classifier } from '../server/classifier.js';
import { Collector } from '../server/collector.js';
import { Store } from '../server/db.js';
import { config, ROOT } from '../server/config.js';

test('ip helpers', () => {
  assert.equal(ipToBigInt('1.2.3.4'), 0x01020304n);
  assert.ok(isPublic('8.8.8.8'));
  assert.ok(!isPublic('192.168.1.5'));
  assert.ok(!isPublic('fd00::1'));
  assert.ok(isPublic('2a00:1450:4001::6'));
  const set = new CidrSet(['2a02:8071:1234:5600::/64', '10.0.0.0/8']);
  assert.ok(set.has('2a02:8071:1234:5600::20'));
  assert.ok(!set.has('2a02:8071:1234:5601::20'));
  assert.ok(set.has('10.9.8.7'));
  assert.ok(!set.has('11.0.0.1'));
});

test('dns map follows CNAME chains back to the requested name', () => {
  const dns = new DnsMap();
  dns.ingestCache([
    { host: 'cdn.steamcontent.com.', rrtype: 'CNAME', value: 'cdn.steamcontent.com.edgesuite.net.' },
    { host: 'cdn.steamcontent.com.edgesuite.net.', rrtype: 'CNAME', value: 'a1.akamai.net.' },
    { host: 'a1.akamai.net.', rrtype: 'A', value: '2.16.1.1' },
  ]);
  assert.equal(dns.lookup('2.16.1.1'), 'cdn.steamcontent.com');
});

test('classifier: domain beats port beats asn beats fallback', () => {
  const dns = new DnsMap();
  dns.ingestCache([{ host: 'steamcdn-a.akamaihd.net', rrtype: 'A', value: '2.2.2.2' }, { host: 'x.akamaihd.net', rrtype: 'A', value: '2.2.2.3' }]);
  const asn = { lookup: (ip) => (ip === '9.9.9.9' ? { asn: 13335, name: 'Cloudflare', country: 'US' } : null) };
  const c = new Classifier(path.join(ROOT, 'config/services.json'), { dns, asn });
  assert.equal(c.classify('2.2.2.2', 443, 'tcp').service.id, 'steam'); // longest suffix wins
  assert.equal(c.classify('2.2.2.3', 443, 'tcp').service.id, 'akamai');
  assert.equal(c.classify('5.5.5.5', 563, 'tcp').service.id, 'usenet');
  assert.equal(c.classify('9.9.9.9', 443, 'tcp').service.id, 'cloudflare');
  assert.equal(c.classify('5.5.5.5', 443, 'udp').service.id, 'quic');
  assert.equal(c.classify('5.5.5.5', 12345, 'tcp').service.id, 'other');
});

test('collector counts only direction=in states, by delta, with up/down per side', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'insight-'));
  const store = new Store(dir);
  const dns = new DnsMap();
  const classifier = new Classifier(path.join(ROOT, 'config/services.json'), { dns, asn: null });
  let rows = [];
  const client = { states: async () => ({ rows, total: rows.length }) };
  const col = new Collector({ client, store, classifier, dns, config: { ...config, localNets: ['192.168.1.0/24'] }, log: { warn() {}, info() {} } });
  const st = (id, dir, src, dst, dport, bytes) => ({ id, direction: dir, src_addr: src, src_port: '40000', dst_addr: dst, dst_port: String(dport), proto: 'tcp', bytes });
  rows = [st('a', 'in', '192.168.1.10', '81.171.92.1', 563, [100, 1000]), st('b', 'out', '84.1.1.1', '81.171.92.1', 563, [100, 1000])];
  await col.pollStates(); // baseline only
  rows = [st('a', 'in', '192.168.1.10', '81.171.92.1', 563, [300, 51000]), st('b', 'out', '84.1.1.1', '81.171.92.1', 563, [300, 51000]),
    st('c', 'in', '192.168.1.10', '192.168.1.20', 445, [5, 5]), st('d', 'in', '203.0.113.9', '192.168.1.10', 22, [700, 70])];
  await col.pollStates();
  col.flush();
  const now = Math.floor(Date.now() / 1000);
  const svc = Object.fromEntries(store.flowTop('service', now - 7200, now + 3600, 10).map((r) => [r.key, r]));
  assert.deepEqual([svc.usenet.rx, svc.usenet.tx], [50000, 200]); // only the delta, NAT state ignored
  assert.deepEqual([svc.ssh.rx, svc.ssh.tx], [700, 70]); // inbound: first counter is download
  assert.equal(store.flowTop('client', now - 7200, now + 3600, 10).length, 1); // LAN<->LAN ignored
});

test('day keys are ISO dates independent of the ICU build', async () => {
  const { dayKey } = await import('../server/api.js');
  assert.match(dayKey(Date.UTC(2026, 9, 25, 12) / 1000), /^2026-10-2[456]$/);
});

test('client names: ARP first, then DHCP lease, then reverse DNS without the local domain', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'insight-'));
  const store = new Store(dir);
  const dns = new DnsMap();
  const classifier = new Classifier(path.join(ROOT, 'config/services.json'), { dns, asn: null });
  const client = {
    leases: async (src) => {
      if (src !== 'kea4') throw new Error('HTTP 404');
      return { rows: [{ address: '192.168.1.41', hwaddr: 'AA:BB:CC:00:00:41', hostname: 'phone' }] };
    },
    reverseLookup: async (ips) => Object.fromEntries(ips.map((ip) => [ip, ip === '192.168.1.44' ? 'laptop.home.arpa.' : ip])),
  };
  const col = new Collector({ client, store, classifier, dns, config, log: { warn() {}, info() {} } });
  col.status.info = { name: 'opnsense.home.arpa' };
  col.clients.set('192.168.1.10', { ip: '192.168.1.10', mac: 'aa:bb:cc:00:00:10', hostname: 'nas', vendor: '' });
  ['192.168.1.10', '192.168.1.41', '192.168.1.44', '192.168.1.99'].forEach((ip) => col.seenClients.add(ip));
  await col.resolveNames();
  assert.equal(col.clientInfo('192.168.1.10').name, 'nas');
  assert.equal(col.clientInfo('192.168.1.41').name, 'phone');
  assert.equal(col.clientInfo('192.168.1.44').name, 'laptop');
  assert.equal(col.clientInfo('192.168.1.99').name, '');
});

test('names from the top-talker list also label "Top clients" (MAC keyed), even if reverse DNS is forbidden', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'insight-'));
  const store = new Store(dir);
  const dns = new DnsMap();
  const classifier = new Classifier(path.join(ROOT, 'config/services.json'), { dns, asn: null });
  const client = {
    topTalkers: async () => ({ lan: { records: [{ address: '192.168.1.44', rname: 'laptop.home.arpa', rate_bits_in: 1, rate_bits_out: 1, details: [] }] } }),
    leases: async () => { throw Object.assign(new Error('HTTP 403'), { status: 403 }); },
    reverseLookup: async () => { throw Object.assign(new Error('HTTP 403'), { status: 403 }); },
  };
  const col = new Collector({ client, store, classifier, dns, config, log: { warn() {}, info() {} } });
  col.status.info = { name: 'opnsense.home.arpa' };
  col.ifaces.set('lan', { key: 'lan', name: 'LAN', wan: false });
  col.clients.set('192.168.1.44', { ip: '192.168.1.44', mac: 'aa:bb:cc:00:00:44', hostname: '', vendor: 'Lenovo' });
  col.macs.set('aa:bb:cc:00:00:44', { hostname: '', vendor: 'Lenovo' });
  await col.pollTop();
  col.seenClients.add('192.168.1.99'); // unnamed client, forces a reverse lookup
  await assert.rejects(col.resolveNames(), /Network Insight/);
  assert.equal(col.clientByKey('aa:bb:cc:00:00:44').name, 'laptop'); // survives the failed lookup
  clearTimeout(col.nameTimer);
});

test('multi-WAN: live rates and range volume are reported per WAN and add up to the total', async () => {
  const { createApi } = await import('../server/api.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'insight-'));
  const store = new Store(dir);
  const ts = Math.floor(Date.now() / 1000) - 120;
  store.tx(() => {
    store.addTraffic(ts, 'wan', 700, 70);
    store.addTraffic(ts, 'opt2', 300, 30);
    store.addTraffic(ts, 'lan', 100, 1000);
  });
  const ifaces = new Map([
    ['wan', { key: 'wan', name: 'Glasfaser', wan: true, rxBps: 8e6, txBps: 1e6 }],
    ['opt2', { key: 'opt2', name: 'LTE', wan: true, rxBps: 2e6, txBps: 5e5 }],
    ['lan', { key: 'lan', name: 'LAN', wan: false, rxBps: 1, txBps: 1 }],
  ]);
  const collector = { ifaces, live: [], status: { gateways: [], system: {}, states: 0 }, topTalkers: { clients: [] }, liveFlows: { clients: [] }, flush() {}, clientByKey: () => ({}), clientInfo: () => ({}) };
  const api = createApi({ collector, store, classifier: {}, dns: {}, config: { ...config, wanInterfaces: ['wan', 'opt2'] }, version: 't' });
  const live = api('GET', '/api/live', {});
  assert.deepEqual(live.wans.map((w) => [w.key, w.name, w.rx, w.today.rx]), [['wan', 'Glasfaser', 8e6, 700], ['opt2', 'LTE', 2e6, 300]]);
  assert.deepEqual(live.today, { rx: 1000, tx: 100 });
  const hist = api('GET', '/api/history', { range: '1h' });
  assert.deepEqual(hist.wans.map((w) => [w.key, w.rx, w.tx]), [['wan', 700, 70], ['opt2', 300, 30]]);
  assert.deepEqual(hist.total, { rx: 1000, tx: 100 });
});

test('gateways are matched to their WAN: from the gateway config, else by the dynamic gateway name', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'insight-'));
  const store = new Store(dir);
  const dns = new DnsMap();
  const classifier = new Classifier(path.join(ROOT, 'config/services.json'), { dns, asn: null });
  const col = new Collector({ client: {}, store, classifier, dns, config, log: { warn() {}, info() {} } });
  col.ifaces.set('wan', { key: 'wan', name: 'WAN', wan: true });
  col.ifaces.set('opt2', { key: 'opt2', name: 'LTE Backup', wan: true });
  col.gwIfaces.set('MY_FIBRE', 'wan');
  assert.equal(col.gatewayIface('MY_FIBRE'), 'wan'); // configured name, no naming pattern needed
  assert.equal(col.gatewayIface('WAN_PPPOE6'), 'wan');
  assert.equal(col.gatewayIface('LTE_BACKUP_DHCP'), 'opt2'); // description with a space
  assert.equal(col.gatewayIface('OPT2'), 'opt2');
  assert.equal(col.gatewayIface('SOMETHING_ELSE'), null);
});

test('WAN_INTERFACES accepts interface keys and descriptions, and reports entries that match nothing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'insight-'));
  const store = new Store(dir);
  const dns = new DnsMap();
  const classifier = new Classifier(path.join(ROOT, 'config/services.json'), { dns, asn: null });
  const counters = { wan: 1000, opt7: 500, lan: 2000 };
  const client = {
    interfaceTraffic: async () => ({
      interfaces: {
        wan: { name: 'WAN', 'bytes received': String(counters.wan), 'bytes transmitted': '0' },
        opt7: { name: 'WAN 5G', 'bytes received': String(counters.opt7), 'bytes transmitted': '0' },
        lan: { name: 'LAN', 'bytes received': String(counters.lan), 'bytes transmitted': '0' },
      },
    }),
  };
  const warnings = [];
  const make = (wanInterfaces) => new Collector({ client, store, classifier, dns, config: { ...config, wanInterfaces }, log: { warn: (m) => warnings.push(m), info() {} } });
  const col = make(['wan', 'wan5g']);
  await col.pollTraffic();
  assert.deepEqual([...col.ifaces.values()].filter((i) => i.wan).map((i) => i.key), ['wan', 'opt7']);
  counters.wan += 1000;
  counters.opt7 += 1000;
  counters.lan += 5000;
  await new Promise((r) => setTimeout(r, 5)); // rates need time between two polls
  await col.pollTraffic();
  const last = col.live.at(-1);
  assert.equal(last.rx, last.ifaces.wan[0] + last.ifaces.opt7[0]); // LAN is not part of the WAN total
  assert.equal(col.health.wanConfig, undefined);

  const bad = make(['wan', 'wan6g']);
  await bad.pollTraffic();
  assert.match(bad.health.wanConfig.error, /wan6g not found, interfaces: wan, opt7 \(WAN 5G\), lan/);
  assert.equal(warnings.length, 1);
});
