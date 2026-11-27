'use strict';

const http = require('http');
const Homey = require('homey');
const { HomeyAPI } = require('homey-api');

const ScriptBuilder = require('./lib/I4ScriptBuilder');
const Deployer = require('./lib/I4Deployer');
const PanelDeployer = require('./lib/PanelDeployer');
const PanelPage = require('./lib/PanelPage');
const MdnsResponder = require('./lib/MdnsResponder');
const PresenceSimulator = require('./lib/PresenceSimulator');

const REBUILD_DEBOUNCE_MS = 3000;
const REBUILD_INTERVAL_MS = 5 * 60 * 1000; // catch zone moves and drift
const DEPLOY_RETRY_DELAY_MS = 10000;
const NOTIFY_AFTER_CONSECUTIVE_FAILURES = 3; // ~15 min of real outage
const NOTIFY_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const CT_MIN = 2200;
const CT_MAX = 6000;
const LIGHT_DRIVER = 'hilux-ds8';
const BUTTON_DRIVER = 'hilux-i4-button';
const GROUP_DRIVER = 'hilux-group';
const PUSH_PORT = 4820; // local HTTP receiver for light-state push
// Relayed commands: a healthy light answers in 0.1-0.3 s, so one that hasn't
// within a second gets the (idempotent) command again rather than waiting
// out a long timeout — a single 3 s timeout + retry left one light switching
// off 6 s after its room (Bedroom Anne-Sophie, 2026-09-26).
const RELAY_TRY_MS = 1000;
const RELAY_TRIES = 3;
const DIAG_MAX_BURSTS = 300; // relay timing history served at /hilux-diag

// "on=false&transition_duration=1.5" → { id: 0, on: false, transition_duration: 1.5 }
// A group's wall displays: "panel_address" holds one or more IPs, separated
// by commas or spaces (several displays may show the same room)
function panelAddresses(group) {
  return String(group.getSetting('panel_address') || '')
    .split(/[\s,;]+/)
    .filter((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip));
}

function qsToParams(qs) {
  const params = { id: 0 };
  for (const pair of qs.split('&')) {
    const [k, v] = pair.split('=');
    if (!k) continue;
    if (v === 'true' || v === 'false') params[k] = v === 'true';
    else if (v !== '' && !Number.isNaN(Number(v))) params[k] = Number(v);
    else params[k] = v;
  }
  return params;
}
const GROUP_REFRESH_DEBOUNCE_MS = 700; // lets a nudged poll land first

function num(value, fallback) {
  return typeof value === 'number' && !Number.isNaN(value) ? value : fallback;
}

// Numeric IP sort: the first light is a cluster/group's reference, so the
// order must be predictable ("192.168.0.100" must not sort before ".21")
function sortAddresses(addresses) {
  return addresses.slice().sort((a, b) => {
    const pa = a.split('.').map(Number);
    const pb = b.split('.').map(Number);
    for (let i = 0; i < 4; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
    return 0;
  });
}

class HiluxDS8App extends Homey.App {
  async onInit() {
    this.log('HiluX DS8 app has been initialized');

    this._rebuilding = false;
    this._rebuildQueued = false;
    this._rebuildTimer = null;
    this._notifiedEmptyZones = new Set();

    this._api = await HomeyAPI.createAppAPI({ homey: this.homey });

    // Renaming needs the API key from the app settings (see _renameDevice);
    // re-run the sweep as soon as the user pastes one
    this._renameKeyWarned = false;
    this.homey.settings.on('set', (key) => {
      if (key === 'api_key') {
        this._renameKeyWarned = false;
        this.scheduleRebuild('api key updated');
      }
      if (key === 'presence_enabled' && this._presence) this._presence.sync();
      if (key === 'ap_names') {
        for (const dev of this._lightDevicesByAddress().values()) dev.refreshAccessPointName().catch(() => {});
      }
    });

    // Presence simulation: Flow cards and the settings page toggle both act
    // on the stored flag; resumes after a restart once the groups are up
    this._presence = new PresenceSimulator(this);
    this.homey.flow.getActionCard('presence_start').registerRunListener(() => this._presence.start());
    this.homey.flow.getActionCard('presence_stop').registerRunListener(() => this._presence.stop());
    this.homey.flow.getConditionCard('presence_running').registerRunListener(() => this._presence.running);
    this.homey.setTimeout(() => this._presence.init(), 20000);
    this._deployedHashes = new Map(); // i4 address -> last deployed config hash
    this._deployFailures = new Map(); // i4 address -> consecutive failure count
    this._failureNotifiedAt = new Map(); // i4 address -> last notification ts

    // Keep the device cache live and react to zone moves / renames instantly.
    // Without connect(), getDevices() serves a snapshot from app startup and
    // zone changes are never seen.
    await this._api.devices.connect();
    const appPrefix = `homey:app:${this.homey.manifest.id}:`;
    const onDeviceEvent = (device) => {
      if (device && device.driverId && device.driverId.startsWith(appPrefix)) {
        this.scheduleRebuild('device event');
      }
    };
    this._api.devices.on('device.update', onDeviceEvent);
    this._api.devices.on('device.create', onDeviceEvent);
    this._api.devices.on('device.delete', onDeviceEvent);

    // Push receiver: lights (webhooks) and i4 scripts (gesture pings) hit
    // http://<homey>:4820/hilux-push/<light-ip> the moment state changes, so
    // tiles follow in about a second instead of a poll cycle.
    this._groupRefreshTimer = null;
    this._pushServer = http.createServer((req, res) => {
      const path = (req.url || '').split('?')[0];
      this._logRequest(req, path);
      const m = /^\/hilux-push\/(\d+\.\d+\.\d+\.\d+)$/.exec(path);
      if (m) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
        this.lightStateTouched(m[1]);
        return;
      }
      // Command relay from an i4 button script: the i4 can only trickle
      // calls out one per timer tick, so it hands the whole burst to us and
      // we fan it out to every light in parallel (~0.5 s for any cluster
      // size, vs seconds of ripple from the i4 itself). A non-200 answer
      // makes the i4 dispatch locally, so refusing unknown buttons is safe.
      const cm = /^\/hilux-cmd\/(\d+\.\d+\.\d+\.\d+)\/(\d+)$/.exec(path);
      if (cm) {
        let accepted = false;
        try {
          accepted = this.relayCommand(cm[1], cm[2], new URL(req.url, 'http://localhost').searchParams);
        } catch (err) {
          this.error('Relay request failed:', err.message);
        }
        res.writeHead(accepted ? 200 : 404, { 'Content-Type': 'text/plain' });
        res.end(accepted ? 'ok' : 'unknown button');
        return;
      }
      // Relay timing history: which light answered late, needed a re-send
      // or a verify rescue — the evidence for "that was slow" reports
      if (path === '/hilux-diag') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        const q = new URL(req.url, 'http://localhost').searchParams;
        if (q.get('req') === '1') {
          const fmt = (ms) => new Date(ms).toLocaleTimeString('en-GB', { timeZone: this.homey.clock.getTimezone() });
          res.end((this._reqLog || []).slice().reverse()
            .map((r) => `${fmt(r.t)}  ${r.ip.padEnd(15)} ${r.line}   [${r.ua}]`).join('\n') + '\n');
          return;
        }
        res.end(this._renderDiag(q.get('all') === '1'));
        return;
      }
      // Motion webhook from a wall display — remembered so the panel page's
      // presence poll can dismiss its screensaver
      const pm = /^\/panel-motion\/(\d+\.\d+\.\d+\.\d+)$/.exec(path);
      if (pm) {
        if (!this._panelMotionAt) this._panelMotionAt = new Map();
        this._panelMotionAt.set(pm[1], Date.now());
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
        return;
      }
      // Touch dashboard for wall displays (rendered in the display's WebView)
      if (path === '/panel' || path.startsWith('/panel/')) {
        this._handlePanel(req, res).catch((err) => {
          this.error('Panel request failed:', err.message);
          try { res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end('error'); } catch (e) { /* headers sent */ }
        });
        return;
      }
      // The Wall Display's "Home Assistant" WebView only accepts a bare
      // server address and probes it: answer HA's discovery endpoints, and
      // serve the caller's own panel at the root (matched by the group's
      // panel_address setting).
      if (path === '/auth/providers') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('[{"name":"Local","id":null,"type":"homeassistant"}]');
        return;
      }
      if (path === '/manifest.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"name":"Home Assistant","short_name":"Assist","start_url":"/","display":"standalone"}');
        return;
      }
      if (path === '/api/' || path === '/api') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"message":"API running."}');
        return;
      }
      if (path === '/api/config') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(this._haConfig()));
        return;
      }
      // The full Home Assistant Android app (Wall Display X2) registers
      // itself as a mobile_app device after login and then talks through
      // its webhook; it only opens the dashboard once both succeed.
      if (path === '/api/mobile_app/registrations' && req.method === 'POST') {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end('{"cloudhook_url":null,"remote_ui_url":null,"secret":null,"webhook_id":"hilux"}');
        return;
      }
      if (path.startsWith('/api/webhook/') && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => { body += c; if (body.length > 65536) req.destroy(); });
        req.on('end', () => {
          let type = '';
          let msg = {};
          try { msg = JSON.parse(body || '{}'); type = msg.type || ''; } catch (e) { /* ignore */ }
          if (this._reqLog && this._reqLog.length) {
            this._reqLog[this._reqLog.length - 1].line += ` type=${type} ${JSON.stringify(msg.data || '').slice(0, 120)}`;
          }
          let reply = {};
          if (type === 'get_config') reply = this._haConfig();
          else if (type === 'get_zones') reply = [];
          else if (type === 'update_sensor_states') reply = {};
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(reply));
        });
        return;
      }
      if (path === '/api/discovery_info') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          uuid: '6d6f636b686f6d6579686f6d6579686f',
          base_url: 'http://192.168.0.10:4820',
          external_url: null,
          internal_url: 'http://192.168.0.10:4820',
          location_name: 'Homey',
          installation_type: 'Home Assistant OS',
          requires_api_password: true,
          version: '2026.1.0',
        }));
        return;
      }
      // HA native login flow: complete it immediately with an auth code that
      // /auth/token below will happily exchange for a token
      if (path === '/auth/login_flow' || path.startsWith('/auth/login_flow/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"type":"create_entry","flow_id":"hilux","result":"hilux","version":1}');
        return;
      }
      if (path === '/auth/authorize' || path === '/auth/token') {
        // minimal auth flow: immediately hand the client back a token
        if (path === '/auth/token') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"access_token":"hilux","token_type":"Bearer","refresh_token":"hilux","expires_in":1800}');
        } else {
          const cb = new URL(req.url, 'http://x').searchParams.get('redirect_uri') || '/';
          res.writeHead(302, { Location: `${cb}${cb.includes('?') ? '&' : '?'}code=hilux` });
          res.end();
        }
        return;
      }
      if (path === '/' || path === '/lovelace' || path.startsWith('/lovelace/')) {
        const ip = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
        this.log(`Panel root request from ${ip} (${req.url})`);
        let groups = [];
        try { groups = this.homey.drivers.getDriver(GROUP_DRIVER).getDevices(); } catch (e) { /* not ready */ }
        // Prefer the group whose panel_address matches the caller; fall back
        // to the only panel-carrying group (the display's WebView traffic can
        // originate from a different IP than its Shelly service)
        // A screen's own choice (made on the /panel picker) wins: its cookie
        // first (survives IP changes), else the choice stored for its IP
        const cookie = /(?:^|;\s*)hilux_panel=([^;]+)/.exec(req.headers.cookie || '');
        const choice = (cookie && decodeURIComponent(cookie[1]))
          || (this.homey.settings.get('panel_choices') || {})[ip];
        if (choice && choice.startsWith('area:')) {
          const area = this._panelAreas(groups).find((a) => a.id === choice.slice(5));
          if (area) {
            const members = area.groups.map((gid) => groups.find((g) => String(g.getData().id) === gid)).filter(Boolean);
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(PanelPage.renderArea({
              id: area.id, name: area.name,
              rooms: members.map((g) => ({ id: String(g.getData().id), name: g.getName() })),
            }));
            return;
          }
        }
        const chosen = choice && choice.startsWith('group:')
          ? groups.find((g) => String(g.getData().id) === choice.slice(6)) : null;
        const withPanel = groups.filter((g) => panelAddresses(g).length > 0);
        const dev = chosen
          || withPanel.find((g) => panelAddresses(g).includes(ip))
          || (withPanel.length === 1 ? withPanel[0] : null);
        res.writeHead(dev ? 200 : 302, dev
          ? { 'Content-Type': 'text/html; charset=utf-8' }
          : { Location: '/panel' });
        res.end(dev ? PanelPage.render({ id: String(dev.getData().id), name: dev.getName() }) : '');
        return;
      }
      this.log(`HTTP ${req.method} ${req.url} from ${(req.socket.remoteAddress || '').replace(/^::ffff:/, '')}`);
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
    });
    // HA clients (the Wall Display's WebView mode) validate an instance via
    // the websocket API — speak just enough of the handshake to pass.
    const WebSocket = require('ws');
    this._wss = new WebSocket.Server({ noServer: true });
    this._pushServer.on('upgrade', (req, socket, head) => {
      this._logRequest(req, `${(req.url || '').split('?')[0]} [websocket upgrade]`);
      const wsPath = (req.url || '').split('?')[0];
      this.log(`WS upgrade request: ${wsPath} from ${(req.socket.remoteAddress || '').replace(/^::ffff:/, '')}`);
      if (wsPath !== '/api/websocket') { socket.destroy(); return; }
      this._wss.handleUpgrade(req, socket, head, (ws) => {
        ws.send(JSON.stringify({ type: 'auth_required', ha_version: '2026.1.0' }));
        ws.on('message', (data) => {
          try {
            const msg = JSON.parse(data);
            this.log('WS message:', String(data).slice(0, 300));
            if (msg.type === 'auth') {
              ws.send(JSON.stringify({ type: 'auth_ok', ha_version: '2026.1.0' }));
              return;
            }
            if (typeof msg.id !== 'number') return;
            let result = null;
            if (msg.type === 'get_config') {
              result = {
                latitude: 50.9, longitude: 4.5, elevation: 0, radius: 100,
                unit_system: { length: 'km', mass: 'kg', temperature: '°C', volume: 'L' },
                location_name: 'Homey', time_zone: 'Europe/Brussels',
                components: ['lovelace', 'frontend', 'api', 'websocket_api'],
                version: '2026.1.0', state: 'RUNNING',
              };
            } else if (msg.type === 'get_states' || msg.type === 'get_services' || msg.type === 'get_panels') {
              result = msg.type === 'get_states' ? [] : {};
            }
            ws.send(JSON.stringify({ id: msg.id, type: 'result', success: true, result }));
          } catch (e) { /* ignore malformed frames */ }
        });
        ws.on('error', () => {});
      });
    });
    this._pushServer.on('error', (err) => this.error('Push server error:', err.message));
    this._pushServer.listen(PUSH_PORT, () => this.log(`Push receiver listening on :${PUSH_PORT}`));

    // Advertise the panel server as a Home Assistant instance — the Wall
    // Display's HA mode only offers instances it discovers via mDNS
    try {
      const localIp = (await this.homey.cloud.getLocalAddress()).split(':')[0];
      this._mdns = new MdnsResponder({
        ip: localIp,
        port: PUSH_PORT,
        instance: 'Homey',
        log: (...a) => this.log(...a),
        error: (...a) => this.error(...a),
      });
      this._mdns.start();
    } catch (err) {
      this.error('mDNS responder failed to start:', err.message);
    }

    // First rebuild shortly after startup (lets drivers finish init), then a
    // periodic full verify (force) that also heals an i4 that was rebooted
    // or factory-reset behind our back.
    this.homey.setTimeout(() => this._rebuildAll('app start', true).catch((e) => this.error(e)), 15000);
    this.homey.setInterval(() => this._rebuildAll('periodic', true).catch((e) => this.error(e)), REBUILD_INTERVAL_MS);
  }

  async onUninit() {
    if (this._pushServer) this._pushServer.close();
    if (this._mdns) this._mdns.stop();
  }

  // Base URL for state-push callbacks, baked into webhooks and i4 scripts.
  async getPushBaseUrl() {
    const address = await this.homey.cloud.getLocalAddress();
    return `http://${address.split(':')[0]}:${PUSH_PORT}/hilux-push/`;
  }

  // A light's state changed (webhook, i4 gesture ping, or a group broadcast):
  // poll it right away and refresh group tiles once things settle.
  lightStateTouched(address) {
    const dev = this._lightDevicesByAddress().get(address);
    if (dev && typeof dev.poll === 'function') dev.poll().catch(() => {});
    this.scheduleGroupTileRefresh();
  }

  scheduleGroupTileRefresh() {
    if (this._groupRefreshTimer) return;
    this._groupRefreshTimer = this.homey.setTimeout(() => {
      this._groupRefreshTimer = null;
      try {
        for (const group of this.homey.drivers.getDriver(GROUP_DRIVER).getDevices()) {
          if (typeof group.refreshNow === 'function') group.refreshNow();
        }
      } catch (err) {
        this.error('Group tile refresh failed:', err.message);
      }
    }, GROUP_REFRESH_DEBOUNCE_MS);
  }

  // --- virtual light groups (driver hilux-group) ---------------------------

  // Flat zone list for the group pairing view.
  async getZoneTree() {
    const zones = Object.values(await this._api.zones.getZones());
    return zones.map((z) => ({ id: z.id, name: z.name, parent: z.parent || null }));
  }

  // Resolve a stored zone set to member light addresses. Each selected zone
  // includes all its descendant zones, so groups follow the Homey zone tree
  // dynamically — lights moved between rooms need no reconfiguration.
  async resolveGroupAddresses(zoneIds) {
    const zones = Object.values(await this._api.zones.getZones());
    const selected = new Set(zoneIds);
    let grew = true;
    while (grew) {
      grew = false;
      for (const z of zones) {
        if (z.parent && selected.has(z.parent) && !selected.has(z.id)) {
          selected.add(z.id);
          grew = true;
        }
      }
    }

    const appPrefix = `homey:app:${this.homey.manifest.id}:`;
    const all = Object.values(await this._api.devices.getDevices());
    // Capability values must come from our own live device instances — the
    // Web API device cache only tracks properties (zone, settings), not
    // capability values, so reading those from it serves frozen state.
    const liveByAddress = this._lightDevicesByAddress();
    const members = all
      .filter((d) => d.driverId === appPrefix + LIGHT_DRIVER
        && selected.has(d.zone)
        && d.settings && d.settings.address)
      .map((d) => {
        const live = liveByAddress.get(d.settings.address);
        return {
          address: d.settings.address,
          onoff: live ? live.getCapabilityValue('onoff') : null,
          dim: live ? live.getCapabilityValue('dim') : null,
          temperature: live ? live.getCapabilityValue('light_temperature') : null,
        };
      });
    const order = sortAddresses(members.map((m) => m.address));
    members.sort((a, b) => order.indexOf(a.address) - order.indexOf(b.address));

    const zoneNames = zoneIds
      .map((id) => { const z = zones.find((x) => x.id === id); return z ? z.name : null; })
      .filter(Boolean);

    // i4s hosting a button for any of these zones (one i4 can serve several)
    const buttonAddresses = sortAddresses([...new Set(all
      .filter((d) => d.driverId === appPrefix + BUTTON_DRIVER
        && selected.has(d.zone)
        && d.settings && d.settings.address)
      .map((d) => d.settings.address))]);

    return { addresses: order, members, zoneNames, buttonAddresses };
  }

  // Reboot Shellys in parallel. A reboot makes a device re-scan and join the
  // nearest Orbi — Shellys only roam on their own below -80 dBm, so after an
  // access-point outage they can stay stuck on a distant node. Lights come
  // back in their previous state (initial_state restore_last); i4 scripts
  // restart on boot, and a forced sweep afterwards re-verifies them.
  async rebootDevices(addresses) {
    const results = await Promise.all(addresses.map(async (ip) => {
      try {
        const r = await fetch(`http://${ip}/rpc/Shelly.Reboot`, { signal: AbortSignal.timeout(3000) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return null;
      } catch (err) {
        this.error(`Reboot of ${ip} failed:`, err.message);
        return ip;
      }
    }));
    this.homey.setTimeout(() => {
      this._rebuildAll('after device reboot', true).catch((e) => this.error(e));
    }, 60000);
    return { failed: results.filter(Boolean) };
  }

  // Auto-rename lights to "HiLux <room> (<nr>)" so names follow zone moves.
  // <nr> is a per-room sequence (01, 02, ...): a light keeps its number while
  // it stays in its room, and gets the lowest free number of the destination
  // room when it moves there. The assignment lives in the device store
  // (name_zone / name_seq); numbers already present in names are adopted on
  // first run. Names not starting with "HiLux" (any casing) are considered
  // customized by the user and are never touched.
  async _syncLightNames(lights, force = false) {
    const zones = await this._api.zones.getZones(force ? { $cache: false } : undefined);
    const zoneName = (id) => (zones[id] ? zones[id].name : null);
    const live = this._lightDevicesByAddress();

    const byZone = new Map();
    for (const d of lights) {
      if (!d.name || !/^hilux/i.test(d.name)) continue;
      if (!d.settings || !d.settings.address) continue;
      if (!byZone.has(d.zone)) byZone.set(d.zone, []);
      byZone.get(d.zone).push(d);
    }

    // Number currently visible in the name — seeds the store on first run and
    // is the fallback when the device object isn't available
    const nameSeq = (d) => {
      const m = /\((\d+)\)\s*$/.exec(d.name) || /\d+-(\d+)/.exec(d.name);
      return m ? parseInt(m[1], 10) : null;
    };

    for (const [zoneId, members] of byZone) {
      const zone = zoneName(zoneId);
      if (!zone) continue;

      const used = new Set();
      const assigned = [];
      const pending = [];

      // Lights that already hold a number in this room keep it
      for (const d of members) {
        const dev = live.get(d.settings.address);
        let seq = null;
        if (dev && dev.getStoreValue('name_zone') === zoneId) {
          seq = parseInt(dev.getStoreValue('name_seq'), 10) || null;
        } else if (!dev || dev.getStoreValue('name_zone') == null) {
          seq = nameSeq(d);
        }
        if (seq && !used.has(seq)) {
          used.add(seq);
          assigned.push([d, dev, seq]);
        } else {
          pending.push(d);
        }
      }

      // Moved-in lights take the lowest free number in the room
      pending.sort((a, b) => a.name.localeCompare(b.name));
      for (const d of pending) {
        let seq = 1;
        while (used.has(seq)) seq++;
        used.add(seq);
        assigned.push([d, live.get(d.settings.address), seq]);
      }

      for (const [d, dev, seq] of assigned) {
        if (dev) {
          await dev.setStoreValue('name_zone', zoneId).catch(() => {});
          await dev.setStoreValue('name_seq', seq).catch(() => {});
        }
        const expected = `HiLux ${zone} (${String(seq).padStart(2, '0')})`;
        if (d.name !== expected) {
          // d is a live cache object — its name mutates once the rename event
          // comes back, so keep the old name for logging
          const prevName = d.name;
          try {
            await this._renameDevice(d.id, expected);
            this.log(`Renamed light: "${prevName}" → "${expected}"`);
          } catch (err) {
            this.error(`Rename of "${prevName}" failed:`, err.message);
          }
        }
      }
    }
  }

  // Keep individual lamps and i4 buttons out of HomeKit — family control goes
  // through the group devices, one tile per room (Hans's policy, 2026-09-18;
  // buttons added 2026-09-26). Homey injects a homekit_exclude setting into
  // every device once HomeKit is enabled; ours get it forced to true here. Groups are deliberately left
  // alone: exposed by default, and a manual hide on a group is respected.
  // Uses the same user API key as renaming (the app's own session cannot
  // write device settings).
  async _syncHomekitExclusion(devices) {
    const key = this.homey.settings.get('api_key');
    if (!key) return; // the rename path already nags about a missing key
    const baseUrl = await this.homey.api.getLocalUrl();
    for (const d of devices) {
      // Only where the HomeKit experiment injected the setting — it retires
      // in March 2027 (Matter Bridge replaces it and uses its own opt-in
      // device list), and writing the key elsewhere would store a junk
      // setting on every device
      if (!d.settings || !('homekit_exclude' in d.settings) || d.settings.homekit_exclude === true) continue;
      try {
        const res = await fetch(new URL(`/api/manager/devices/device/${d.id}/settings`, baseUrl), {
          method: 'PUT',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          // Body is the bare settings map (PUT merges); wrapping it in
          // {"settings": ...} would store a junk key instead.
          body: JSON.stringify({ homekit_exclude: true }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        this.log(`Hidden from HomeKit: ${d.name}`);
      } catch (err) {
        this.error(`HomeKit exclusion for "${d.name}" failed:`, err.message);
      }
    }
  }

  // Rename a device through the local Web API. The app's own API session
  // only gets homey.device.readonly/control — renaming needs the full
  // homey.device scope, which Homey never grants to apps. So we use a
  // user-created API key (Homey Settings → API Keys, Devices: full access)
  // stored in the app settings.
  async _renameDevice(id, name) {
    const key = this.homey.settings.get('api_key');
    if (!key) {
      if (!this._renameKeyWarned) {
        this._renameKeyWarned = true;
        this.log('Cannot rename lights: no API key configured in app settings');
        await this.homey.notifications.createNotification({
          excerpt: 'HiluX: automatic light naming needs a Homey API key. Create one in Homey Settings → API Keys (Devices: full access) and paste it in the HiluX DS8 app settings.',
        }).catch(() => {});
      }
      throw new Error('no API key configured');
    }
    const baseUrl = await this.homey.api.getLocalUrl();
    const res = await fetch(new URL(`/api/manager/devices/device/${id}`, baseUrl), {
      method: 'PUT',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
  }

  // Routes for the wall-display touch dashboard: /panel lists the groups,
  // /panel/<id> serves the page, /panel/<id>/state|set are its JSON API.
  // Commands reuse the group's own capability path, so they behave exactly
  // like taps on the Homey group tile.
  // What the HA apps ask for in /api/config and the get_config webhook
  _haConfig() {
    return {
      version: '2026.1.0', location_name: 'Homey', state: 'RUNNING',
      unit_system: { length: 'km', mass: 'g', temperature: '°C', volume: 'L' },
      time_zone: this.homey.clock.getTimezone(),
      components: ['mobile_app', 'frontend', 'http', 'websocket_api'],
      latitude: 0, longitude: 0, elevation: 0, external_url: null, internal_url: 'http://192.168.0.10:4820',
    };
  }

  _panelState(dev) {
    const t = dev.getCapabilityValue('light_temperature');
    return {
      id: String(dev.getData().id),
      name: dev.getName(),
      on: dev.getCapabilityValue('onoff') === true,
      b: Math.round((dev.getCapabilityValue('dim') || 0.5) * 100),
      ct: Math.round(CT_MAX - (typeof t === 'number' ? t : 0.75) * (CT_MAX - CT_MIN)),
    };
  }

  // Multi-room pages for wall displays: app setting "panel_areas" =
  // [{ id, name, groups: [groupDataId, ...] }]. Seeded once with the living
  // and kitchen area (Hans, 2026-10-02); editable later via the settings API.
  _panelAreas(groups) {
    let areas = this.homey.settings.get('panel_areas');
    if (!Array.isArray(areas)) {
      const wanted = ['living room front', 'living room middle', 'living room back', 'living room connection',
        'kitchen main', 'kitchen sink', 'dining room'];
      const ids = wanted
        .map((n) => groups.find((g) => g.getName().trim().toLowerCase() === n))
        .filter(Boolean)
        .map((g) => String(g.getData().id));
      if (ids.length === 0) return [];
      areas = [{ id: 'living-kitchen', name: 'Living & Kitchen', groups: ids }];
      this.homey.settings.set('panel_areas', areas);
    }
    return areas;
  }

  async _handlePanel(req, res) {
    const u = new URL(req.url, 'http://localhost');
    const parts = u.pathname.split('/').filter(Boolean);
    const json = (obj) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const html = (s) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(s); };

    let groups = [];
    try { groups = this.homey.drivers.getDriver(GROUP_DRIVER).getDevices(); } catch (e) { /* driver not ready */ }
    const caller = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    const areas = this._panelAreas(groups);

    if (parts.length === 1) {
      return html(PanelPage.renderIndex(
        groups.map((g) => ({ id: String(g.getData().id), name: g.getName() })),
        areas.map((a) => ({ id: a.id, name: a.name })),
      ));
    }
    if (parts[1] === 'weather') return json(await this._getWeather());
    if (parts[1] === 'version') return json({ version: this.homey.manifest.version });

    // Remember which page this screen shows at its root (the display's
    // WebView can't be told a URL; it always opens "/")
    if (parts[1] === 'use') {
      const target = u.searchParams.get('target') || '';
      const choices = this.homey.settings.get('panel_choices') || {};
      if (/^(area|group):[\w-]+$/.test(target)) choices[caller] = target;
      else delete choices[caller];
      this.homey.settings.set('panel_choices', choices);
      this.log(`Panel choice for ${caller}: ${target || '(cleared)'}`);
      // Also as a cookie: it stays with the screen when its IP changes
      const valid = /^(area|group):[\w-]+$/.test(target);
      res.writeHead(302, {
        Location: '/',
        'Set-Cookie': `hilux_panel=${valid ? encodeURIComponent(target) : ''}; Path=/; Max-Age=${valid ? 315360000 : 0}; SameSite=Lax`,
      });
      res.end();
      return;
    }

    if (parts[1] === 'area') {
      const area = areas.find((a) => a.id === parts[2]);
      if (!area) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('unknown area'); return; }
      const members = area.groups.map((gid) => groups.find((g) => String(g.getData().id) === gid)).filter(Boolean);
      const action3 = parts[3] || 'page';
      if (action3 === 'page') {
        return html(PanelPage.renderArea({
          id: area.id, name: area.name,
          rooms: members.map((g) => ({ id: String(g.getData().id), name: g.getName() })),
        }));
      }
      if (action3 === 'state') return json(members.map((g) => this._panelState(g)));
      if (action3 === 'presence') {
        // The asking display's own motion when we know it (the X2's page
        // and its Shelly service share an IP); otherwise any display's
        const seen = this._panelMotionAt || new Map();
        const fresh = (t) => Date.now() - (t || 0) < 10000;
        const present = seen.has(caller) ? fresh(seen.get(caller)) : [...seen.values()].some(fresh);
        return json({ present });
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('unknown action'); return;
    }
    const dev = groups.find((g) => String(g.getData().id) === parts[1]);
    if (!dev) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('unknown group'); return; }

    const action = parts[2] || 'page';
    if (action === 'page') {
      // Back link only to our own area pages (no open redirect)
      const back = u.searchParams.get('back');
      return html(PanelPage.render({
        id: parts[1], name: dev.getName(), back: back && /^\/panel\/area\/[\w-]+$/.test(back) ? back : null,
      }));
    }

    if (action === 'state') return json(this._panelState(dev));
    if (action === 'presence') {
      // Used by the panel page to dismiss its screensaver. Primary signal:
      // the display's own motion webhook (see /panel-motion); fallback: the
      // occupancy sensor polled via RPC (a stub on some hardware).
      // With several displays on one group, motion at any of them counts
      const ips = panelAddresses(dev);
      if (ips.length === 0) return json({ present: false });
      if (this._panelMotionAt && ips.some((ip) => Date.now() - (this._panelMotionAt.get(ip) || 0) < 10000)) {
        return json({ present: true });
      }
      const polls = await Promise.all(ips.map(async (ip) => {
        try {
          const r = await fetch(`http://${ip}/rpc/Occupancy.GetStatus?id=0`, { signal: AbortSignal.timeout(2000) });
          return (await r.json()).value === true;
        } catch (e) {
          return false;
        }
      }));
      return json({ present: polls.some(Boolean) });
    }
    if (action === 'set') {
      const values = {};
      if (u.searchParams.has('on')) values.onoff = u.searchParams.get('on') === 'true';
      if (u.searchParams.has('b')) values.dim = Math.min(1, Math.max(0.01, Number(u.searchParams.get('b')) / 100));
      if (u.searchParams.has('ct')) {
        const ctv = Math.min(CT_MAX, Math.max(CT_MIN, Number(u.searchParams.get('ct'))));
        values.light_temperature = (CT_MAX - ctv) / (CT_MAX - CT_MIN);
      }
      await dev._onCapabilities(values);
      return json({ ok: true });
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('unknown action');
  }

  // Current weather for the panels, from Open-Meteo at the Homey's location,
  // cached for 15 minutes
  async _getWeather() {
    if (this._weatherCache && Date.now() - this._weatherCache.at < 15 * 60 * 1000) {
      return this._weatherCache.data;
    }
    let lat = 50.9;
    let lon = 4.5;
    try {
      lat = this.homey.geolocation.getLatitude();
      lon = this.homey.geolocation.getLongitude();
    } catch (e) { /* fall back to defaults */ }
    const res = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}`
      + '&current=temperature_2m,weather_code&daily=temperature_2m_max,temperature_2m_min&timezone=auto&forecast_days=1');
    if (!res.ok) throw new Error(`weather fetch failed: HTTP ${res.status}`);
    const j = await res.json();
    const data = {
      temp: j.current.temperature_2m,
      code: j.current.weather_code,
      min: j.daily.temperature_2m_min[0],
      max: j.daily.temperature_2m_max[0],
    };
    this._weatherCache = { at: Date.now(), data };
    return data;
  }

  // Deploy a panel script to every Shelly Wall Display named in a group's
  // panel_address setting, with the group's currently resolved member lights.
  async _deployPanels() {
    let groups = [];
    try {
      groups = this.homey.drivers.getDriver(GROUP_DRIVER).getDevices();
    } catch (e) {
      return;
    }
    for (const g of groups) {
      for (const ip of panelAddresses(g)) await this._deployPanel(g, ip);
    }
  }

  async _deployPanel(g, ip) {
    try {
      const { addresses } = await this.resolveGroupAddresses(g.getStoreValue('zoneIds') || []);
      if (addresses.length === 0) {
        this.log(`Panel ${ip}: group "${g.getName()}" has no lights — skipped`);
        return;
      }
      const fade = num(g.getSetting('fade_s'), 1.5) || 1.5;
      const base = await this.getPushBaseUrl();
      const motionUrl = base.replace('/hilux-push/', `/panel-motion/${ip}`);
      await PanelDeployer.deploy(ip, { name: g.getName(), lights: addresses, fade, motionUrl }, (m) => this.log(m));
    } catch (err) {
      this.error(`Panel deploy to ${ip} failed:`, err.message);
    }
  }

  // Fleet policy: firmware updates are staged by hand (Testroom first). The
  // Shelly app's "automatic update" option installs an on-device schedule
  // (daily Shelly.Update, origin shelly_service) that runs without cloud —
  // found on 18 devices 2026-10-02. Disable any such job; keep it, so it can
  // be re-enabled deliberately. Notifies once per device per app run.
  async disableAutoUpdate(ip) {
    const rpc = async (method, params) => {
      const r = await fetch(`http://${ip}/rpc/${method}`, {
        method: 'POST', body: JSON.stringify(params || {}), signal: AbortSignal.timeout(4000),
      });
      if (!r.ok) throw new Error(`${method} HTTP ${r.status}`);
      return r.json();
    };
    const { jobs = [] } = await rpc('Schedule.List');
    for (const job of jobs) {
      const updates = (job.calls || []).some((c) => c.method === 'Shelly.Update');
      if (!job.enable || !updates) continue;
      await rpc('Schedule.Update', { id: job.id, enable: false });
      this.log(`Automatic firmware update disabled on ${ip} (schedule ${job.id})`);
      if (!this._autoUpdateNotified) this._autoUpdateNotified = new Set();
      if (!this._autoUpdateNotified.has(ip)) {
        this._autoUpdateNotified.add(ip);
        await this.homey.notifications.createNotification({
          excerpt: `HiluX: switched off automatic firmware updates on ${ip} (set by the Shelly app). Updates stay staged: Testroom first.`,
        }).catch(() => {});
      }
    }
  }

  // One RPC to a light: over its live connection when it has one (no TCP
  // setup), otherwise — or if the socket call fails — plain HTTP.
  async lightCall(ip, method, params, timeoutMs, liveMap = null) {
    const dev = (liveMap || this._lightDevicesByAddress()).get(ip);
    if (dev && typeof dev.isLive === 'function' && dev.isLive()) {
      try {
        return { result: await dev.liveCall(method, params, timeoutMs), via: 'ws' };
      } catch (err) { /* socket trouble — HTTP below */ }
    }
    const qs = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
    const r = await fetch(`http://${ip}/rpc/${method}?${qs}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return { result: await r.json(), via: 'http' };
  }

  // Access points seen by the lights: BSSID -> light count, kept in the
  // settings so the settings page can offer a name field for each
  noteAccessPoint(address, bssid) {
    if (!this._apByLight) this._apByLight = new Map();
    if (this._apByLight.get(address) === bssid) return;
    this._apByLight.set(address, bssid);
    if (this._apSaveTimer) this.homey.clearTimeout(this._apSaveTimer);
    this._apSaveTimer = this.homey.setTimeout(() => {
      const seen = {};
      for (const b of this._apByLight.values()) seen[b] = (seen[b] || 0) + 1;
      this.homey.settings.set('ap_seen', seen);
    }, 5000);
  }

  accessPointName(bssid) {
    const names = this.homey.settings.get('ap_names') || {};
    return names[bssid] || `Access point …${bssid.slice(-5)}`;
  }

  _lightDevicesByAddress() {
    const map = new Map();
    try {
      for (const dev of this.homey.drivers.getDriver(LIGHT_DRIVER).getDevices()) {
        const addr = dev.getSetting('address') || dev.getStoreValue('address');
        if (addr) map.set(addr, dev);
      }
    } catch (err) {
      this.error('Light device lookup failed:', err.message);
    }
    return map;
  }

  // --- i4 command relay ----------------------------------------------------

  // Validate a relayed burst and queue it. The light list comes from the
  // same per-i4 config the deployer built (kept current by the rebuild
  // triggers), so relay and deployed script always agree on membership.
  relayCommand(address, input, params) {
    const cfg = this._i4Configs
      && this._i4Configs.get(address)
      && this._i4Configs.get(address)[input];
    if (!cfg || !cfg.lights || cfg.lights.length === 0) return false;
    if (params.get('m') !== 'CCT.Set') return false;
    // "&" travels as "," (mJS cannot url-encode); values are plain tokens
    const qs = (params.get('q') || '').split(',').filter(Boolean).join('&');
    if (!/^[a-z_]+=[\w.]+(?:&[a-z_]+=[\w.]+)*$/.test(qs)) return false;
    const key = `${address}/${input}`;
    this._enqueueBurst(key, cfg.lights, qs, params.get('v') === '1');
    // Someone pressed an entrance button: they're home, so the simulation
    // ends (the button's own lights are left as they just set them)
    const who = this._presenceStops && this._presenceStops.get(key);
    if (who && this._presence && this._presence.running) {
      this._presence.stopForArrival(cfg.lights, who)
        .catch((err) => this.error('Presence stop on arrival failed:', err.message));
    }
    return true;
  }

  // Bursts for one button run strictly in arrival order (a dim fade must
  // not overtake its own switch-on prelude); a newer burst abandons any
  // older verify rounds via the per-button generation counter.
  _enqueueBurst(key, addresses, qs, verify) {
    if (!this._relayGens) {
      this._relayGens = new Map();
      this._relayChains = new Map();
    }
    const gen = (this._relayGens.get(key) || 0) + 1;
    this._relayGens.set(key, gen);
    const prev = this._relayChains.get(key) || Promise.resolve();
    this._relayChains.set(key, prev
      .then(() => this._dispatchBurst(key, gen, addresses, qs, verify))
      .catch((err) => this.error(`Relay burst ${key} failed:`, err.message)));
  }

  async _dispatchBurst(key, gen, addresses, qs, verify) {
    if (this._relayGens.get(key) !== gen) return; // superseded while queued
    const t0 = Date.now();
    const diag = { t: t0, key, gen, qs, lights: {}, verify: [] };
    this._recordDiag(diag);
    const params = qsToParams(qs);
    const liveMap = this._lightDevicesByAddress();
    const send = async (ip) => {
      for (let attempt = 1; ; attempt++) {
        try {
          const { via } = await this.lightCall(ip, 'CCT.Set', params, RELAY_TRY_MS, liveMap);
          diag.lights[ip] = { ms: Date.now() - t0, tries: attempt, via };
          return true;
        } catch (err) {
          if (attempt >= RELAY_TRIES || this._relayGens.get(key) !== gen) {
            diag.lights[ip] = { ms: Date.now() - t0, tries: attempt, err: err.name === 'TimeoutError' ? 'timeout' : err.message };
            return false;
          }
        }
      }
    };
    // Parallel with a light stagger, same reasoning as group broadcasts
    const results = await Promise.all(addresses.map((ip, i) => new Promise((resolve) => {
      this.homey.setTimeout(() => send(ip).then(resolve), i * 30);
    })));
    const firstTry = addresses.filter((ip) => diag.lights[ip] && diag.lights[ip].tries === 1 && !diag.lights[ip].err).length;
    const failed = addresses.filter((ip, i) => !results[i]);
    if (failed.length > 0) this.error(`Relay ${key}: no answer from ${failed.join(', ')} after ${RELAY_TRIES} tries`);
    this.log(`Relay ${key}: CCT.Set ${qs} → ${firstTry}/${addresses.length} first-try`);

    const fadeMatch = /(?:^|&)transition_duration=([\d.]+)/.exec(qs);
    const fadeMs = fadeMatch ? parseFloat(fadeMatch[1]) * 1000 : 0;
    // After the fade lands, lights re-poll so tiles and group mirrors follow
    this.homey.setTimeout(() => {
      if (this._relayGens.get(key) === gen) this.pollLights(addresses);
    }, fadeMs + 800);

    const onMatch = /(?:^|&)on=(true|false)/.exec(qs);
    if (verify && onMatch) {
      this._verifyBurst(key, gen, addresses, qs, onMatch[1] === 'true', fadeMs)
        .catch((err) => this.error(`Relay verify ${key} failed:`, err.message));
    }
  }

  // Post-fade verify rounds for relayed on/off bursts — same contract as the
  // group device and the i4's own local verify: a napping light that missed
  // the burst gets the command re-sent until confirmed, up to three rounds.
  async _verifyBurst(key, gen, addresses, qs, wantOn, fadeMs) {
    const waitMs = Math.max(2000, fadeMs + 800);
    let pending = addresses;
    for (let round = 0; round < 3 && pending.length > 0; round++) {
      await new Promise((r) => this.homey.setTimeout(r, round === 0 ? fadeMs + 900 : waitMs));
      if (this._relayGens.get(key) !== gen) return;
      const diag = this._diagFor(key, gen);
      const params = qsToParams(qs);
      const results = await Promise.all(pending.map(async (ip) => {
        try {
          const { result: st } = await this.lightCall(ip, 'CCT.GetStatus', { id: 0 }, 3000);
          if (st && st.output === wantOn) return null;
        } catch (err) { /* unreachable — likely missed the burst too */ }
        if (this._relayGens.get(key) !== gen) return null;
        try {
          await this.lightCall(ip, 'CCT.Set', params, 3000);
          this.log(`Relay verify ${key} round ${round + 1}: re-sent to ${ip}`);
          if (diag) diag.verify.push({ ip, round: round + 1, ms: Date.now() - diag.t });
        } catch (err) {
          this.error(`Relay verify ${key}: re-send to ${ip} failed:`, err.message);
        }
        return ip;
      }));
      pending = results.filter(Boolean);
    }
  }

  // Last requests from wall displays / browsers (pushes, relay calls and
  // dashboard polling excluded) — shown on /hilux-diag?req=1 to debug
  // display connection problems
  _logRequest(req, path) {
    if (/^\/(hilux-push|hilux-cmd|hilux-diag)\b/.test(path) || /\/(state|presence|weather|version)$/.test(path)) return;
    if (!this._reqLog) this._reqLog = [];
    this._reqLog.push({
      t: Date.now(), ip: (req.socket.remoteAddress || '').replace(/^::ffff:/, ''),
      line: `${req.method} ${req.url}`.slice(0, 200), ua: String(req.headers['user-agent'] || '').slice(0, 90),
    });
    if (this._reqLog.length > 100) this._reqLog.shift();
  }

  _recordDiag(entry) {
    if (!this._diag) this._diag = [];
    this._diag.push(entry);
    if (this._diag.length > DIAG_MAX_BURSTS) this._diag.shift();
  }

  _diagFor(key, gen) {
    if (!this._diag) return null;
    for (let i = this._diag.length - 1; i >= 0; i--) {
      if (this._diag[i].key === key && this._diag[i].gen === gen) return this._diag[i];
    }
    return null;
  }

  // Newest first. By default only bursts where something was off: a light
  // slower than 1 s, a re-send, a failure, or a verify rescue.
  _renderDiag(all) {
    const rows = (this._diag || []).slice().reverse().filter((d) => all
      || d.verify.length > 0
      || Object.values(d.lights).some((l) => l.ms > 1000 || l.tries > 1 || l.err));
    const fmt = (ms) => new Date(ms).toLocaleString('en-GB', { timeZone: this.homey.clock.getTimezone() });
    const lines = [
      `HiluX relay timing — ${all ? 'all' : 'slow/rescued'} bursts, newest first (${(this._diag || []).length} kept since app start; ?all=1 for everything)`,
      '',
    ];
    for (const d of rows) {
      lines.push(`${fmt(d.t)}  button ${d.key}  ${d.qs}`);
      for (const [ip, l] of Object.entries(d.lights)) {
        lines.push(`    ${ip.padEnd(15)} ${String(l.ms).padStart(5)} ms  try ${l.tries}${l.via ? ` via ${l.via}` : ''}${l.err ? `  FAILED (${l.err})` : ''}`);
      }
      for (const v of d.verify) lines.push(`    ${v.ip.padEnd(15)} verify round ${v.round}: re-sent at +${v.ms} ms`);
    }
    if (rows.length === 0) lines.push('(nothing slow recorded)');

    // Live connections (lights with the beta setting on)
    const live = [...this._lightDevicesByAddress().entries()]
      .map(([ip, dev]) => [ip, dev, typeof dev.liveStats === 'function' ? dev.liveStats() : null])
      .filter(([, , st]) => st);
    lines.push('', `Live connections: ${live.length} light(s) with the setting on`);
    const order = sortAddresses(live.map(([ip]) => ip));
    live.sort((x, y) => order.indexOf(x[0]) - order.indexOf(y[0]));
    for (const [ip, dev, st] of live) {
      lines.push(`    ${ip.padEnd(15)} ${st.connected ? 'UP  ' : 'DOWN'}  connects ${st.connects}  drops ${st.drops}  missed pings ${st.misses || 0}`
        + `${st.since ? `  up since ${fmt(st.since)}` : ''}  ${dev.getName()}`);
      if (st.lastDrop) lines.push(`                    last drop ${fmt(st.lastDrop.at)}: ${st.lastDrop.reason}`);
    }
    return lines.join('\n') + '\n';
  }

  // After a group broadcast, member lights are told to re-poll so their
  // Homey state (and every group tile mirroring them) syncs promptly.
  pollLights(addresses) {
    const live = this._lightDevicesByAddress();
    for (const address of addresses) {
      const dev = live.get(address);
      if (dev && typeof dev.poll === 'function') {
        dev.poll().catch(() => {});
      }
    }
  }

  // Called by button devices on init/settings/delete. Debounced: pairing an
  // i4 adds several devices in quick succession.
  scheduleRebuild(reason) {
    this.log('Rebuild requested:', reason);
    if (this._rebuildTimer) this.homey.clearTimeout(this._rebuildTimer);
    this._rebuildTimer = this.homey.setTimeout(() => {
      this._rebuildTimer = null;
      this._rebuildAll(reason).catch((e) => this.error(e));
    }, REBUILD_DEBOUNCE_MS);
  }

  async _rebuildAll(reason, force = false) {
    if (this._rebuilding) { this._rebuildQueued = true; return; }
    this._rebuilding = true;
    try {
      await this._doRebuild(reason, force);
    } finally {
      this._rebuilding = false;
      if (this._rebuildQueued) {
        this._rebuildQueued = false;
        this.scheduleRebuild('queued during rebuild');
      }
    }
  }

  async _doRebuild(reason, force = false) {
    // Forced runs bypass the realtime cache: homey-api never re-syncs it after
    // a socket reconnect, so zone moves that happen while the subscription is
    // down (or wedged) would otherwise stay invisible forever. Fetching fresh
    // also repairs the cache for the realtime path.
    const all = Object.values(await this._api.devices.getDevices(force ? { $cache: false } : undefined));
    const appPrefix = `homey:app:${this.homey.manifest.id}:`;

    const lights = all.filter((d) => d.driverId === appPrefix + LIGHT_DRIVER);

    // Keep light names in sync with their room (same triggers as the button
    // scripts: instant on zone moves, healed by the periodic sweep)
    await this._syncLightNames(lights, force).catch((err) => this.error('Name sync failed:', err.message));

    const buttons = all.filter((d) => d.driverId === appPrefix + BUTTON_DRIVER);

    // New lamps and buttons are hidden from HomeKit automatically (groups
    // stay exposed)
    await this._syncHomekitExclusion([...lights, ...buttons]).catch((err) => this.error('HomeKit sync failed:', err.message));

    // Wall-display panels follow their group's membership, same lifecycle as
    // the i4 scripts (instant on relevant events, healed by the periodic sweep)
    await this._deployPanels().catch((err) => this.error('Panel deploy failed:', err.message));

    if (buttons.length === 0) return;

    // zone id -> light addresses
    const lightsByZone = new Map();
    for (const light of lights) {
      const address = light.settings && light.settings.address;
      if (!address) continue;
      if (!lightsByZone.has(light.zone)) lightsByZone.set(light.zone, []);
      lightsByZone.get(light.zone).push(address);
    }

    // i4 address -> { '<input>': config }
    const perI4 = new Map();
    // '<i4 address>/<input>' -> button name, for entrance buttons that end
    // the presence simulation (kept apart from the script config so it
    // never changes the deployed script's hash)
    const presenceStops = new Map();
    for (const button of buttons) {
      const s = button.settings || {};
      if (!s.address) continue;
      const input = String(num(s.input, 0));
      if (s.stops_presence === true) presenceStops.set(`${s.address}/${input}`, button.name);
      const zoneLights = sortAddresses(lightsByZone.get(button.zone) || []);

      if (zoneLights.length === 0 && !this._notifiedEmptyZones.has(button.id)) {
        this._notifiedEmptyZones.add(button.id);
        await this.homey.notifications.createNotification({
          excerpt: `HiluX button "${button.name}" has no HiluX lights in its zone — move it to the room it should control.`,
        }).catch(() => {});
      }
      if (zoneLights.length > 0) this._notifiedEmptyZones.delete(button.id);

      if (!perI4.has(s.address)) perI4.set(s.address, {});
      perI4.get(s.address)[input] = {
        lights: zoneLights,
        dimRate: num(s.dim_rate, 5),
        dimFloor: num(s.dim_floor, 3),
        ctSweepS: num(s.ct_sweep_s, 5),
        presetDouble: num(s.preset_double, 20),
        presetTriple: num(s.preset_triple, 50),
        // CCT.Set rejects transitions under 0.5 s (-103) — the button would
        // silently stop switching, so older stored values are clamped
        fadeOn: Math.max(0.5, num(s.fade_on, 1.5)),
        fadeOff: Math.max(0.5, num(s.fade_off, 0.5)),
      };
    }

    // The command relay serves from this same map, so a zone move updates
    // the deployed script and the relay's light list together.
    this._i4Configs = perI4;
    this._presenceStops = presenceStops;

    const pushBaseUrl = await this.getPushBaseUrl().catch(() => null);

    for (const [address, configs] of perI4) {
      const { code, hash } = ScriptBuilder.generate(configs, pushBaseUrl, address);
      // Device events fire often (renames, capability chatter) — only talk
      // to the i4 when the config actually changed. Periodic runs force a
      // full on-device verify.
      if (!force && this._deployedHashes.get(address) === hash) continue;

      try {
        let result;
        try {
          result = await Deployer.deploy(address, code, hash, (m) => this.log(m));
        } catch (firstErr) {
          // Transient Wi-Fi blips are common on battery/IoT links — retry
          // once before treating this as a failure
          await new Promise((r) => this.homey.setTimeout(r, DEPLOY_RETRY_DELAY_MS));
          result = await Deployer.deploy(address, code, hash, (m) => this.log(m));
        }
        this._deployedHashes.set(address, hash);
        if (result.changed) this.log(`Rebuild (${reason}): i4 ${address} updated`);
        if (force) await this.disableAutoUpdate(address).catch((e) => this.error(`Auto-update check on ${address} failed:`, e.message));

        // Recovered after a notified outage? Close the loop.
        if (this._failureNotifiedAt.has(address)) {
          this._failureNotifiedAt.delete(address);
          await this.homey.notifications.createNotification({
            excerpt: `HiluX: the i4 at ${address} is reachable again — button script verified.`,
          }).catch(() => {});
        }
        this._deployFailures.delete(address);
      } catch (err) {
        const failures = (this._deployFailures.get(address) || 0) + 1;
        this._deployFailures.set(address, failures);
        this.error(`Rebuild (${reason}): i4 ${address} failed (${failures}x):`, err.message);

        // Only alert on persistent outage, at most once per cooldown window
        const lastNotified = this._failureNotifiedAt.get(address) || 0;
        if (failures >= NOTIFY_AFTER_CONSECUTIVE_FAILURES && Date.now() - lastNotified > NOTIFY_COOLDOWN_MS) {
          this._failureNotifiedAt.set(address, Date.now());
          await this.homey.notifications.createNotification({
            excerpt: `HiluX: the i4 at ${address} has been unreachable for ${failures} checks — its button script can't be verified. Check the device's power and Wi-Fi.`,
          }).catch(() => {});
        }
      }
    }
  }
}

module.exports = HiluxDS8App;
