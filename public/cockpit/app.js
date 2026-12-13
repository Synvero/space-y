/* Cockpit: Geschwindigkeit + Verkehrsmittel-Erkennung (Auto / Zug / Flugzeug).
 * Reine Browser-App, keine Server-Calls. Daten bleiben auf dem Gerät. */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const KMH = 3.6;
  const MODES = ['car', 'train', 'plane'];
  const MODE_LABEL = { car: 'Auto', train: 'Zug', plane: 'Flugzeug' };

  const S = {
    fixes: [],          // {t, v (m/s), hdg, alt, acc}
    motion: [],         // {t, mag (m/s² inkl. Schwerkraft), lin (m/s² ohne)}
    running: false,
    watchId: null,
    sim: null,          // laufende Demo
    wakeLock: null,
    probs: { car: 1 / 3, train: 1 / 3, plane: 1 / 3 },
    mode: null,         // stabile Anzeige
    candidate: null,
    candidateSince: 0,
    reasons: [],
    maxKmh: 0,
    distM: 0,
    movingMs: 0,
    gaugeMax: 0,
    simVib: null,
    trip: { state: 'pending', name: null, tries: 0 }, // Startort der Fahrt: Flughafen oder nicht
  };

  /* ---------- Hilfsfunktionen ---------- */
  const median = (a) => {
    if (!a.length) return null;
    const s = [...a].sort((x, y) => x - y), m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const std = (a) => { const m = mean(a); return Math.sqrt(mean(a.map((x) => (x - m) ** 2))); };
  const rad = (d) => (d * Math.PI) / 180;
  const angDiff = (a, b) => { let d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };
  function haversine(a, b) {
    const R = 6371000, dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }
  function bearing(a, b) {
    const y = Math.sin(rad(b.lon - a.lon)) * Math.cos(rad(b.lat));
    const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lon - a.lon));
    return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  }
  const gauss = () => { let u = 0, v = 0; while (!u) u = Math.random(); while (!v) v = Math.random(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
  function toast(msg) { const el = $('toast'); el.textContent = msg; el.style.display = 'block'; clearTimeout(toast.t); toast.t = setTimeout(() => (el.style.display = 'none'), 5000); }

  /* ---------- Daten aufnehmen ---------- */
  function addFix(f) {
    const prev = S.fixes[S.fixes.length - 1];
    if (prev) {
      const dt = (f.t - prev.t) / 1000;
      if (dt <= 0) return;
      const vAvg = (f.v + prev.v) / 2;
      if (vAvg > 0.7 && dt < 30) { S.distM += vAvg * dt; S.movingMs += dt * 1000; }
    }
    S.fixes.push(f);
    const cutoff = f.t - 300000;
    while (S.fixes.length && S.fixes[0].t < cutoff) S.fixes.shift();
  }

  function onPosition(pos) {
    const c = pos.coords, t = Date.now();
    const cur = { t, lat: c.latitude, lon: c.longitude, acc: c.accuracy };
    const prev = S.fixes[S.fixes.length - 1];
    let v = Number.isFinite(c.speed) && c.speed >= 0 ? c.speed : null;
    let dist = 0;
    if (prev && prev.lat != null) {
      dist = haversine(prev, cur);
      const dt = (t - prev.t) / 1000;
      if (v == null && dt >= 0.5) v = dist > Math.min(c.accuracy, 30) ? dist / dt : 0;
    }
    cur.v = v ?? 0;
    cur.hdg = Number.isFinite(c.heading) && cur.v > 1 ? c.heading : (prev && prev.lat != null && dist > 15 ? bearing(prev, cur) : null);
    cur.alt = Number.isFinite(c.altitude) ? c.altitude : null;
    if (c.accuracy <= 50) cur.map = window.CockpitMap.check(cur.lat, cur.lon);
    window.CockpitMap.update(cur.lat, cur.lon, S.mode === 'plane' && S.probs.plane > 0.7); // im Flug kein Kartenabgleich
    addFix(cur);
    checkTripStart(cur);
  }

  /* Startort: Beginnt die Fahrt am Flughafen, ist "schnell" ein Flug, sonst ein Zug. */
  async function checkTripStart(f) {
    const T = S.trip;
    if (T.state !== 'pending' || f.acc > 100) return;
    if ((f.alt ?? 0) > 1000 || f.v * KMH > 150) { T.state = 'unknown'; T.why = 'Start unterwegs'; return; }
    if (!window.CockpitMap.enabled) { T.state = 'unknown'; T.why = 'Karte aus'; return; }
    T.state = 'checking';
    try {
      const name = await window.CockpitMap.airportNear(f.lat, f.lon);
      if (S.trip !== T) return; // inzwischen zurückgesetzt
      T.state = name ? 'airport' : 'none'; T.name = name;
    } catch {
      if (S.trip !== T) return;
      T.tries++;
      if (T.tries >= 3) { T.state = 'unknown'; T.why = 'Karte nicht erreichbar'; }
      else setTimeout(() => { if (S.trip === T) T.state = 'pending'; }, 15000);
    }
  }

  function applyTripStart(F, P, R) {
    const hardPlane = F.v > 400 || (F.alt ?? 0) > 3000; // eindeutig Flug, egal wo gestartet
    const onTracks = F.rail != null && F.rail > 0.8;      // eindeutig auf Gleisen (z. B. ICE ab Flughafenbahnhof)
    if (S.trip.state === 'none' && !hardPlane && P.plane > 0.01) {
      P.train += P.plane; P.plane = 0;
      R.push({ pos: true, text: 'Start nicht am Flughafen: schnell heißt Zug → Zug' });
    } else if (S.trip.state === 'airport' && !onTracks && P.train > 0.01) {
      P.plane += P.train; P.train = 0;
      R.push({ pos: true, text: `Start am Flughafen ${S.trip.name}: schnell heißt Flug → Flugzeug` });
    }
  }

  function onPosError(err) {
    if (err.code === 1) toast('GPS-Zugriff verweigert. In den Browser-Einstellungen Standort erlauben.');
    else if (err.code === 3) { /* Timeout: kommt im Tunnel/Flugzeug vor, Anzeige zeigt "kein Signal" */ }
    else toast('GPS-Fehler: ' + err.message);
  }

  function onMotion(e) {
    if (S.sim) return;
    const g = e.accelerationIncludingGravity, a = e.acceleration;
    if (!g || g.x == null) return;
    const mag = Math.hypot(g.x, g.y, g.z);
    const lin = a && a.x != null ? Math.hypot(a.x, a.y, a.z) : Math.abs(mag - 9.81);
    const t = Date.now();
    S.motion.push({ t, mag, lin });
    while (S.motion.length && S.motion[0].t < t - 10000) S.motion.shift();
  }

  /* ---------- Merkmale + Klassifikation ---------- */
  function features(now) {
    const w = S.fixes.filter((f) => f.t > now - 60000);
    if (w.length < 3) return null;
    const kmh = w.map((f) => f.v * KMH);
    // Tempo-Schwankung um den Trend (gleichmäßiges Beschleunigen zählt nicht als Schwankung)
    const ts = w.map((f) => (f.t - w[0].t) / 1000), mt = mean(ts), mk = mean(kmh);
    const den = ts.reduce((s, x) => s + (x - mt) ** 2, 0);
    const slope = den > 0 ? ts.reduce((s, x, i) => s + (x - mt) * (kmh[i] - mk), 0) / den : 0;
    const vStd = std(kmh.map((k, i) => k - (mk + slope * (ts[i] - mt))));
    const vNow = median(w.filter((f) => f.t > now - 10000).map((f) => f.v * KMH)) ?? 0;
    const F = { n: w.length, v: median(kmh), vNow, vStd, alt: null, vs: null, accRms: null, turn: null, stops: 0, vib: null, rail: null, road: null, mapN: 0 };

    const accs = [], turns = [];
    for (let i = 1; i < w.length; i++) {
      const dt = (w[i].t - w[i - 1].t) / 1000;
      if (dt < 0.3 || dt > 10) continue;
      accs.push((w[i].v - w[i - 1].v) / dt);
      if (w[i].hdg != null && w[i - 1].hdg != null && w[i].v > 5 && w[i - 1].v > 5) turns.push(angDiff(w[i].hdg, w[i - 1].hdg) / dt);
    }
    if (accs.length >= 3) F.accRms = Math.sqrt(mean(accs.map((a) => a * a)));
    if (turns.length >= 3) F.turn = median(turns);

    const withAlt = S.fixes.filter((f) => f.alt != null && f.t > now - 30000);
    if (withAlt.length) F.alt = withAlt[withAlt.length - 1].alt;
    if (withAlt.length >= 5) { // lineare Regression Höhe über Zeit
      const ts = withAlt.map((f) => (f.t - withAlt[0].t) / 1000), as = withAlt.map((f) => f.alt);
      const mt = mean(ts), ma = mean(as);
      const den = ts.reduce((s, x) => s + (x - mt) ** 2, 0);
      if (den > 0) F.vs = ts.reduce((s, x, i) => s + (x - mt) * (as[i] - ma), 0) / den;
    }

    let moving = false; // Stopps der letzten 5 Minuten zählen
    for (const f of S.fixes) {
      const k = f.v * KMH;
      if (moving && k < 3) { F.stops++; moving = false; } else if (k > 15) moving = true;
    }

    // Kartenabgleich: Anteil der Positionen direkt an Gleisen bzw. Hauptstraßen
    const mapped = w.filter((f) => f.map && f.v > 5);
    if (mapped.length >= 5) {
      const near = (d, f) => d <= Math.max(25, f.acc * 1.2);
      F.mapN = mapped.length;
      F.rail = mapped.filter((f) => near(f.map.rail, f)).length / mapped.length;
      F.road = mapped.filter((f) => near(f.map.road, f)).length / mapped.length;
    }

    if (S.sim) F.vib = S.simVib;
    else if (S.motion.length > 30) F.vib = std(S.motion.map((m) => m.mag));
    return F;
  }

  function classify(F) {
    const L = { car: 0.5, train: 0, plane: -2 }; // Grundannahme: Auto am häufigsten, Flug selten
    const R = [];
    const add = (m, x, why) => { L[m] += x; if (why) R.push({ pos: x > 0, text: `${why} → ${x > 0 ? '' : 'gegen '}${MODE_LABEL[m]}` }); };
    const v = F.v;

    if (v > 400) add('plane', 6, `Tempo ${v.toFixed(0)} km/h: schneller als jeder Zug`);
    else if (v > 250) { add('plane', 2.5, 'über 250 km/h: Hochgeschwindigkeitszug oder Flugzeug'); add('train', 2); add('car', -3); }
    else if (v > 180) { add('train', 1.5, 'über 180 km/h: eher Zug'); add('car', -0.5); }

    if (F.alt != null) {
      if (F.alt > 3000) add('plane', 5, `Höhe ${F.alt.toFixed(0)} m`);
      else if (F.alt > 1500) add('plane', 1, `Höhe ${F.alt.toFixed(0)} m (Gebirge oder Flug)`);
    }
    if (F.vs != null) {
      if (Math.abs(F.vs) > 5 && v > 150) add('plane', 3, `Steig-/Sinkrate ${F.vs.toFixed(1)} m/s`);
      else if (Math.abs(F.vs) > 2.5 && v > 100) add('plane', 1, `deutliche Höhenänderung (${F.vs.toFixed(1)} m/s)`);
    }

    if (F.vNow > 40) {
      if (F.vStd < 2.5) add('train', 1.2, `sehr konstantes Tempo (±${F.vStd.toFixed(1)} km/h)`);
      else if (F.vStd > 8) add('car', 1, `schwankendes Tempo (±${F.vStd.toFixed(0)} km/h)`);
    }
    if (F.accRms != null) {
      if (F.accRms > 0.9) add('car', 1.2, `kräftiges Beschleunigen/Bremsen (${F.accRms.toFixed(2)} m/s²)`);
      else if (F.accRms < 0.35 && v > 40) add('train', 0.8, 'sanfte Beschleunigung');
    }
    if (F.turn != null) {
      if (F.turn > 3) add('car', 1.5, `häufige Richtungswechsel (${F.turn.toFixed(1)}°/s)`);
      else if (F.turn < 0.8 && v > 60) add('train', 0.6, 'fast keine Kurven');
    }
    if (F.stops >= 3) add('car', 1, `${F.stops} Stopps in 5 Minuten (Stop-and-go)`);
    if (F.rail != null) {
      const pct = (x) => Math.round(x * 100) + ' %';
      if (F.rail > 0.8 && F.road < 0.3) add('train', 3, `${pct(F.rail)} der Positionen direkt auf Gleisen (Karte)`);
      else if (F.road > 0.8 && F.rail < 0.2) add('car', 2.5, `auf Hauptstraße, keine Gleise in der Nähe (Karte)`);
      else if (F.rail > 0.6 && F.road > 0.6) R.push({ pos: false, text: 'Straße und Gleise laufen parallel: Karte hilft hier nicht' });
      else if (F.rail < 0.1 && F.road < 0.1 && F.v > 30 && F.v < 200) add('car', 0.8, 'weder Gleis noch Hauptstraße in der Nähe: eher Nebenstraße');
    }
    if (F.vib != null) {
      if (F.vib > 1.2) add('car', 0.5, 'starke Vibration (Straße)');
      else if (F.vib < 0.35) { add('train', 0.3); add('plane', 0.3, 'sehr ruhige Lage'); }
    }

    const mx = Math.max(...MODES.map((m) => L[m]));
    const ex = MODES.map((m) => Math.exp(L[m] - mx)), sum = ex.reduce((a, b) => a + b, 0);
    const P = {}; MODES.forEach((m, i) => (P[m] = ex[i] / sum));
    return { P, R };
  }

  function updateClassification(now) {
    const F = features(now);
    S.F = F;
    if (!F) return;
    if (F.vNow < 8) { S.still = true; return; } // Stillstand/zu Fuß: letzte Erkennung halten
    S.still = false;
    const { P, R } = classify(F);
    applyTripStart(F, P, R);
    for (const m of MODES) S.probs[m] = S.probs[m] * 0.6 + P[m] * 0.4; // glätten
    S.reasons = R;
    const lead = MODES.reduce((a, b) => (S.probs[a] >= S.probs[b] ? a : b));
    if (lead !== S.candidate) { S.candidate = lead; S.candidateSince = now; }
    if ((!S.mode && F.n >= 8) || (S.mode && lead !== S.mode && S.probs[lead] > 0.45 && now - S.candidateSince > 6000)) S.mode = lead;
  }

  /* ---------- Tacho ---------- */
  const CX = 150, CY = 140, RAD = 118, A0 = 135, SWEEP = 270;
  const pt = (deg, r) => [CX + r * Math.cos(rad(deg)), CY + r * Math.sin(rad(deg))];
  function arc(r, a1, a2) {
    const [x1, y1] = pt(a1, r), [x2, y2] = pt(a2, r);
    return `M${x1.toFixed(1)} ${y1.toFixed(1)} A${r} ${r} 0 ${a2 - a1 > 180 ? 1 : 0} 1 ${x2.toFixed(1)} ${y2.toFixed(1)}`;
  }
  function buildGauge(max) {
    S.gaugeMax = max;
    const step = max <= 200 ? 20 : max <= 400 ? 50 : 100;
    let s = `<path d="${arc(RAD, A0, A0 + SWEEP)}" stroke="#1B2531" stroke-width="10" fill="none" stroke-linecap="round"/>`;
    s += `<path id="gArc" d="" stroke="#2BE36C" stroke-width="10" fill="none" stroke-linecap="round" style="filter:drop-shadow(0 0 6px rgba(43,227,108,.6))"/>`;
    for (let v = 0; v <= max + 0.01; v += step / 2) {
      const major = Math.abs(v / step - Math.round(v / step)) < 1e-6, a = A0 + (SWEEP * v) / max;
      const [x1, y1] = pt(a, RAD - 10), [x2, y2] = pt(a, RAD - (major ? 22 : 16));
      s += `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${major ? '#8A94B0' : '#3a4658'}" stroke-width="${major ? 2 : 1}"/>`;
      if (major) { const [tx, ty] = pt(a, RAD - 36); s += `<text x="${tx.toFixed(1)}" y="${(ty + 4).toFixed(1)}" fill="#8A94B0" font-size="11" text-anchor="middle" font-family="ui-monospace,monospace">${v}</text>`; }
    }
    s += `<g id="gNeedle"><line x1="${CX + RAD - 52}" y1="${CY}" x2="${CX + RAD + 6}" y2="${CY}" stroke="#E8EDF4" stroke-width="4" stroke-linecap="round"/></g>`;
    $('gauge').innerHTML = s;
  }
  function gaugeMaxFor(kmh) {
    const floor = S.mode === 'plane' ? 1000 : S.mode === 'train' ? 350 : 200;
    return [200, 300, 400, 600, 1000, 1200].find((m) => m >= Math.max(floor, kmh * 1.1)) || 1200;
  }

  /* ---------- Anzeige ---------- */
  const CARD = ['N', 'NO', 'O', 'SO', 'S', 'SW', 'W', 'NW'];
  function render(now) {
    const last = S.fixes[S.fixes.length - 1];
    const recent = S.fixes.filter((f) => f.t > now - 4000);
    const kmh = recent.length ? median(recent.map((f) => f.v * KMH)) : 0;
    if (recent.length >= 2) S.maxKmh = Math.max(S.maxKmh, kmh);

    // GPS-Status
    const dot = $('gpsDot'), txt = $('gpsText');
    dot.className = 'dot';
    if (S.sim) { dot.classList.add('warn'); txt.textContent = 'DEMO'; }
    else if (!S.running) txt.textContent = 'GPS aus';
    else if (!last || now - last.t > 10000) { dot.classList.add('err'); txt.textContent = last ? 'kein Signal' : 'suche GPS …'; }
    else { dot.classList.add(last.acc < 30 ? 'ok' : 'warn'); txt.textContent = 'GPS'; }

    // Tacho
    const gm = gaugeMaxFor(kmh);
    if (gm !== S.gaugeMax) buildGauge(gm);
    const frac = Math.min(kmh / S.gaugeMax, 1), ang = A0 + SWEEP * frac;
    $('gNeedle').setAttribute('transform', `rotate(${ang.toFixed(2)} ${CX} ${CY})`);
    $('gArc').setAttribute('d', frac > 0.002 ? arc(RAD, A0, ang) : '');
    $('speed').textContent = Math.round(kmh);

    // Instrumente
    const F = S.F;
    const set = (id, v, unit) => ($(id).innerHTML = v + (unit ? `<small>${unit}</small>` : ''));
    set('alt', last && last.alt != null ? Math.round(last.alt).toLocaleString('de-DE') : '–', 'm');
    set('vs', F && F.vs != null ? (F.vs > 0 ? '+' : '') + F.vs.toFixed(1) : '–', 'm/s');
    const h = last && last.hdg != null ? last.hdg : null;
    set('hdg', h != null ? `${Math.round(h)}° ${CARD[Math.round(h / 45) % 8]}` : '–');
    const w60 = S.fixes.filter((f) => f.t > now - 60000);
    set('avg', w60.length ? Math.round(mean(w60.map((f) => f.v * KMH))) : '–', 'km/h');
    set('max', Math.round(S.maxKmh), 'km/h');
    set('dist', (S.distM / 1000).toFixed(S.distM < 100000 ? 1 : 0).replace('.', ','), 'km');
    const sec = Math.floor(S.movingMs / 1000);
    set('time', sec >= 3600 ? `${Math.floor(sec / 3600)}:${String(Math.floor(sec / 60) % 60).padStart(2, '0')} h` : `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`);
    set('accu', last && last.acc != null ? Math.round(last.acc) : '–', 'm');
    let g = null;
    if (S.sim) g = 1 + Math.abs(gauss()) * (S.simVib || 0) * 0.02;
    else { const m = S.motion.filter((x) => x.t > now - 1000); if (m.length) g = Math.sqrt(1 + (Math.max(...m.map((x) => x.lin)) / 9.81) ** 2); }
    set('g', g != null ? g.toFixed(2) : '–', 'g');

    // Modus
    for (const m of MODES) {
      const el = $('m-' + m), p = S.probs[m];
      el.classList.toggle('on', S.mode === m);
      el.querySelector('.bar i').style.width = S.mode ? (p * 100).toFixed(0) + '%' : '0';
      el.querySelector('.p').textContent = S.mode ? (p * 100).toFixed(0) + ' %' : '–';
    }
    const vd = $('verdict');
    if (!S.running && !S.sim) vd.textContent = 'Start drücken, GPS freigeben.';
    else if (!F) vd.textContent = 'Sammle Daten …';
    else if (S.still) vd.innerHTML = S.mode ? `Stillstand / zu Fuß. Zuletzt erkannt: <b>${MODE_LABEL[S.mode]}</b>` : 'Stillstand / zu Fuß. Warte auf Fahrt …';
    else if (S.mode) {
      const p = S.probs[S.mode];
      vd.innerHTML = `Du bist vermutlich im <b>${MODE_LABEL[S.mode]}</b> · ${p > 0.75 ? 'sicher' : p > 0.5 ? 'wahrscheinlich' : 'unsicher'}`;
    } else vd.textContent = 'Sammle Daten …';
    const ms = window.CockpitMap.status(), mm = $('mapline');
    const fmt = (d) => (d === Infinity ? '> 300 m' : Math.round(d) + ' m');
    if (ms.state === 'off') mm.textContent = 'Karte aus';
    else if (S.sim) mm.textContent = 'Karte: nicht im Demo-Modus';
    else if (ms.state === 'loading') mm.textContent = 'Karte: lädt Gleise und Straßen …';
    else if (ms.state === 'error') mm.textContent = `Karte: nicht erreichbar (${ms.error}), neuer Versuch später`;
    else if (ms.state === 'idle') mm.textContent = 'Karte: wartet auf GPS';
    else if (last && last.map) mm.textContent = `Karte: Gleis ${fmt(last.map.rail)} · Hauptstraße ${fmt(last.map.road)}`;
    else mm.textContent = 'Karte: geladen, Position zu ungenau';
    const T = S.trip;
    if (!S.sim && (S.running || T.state !== 'pending')) mm.textContent += ' · Start: ' + ({
      pending: 'wartet auf GPS', checking: 'prüfe Flughafen …', airport: `Flughafen ${T.name}`,
      none: 'kein Flughafen', unknown: `unbekannt (${T.why})` })[T.state];
    $('why').innerHTML = S.reasons.length
      ? S.reasons.map((r) => `<li class="${r.pos ? 'pos' : 'neg'}">${r.text}</li>`).join('')
      : '<li>Noch keine eindeutigen Merkmale.</li>';
  }

  /* ---------- Start / Stopp ---------- */
  async function requestWakeLock() {
    try { if ('wakeLock' in navigator) S.wakeLock = await navigator.wakeLock.request('screen'); } catch { /* optional */ }
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && (S.running || S.sim)) requestWakeLock(); });

  async function start() {
    if (!window.isSecureContext) { toast('GPS braucht HTTPS. Seite über https:// öffnen.'); return; }
    if (!('geolocation' in navigator)) { toast('Dieses Gerät hat kein GPS im Browser.'); return; }
    stopSim();
    $('demoSel').value = '';
    // iOS verlangt die Freigabe für Bewegungssensoren aus einem Tap heraus
    if (typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function') {
      try { await DeviceMotionEvent.requestPermission(); } catch { /* ohne Sensoren weiter */ }
    }
    window.addEventListener('devicemotion', onMotion);
    S.watchId = navigator.geolocation.watchPosition(onPosition, onPosError, { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 });
    S.running = true;
    requestWakeLock();
    $('startBtn').textContent = 'Stopp';
    $('startBtn').classList.remove('primary');
  }
  function stop() {
    if (S.watchId != null) navigator.geolocation.clearWatch(S.watchId);
    window.removeEventListener('devicemotion', onMotion);
    S.watchId = null; S.running = false;
    if (S.wakeLock) { S.wakeLock.release().catch(() => {}); S.wakeLock = null; }
    $('startBtn').textContent = 'Start';
    $('startBtn').classList.add('primary');
  }
  function reset() {
    Object.assign(S, { fixes: [], motion: [], probs: { car: 1 / 3, train: 1 / 3, plane: 1 / 3 }, mode: null, candidate: null, reasons: [], maxKmh: 0, distM: 0, movingMs: 0, F: null, still: false, trip: { state: 'pending', name: null, tries: 0 } });
  }

  /* ---------- Demo (simulierte Fahrten zum Ausprobieren) ---------- */
  const SCEN = {
    car(t, st) { // Stadt mit Ampeln, dann Landstraße
      const c = t % 70;
      let v;
      if (t > 210) v = 95 + 12 * Math.sin(t / 9) + 6 * gauss();
      else v = c < 12 ? 0 : c < 22 ? (c - 12) * 5 : c < 58 ? 50 + 7 * Math.sin(t / 4) + 3 * gauss() : Math.max(0, 50 - (c - 58) * 5);
      if (c === 12 && t <= 210) st.hdg += (Math.random() < 0.5 ? 90 : -90);
      st.hdg += 4 * gauss();
      return { v: Math.max(0, v) / KMH, alt: 240 + 3 * Math.sin(t / 30), vib: 1.4 };
    },
    train(t, st) { // ICE: sanft auf 250 km/h, dann konstant
      const v = Math.min(250, 40 + t * 1.6) + 0.8 * gauss();
      st.hdg += 0.15 * gauss();
      return { v: v / KMH, alt: 120 + 0.5 * gauss(), vib: 0.6 };
    },
    plane(t, st) { // Steigflug nach dem Start
      const v = Math.min(880, 320 + t * 3) + 3 * gauss();
      st.hdg += 0.2 * gauss();
      return { v: v / KMH, alt: Math.min(11000, 1500 + t * 12), vib: 0.25 };
    },
  };
  function startSim(kind) {
    stop(); stopSim(); reset();
    const st = { hdg: 70, t: 0 };
    S.sim = setInterval(() => {
      const r = SCEN[kind](st.t, st);
      st.hdg = (st.hdg + 360) % 360;
      S.simVib = r.vib;
      addFix({ t: Date.now(), v: r.v, hdg: r.v > 1 ? st.hdg : null, alt: r.alt, acc: 5 });
      st.t++;
    }, 1000);
    requestWakeLock();
  }
  function stopSim() { if (S.sim) { clearInterval(S.sim); S.sim = null; } }

  $('startBtn').addEventListener('click', () => (S.running ? stop() : start()));
  $('mapToggle').checked = window.CockpitMap.enabled;
  $('mapToggle').addEventListener('change', (e) => window.CockpitMap.setEnabled(e.target.checked));
  $('resetBtn').addEventListener('click', () => { reset(); render(Date.now()); });
  $('demoSel').addEventListener('change', (e) => { const k = e.target.value; if (k) startSim(k); else stopSim(); });

  /* ---------- Hauptschleife ---------- */
  buildGauge(200);
  setInterval(() => { const now = Date.now(); updateClassification(now); render(now); }, 1000);
  render(Date.now());

  if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
