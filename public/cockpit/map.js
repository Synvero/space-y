/* Kartenabgleich mit OpenStreetMap: Wie weit ist die Position von Gleisen bzw. größeren Straßen entfernt?
 * Lädt Gleise und Hauptstraßen für ein Gebiet von ca. 6 x 7 km über die Overpass-API und prüft lokal.
 * An den Server geht nur der Kartenausschnitt (auf ~2 km gerundet), nie die genaue Position. */
window.CockpitMap = (() => {
  'use strict';

  const ENDPOINT = 'https://overpass-api.de/api/interpreter';
  const TILE_LAT = 0.02, TILE_LON = 0.03; // ca. 2,2 km
  const CELL = 0.002;                     // Rasterzelle für die Suche, ca. 200 m
  const MAX_DIST = 300;                   // weiter weg zählt als "nicht in der Nähe"
  const MIN_INTERVAL = 20000;             // höchstens alle 20 s eine Anfrage

  const M = {
    enabled: localStorage.getItem('cockpit.map') !== 'off',
    box: null,           // geladenes Gebiet {s, w, n, e}
    grid: new Map(),     // "zy:zx" -> [{k: 'rail'|'road', a: [lat, lon], b: [lat, lon]}]
    busy: false,
    nextTry: 0,
    backoff: 30000,
    error: null,
    segments: 0,
  };

  const key = (lat, lon) => `${Math.floor(lat / CELL)}:${Math.floor(lon / CELL)}`;

  function index(elements) {
    const grid = new Map();
    let n = 0;
    for (const el of elements) {
      if (el.type !== 'way' || !el.geometry || !el.tags) continue;
      const k = el.tags.railway ? 'rail' : 'road';
      for (let i = 1; i < el.geometry.length; i++) {
        const p = el.geometry[i - 1], q = el.geometry[i];
        const seg = { k, a: [p.lat, p.lon], b: [q.lat, q.lon] };
        const y0 = Math.floor(Math.min(p.lat, q.lat) / CELL), y1 = Math.floor(Math.max(p.lat, q.lat) / CELL);
        const x0 = Math.floor(Math.min(p.lon, q.lon) / CELL), x1 = Math.floor(Math.max(p.lon, q.lon) / CELL);
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
          const id = `${y}:${x}`;
          if (!grid.has(id)) grid.set(id, []);
          grid.get(id).push(seg);
        }
        n++;
      }
    }
    return { grid, n };
  }

  function needsFetch(lat, lon) {
    const b = M.box;
    if (!b) return true;
    const mLat = TILE_LAT * 0.4, mLon = TILE_LON * 0.4;
    return lat < b.s + mLat || lat > b.n - mLat || lon < b.w + mLon || lon > b.e - mLon;
  }

  async function load(lat, lon) {
    const ty = Math.floor(lat / TILE_LAT), tx = Math.floor(lon / TILE_LON);
    const b = { s: (ty - 1) * TILE_LAT, n: (ty + 2) * TILE_LAT, w: (tx - 1) * TILE_LON, e: (tx + 2) * TILE_LON };
    const bb = [b.s, b.w, b.n, b.e].map((x) => x.toFixed(3)).join(',');
    const q = `[out:json][timeout:25];(` +
      `way["railway"~"^(rail|light_rail|narrow_gauge)$"](${bb});` +
      `way["highway"~"^(motorway|trunk|primary|secondary)(_link)?$"](${bb});` +
      `);out geom qt;`;
    M.busy = true;
    try {
      const res = await fetch(ENDPOINT, { method: 'POST', body: new URLSearchParams({ data: q }) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const { grid, n } = index((await res.json()).elements || []);
      M.grid = grid; M.box = b; M.segments = n; M.error = null;
      M.backoff = 30000; M.nextTry = Date.now() + MIN_INTERVAL;
    } catch (e) {
      M.error = e.message || 'Fehler';
      M.nextTry = Date.now() + M.backoff;
      M.backoff = Math.min(M.backoff * 2, 600000);
    } finally {
      M.busy = false;
    }
  }

  function distToSeg(lat, lon, s) {
    const kx = 111320 * Math.cos((lat * Math.PI) / 180), ky = 110540;
    const ax = (s.a[1] - lon) * kx, ay = (s.a[0] - lat) * ky;
    const bx = (s.b[1] - lon) * kx, by = (s.b[0] - lat) * ky;
    const dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy;
    const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
    return Math.hypot(ax + t * dx, ay + t * dy);
  }

  /** Abstand in Metern zu Gleis und Straße ({rail, road}, Infinity = über 300 m), oder null ohne Kartendaten. */
  function check(lat, lon) {
    const b = M.box;
    if (!M.enabled || !b || lat < b.s || lat > b.n || lon < b.w || lon > b.e) return null;
    const r = { rail: Infinity, road: Infinity };
    const cy = Math.floor(lat / CELL), cx = Math.floor(lon / CELL), R = 2;
    for (let y = cy - R; y <= cy + R; y++) for (let x = cx - R; x <= cx + R; x++) {
      const segs = M.grid.get(`${y}:${x}`);
      if (!segs) continue;
      for (const s of segs) { const d = distToSeg(lat, lon, s); if (d < r[s.k]) r[s.k] = d; }
    }
    if (r.rail > MAX_DIST) r.rail = Infinity;
    if (r.road > MAX_DIST) r.road = Infinity;
    return r;
  }

  /** Bei jeder Position aufrufen: lädt nach, wenn man sich dem Rand des geladenen Gebiets nähert. */
  function update(lat, lon, skip) {
    if (!M.enabled || skip || M.busy || Date.now() < M.nextTry || !navigator.onLine) return;
    if (needsFetch(lat, lon)) load(lat, lon);
  }

  function setEnabled(on) {
    M.enabled = on;
    localStorage.setItem('cockpit.map', on ? 'on' : 'off');
    if (!on) { M.box = null; M.grid = new Map(); }
  }

  function status() {
    if (!M.enabled) return { state: 'off' };
    if (M.busy && !M.box) return { state: 'loading' };
    if (M.error && !M.box) return { state: 'error', error: M.error };
    if (!M.box) return { state: 'idle' };
    return { state: 'ready', error: M.error };
  }

  /** Liegt der Punkt an einem Verkehrsflughafen (mit IATA-Code)? Position auf ~1 km gerundet, Suchradius 4 km.
   *  Ergebnis: Name des Flughafens oder null. Wirft bei Netzwerkfehlern. */
  async function airportNear(lat, lon) {
    const q = `[out:json][timeout:25];nwr["aeroway"="aerodrome"]["iata"](around:4000,${lat.toFixed(2)},${lon.toFixed(2)});out tags 1;`;
    const res = await fetch(ENDPOINT, { method: 'POST', body: new URLSearchParams({ data: q }) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const el = ((await res.json()).elements || [])[0];
    return el ? (el.tags.name || el.tags.iata) : null;
  }

  return { check, update, airportNear, setEnabled, status, get enabled() { return M.enabled; } };
})();
