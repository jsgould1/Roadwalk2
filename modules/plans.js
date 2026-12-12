/* ============================================================================
   RoadWalk 2 — PLANS (v1 scaffold)
   ----------------------------------------------------------------------------
   A sibling PAGE (plans.html) in the SAME origin as the inspection app, so it
   reads the SAME IndexedDB the main app writes — no bridge, no re-upload:
     • roadwalk2-active-v1 / active-project / 'bundle'  → park + routes/lots
     • RoadWalk2GeoPhotos_v1 / geophotos               → tagged field photos

   v1 scope (deliberately lean — we iterate from here):
     • left nav: the loaded park's routes/lots, each with its photo count
       (proves the shared-photo cross-reference works), multi-select for later
       batch print, single-click opens the route
     • live Leaflet workspace: selected route over Esri aerial, opacity slider
       (reuses the imagery pattern already in the app; OneMap/Nearmap next)
     • 11x17 sheet preview: FHWA-style border + titleblock + the route shape
       drawn in paper space
     • Print the sheet

   NOT YET (next iterations, tracked in the running list):
     • centerline → buffered-to-width pavement shape (CARL build_sheets.py math)
     • georeferenced aerial raster inside the sheet (exportImage at bbox/DPI)
     • stationing + ticks, leader callouts, FTR data import
     • multi-section composition (main road + Y-legs on one sheet)
     • vector drawing + vertex editing of incoming lot-limit linework
     • DXF export, NC OneMap + Nearmap bases via the shared registry
   ========================================================================== */
(function () {
  'use strict';

  // ---- shared-DB readers (self-contained; no index.html dependency) ---------
  function openDB(name) {
    return new Promise(function (res, rej) {
      var rq = indexedDB.open(name);            // no version → open existing as-is
      rq.onsuccess = function (e) { res(e.target.result); };
      rq.onerror   = function (e) { rej(e.target.error); };
    });
  }
  function readBundle() {
    return openDB('roadwalk2-active-v1').then(function (db) {
      if (!db.objectStoreNames.contains('active-project')) return null;
      return new Promise(function (res) {
        var rq = db.transaction('active-project', 'readonly')
                   .objectStore('active-project').get('bundle');
        rq.onsuccess = function (e) { res(e.target.result || null); };
        rq.onerror   = function () { res(null); };
      });
    }).catch(function () { return null; });
  }
  function readPhotos() {
    return openDB('RoadWalk2GeoPhotos_v1').then(function (db) {
      if (!db.objectStoreNames.contains('geophotos')) return [];
      return new Promise(function (res) {
        var rq = db.transaction('geophotos', 'readonly')
                   .objectStore('geophotos').getAll();
        rq.onsuccess = function (e) { res(e.target.result || []); };
        rq.onerror   = function () { res([]); };
      });
    }).catch(function () { return []; });
  }
  // Cycle 6 0.02-mi segments: the RIP module's cache (roadwalk2_rip/rip/'active').
  function readC6() {
    return openDB('roadwalk2_rip').then(function (db) {
      if (!db.objectStoreNames.contains('rip')) return [];
      return new Promise(function (res) {
        var rq = db.transaction('rip', 'readonly').objectStore('rip').get('active');
        rq.onsuccess = function (e) { var r = e.target.result; res((r && r.segments) || []); };
        rq.onerror   = function () { res([]); };
      });
    }).catch(function () { return []; });
  }
  // Cycle 7 0.02-mi segments: cached per park (roadwalk2_rip_c7/c7/<park>). Sparse
  // — ongoing collection, so many parks/routes have none (then we use Cycle 6).
  function readC7(park) {
    return openDB('roadwalk2_rip_c7').then(function (db) {
      if (!db.objectStoreNames.contains('c7')) return [];
      return new Promise(function (res) {
        var st = db.transaction('c7', 'readonly').objectStore('c7');
        var rq = st.get(park);
        rq.onsuccess = function (e) {
          var r = e.target.result;
          if (r && r.segs) return res(r.segs);
          var all = st.getAll && st.getAll();        // fallback: the one cached park
          if (!all) return res([]);
          all.onsuccess = function (ev) { var a = ev.target.result || []; res((a[0] && a[0].segs) || []); };
          all.onerror = function () { res([]); };
        };
        rq.onerror = function () { res([]); };
      });
    }).catch(function () { return []; });
  }
  function num(v) { var n = parseFloat(v); return isFinite(n) ? n : 0; }
  function indexByRoute(segs) {
    var m = {};
    (segs || []).forEach(function (s) { var k = s.ROUTE_IDENT; if (k) (m[k] || (m[k] = [])).push(s); });
    Object.keys(m).forEach(function (k) {
      m[k].sort(function (a, b) { return (a.BEG_MP || 0) - (b.BEG_MP || 0); });
    });
    return m;
  }

  // ---- state ----------------------------------------------------------------
  var S = { park: '', sections: [], counts: {}, selId: null, map: null,
            baseLayer: null, geoLayer: null, c6: {}, c7: {}, widthExag: 1, widthSrc: '',
            ftrPark: '', ftrFiles: [],
            callouts: [], selCallout: null, addMode: false,
            layout: '1', panels: [], activePanel: 0, stripN: 2, coCache: {}, lwCache: {}, linework: [],
            planView: { rot: null, sc: null, center: null }, planProj: null };

  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  // A section's ident (road or lot) as used for photo tagging + titleblock.
  function identOf(s) { return s.project_code || s.route_id || s.id || ''; }
  function isArea(s) { return s.type === 'area'; }

  // ---- bootstrap ------------------------------------------------------------
  function buildCounts(photos) {
    var c = {};
    (photos || []).forEach(function (p) {
      [p && p.rip_route, p && p.rip_lot].forEach(function (k) { if (k) c[k] = (c[k] || 0) + 1; });
    });
    S.counts = c;
  }
  // Switch the whole page to a cached park.
  function applyPark(rec) {
    S.park = rec.name || rec.park || '';
    S.ftrPark = rec.park || '';
    S.sections = (rec.sections || []).slice();
    S.c6 = indexByRoute(rec.segments || []);
    S.c7 = {}; S.selId = null; S.selCallout = null; S.callouts = []; S.coCache = {}; S.lwCache = {}; S.linework = []; closeCalloutEditor();
    S.layout = '1'; S.panels = []; S.activePanel = 0; closePanelControls();
    var lsel = $('pl-layout'); if (lsel) lsel.value = '1';
    var pk = $('pl-park'); if (pk) pk.textContent = S.park;
    var sel = $('pl-park-sel'); if (sel && rec.park) sel.value = rec.park;
    if (!S.map) initMap();
    renderSheet(null);
    renderNav();
    readFTR(S.ftrPark).then(function (files) { S.ftrFiles = files || []; renderFTRPane(0); });
    readC7(S.ftrPark).then(function (c7) {
      S.c7 = indexByRoute(c7);
      if (S.selId) { var s = S.sections.find(function (x) { return x.id === S.selId; }); if (s) renderSheet(s); }
    });
    // restore any saved composed sheet for this park
    readComposition(S.ftrPark).then(function (comp) {
      if (comp && comp.layout && comp.layout !== '1' && comp.panels && comp.panels.length) {
        S.layout = comp.layout; S.stripN = comp.stripN || 2; S.panels = comp.panels; S.activePanel = 0;
        var ls = $('pl-layout'); if (ls && comp.layout !== 'strip') ls.value = S.layout;
        renderComposedSheet();
      }
    });
  }
  function refreshParkSelector(preferKey) {
    return readParks().then(function (parks) {
      var sel = $('pl-park-sel'); if (!sel) return null;
      parks.sort(function (a, b) { return (a.park || '') < (b.park || '') ? -1 : 1; });
      function label(p) {
        var n = (p.name || p.park || '').trim(), code = (p.park || '').trim();
        return (!n || n.toUpperCase().indexOf(code.toUpperCase()) === 0) ? (n || code) : (code + ' — ' + n);
      }
      sel.innerHTML = parks.length
        ? parks.map(function (p) { return '<option value="' + esc(p.park) + '">' + esc(label(p)) + '</option>'; }).join('')
        : '<option value="">(no parks yet)</option>';
      var chosen = parks.filter(function (p) { return p.park === preferKey; })[0] || parks[0] || null;
      if (chosen) sel.value = chosen.park;
      return chosen;
    });
  }
  function initComposer() {
    var sel = $('pl-layout');
    if (sel) sel.addEventListener('change', function () {
      S.layout = sel.value; S.activePanel = 0;
      if (S.layout === '1') {
        closePanelControls();
        var s = S.selId ? S.sections.find(function (x) { return x.id === S.selId; }) : null;
        renderSheet(s || null);
      } else {
        var rects = panelRects(S.layout); S.panels = [];
        for (var i = 0; i < rects.length; i++) S.panels[i] = null;
        if (S.selId) S.panels[0] = { routeId: S.selId, view: null };   // seed first panel
        renderComposedSheet();
      }
      saveComposition();
    });
    var spl = $('pl-split');
    if (spl) spl.addEventListener('change', function () {
      var n = parseInt(spl.value, 10); spl.value = '';
      if (!(n >= 2)) return;
      var rid = null;
      if (S.layout !== '1' && S.panels[S.activePanel]) rid = panelObj(S.panels[S.activePanel]).routeId;
      else if (S.selId) rid = S.selId;
      splitRouteStrip(rid, n);
    });
  }
  // Split one route into n stacked station-windows (strip) with match lines.
  function splitRouteStrip(routeId, n) {
    if (!routeId) { alert('Pick a route first (select it, or put it in a panel), then split.'); return; }
    S.layout = 'strip'; S.stripN = n; S.activePanel = 0; S.panels = [];
    for (var i = 0; i < n; i++) S.panels[i] = { routeId: routeId, seg: { s: i / n, e: (i + 1) / n }, view: null };
    var ls = $('pl-layout'); if (ls) ls.value = '1';   // strip isn't a layout-menu entry
    renderComposedSheet(); saveComposition();
  }
  function initParkSelector() {
    var sel = $('pl-park-sel');
    if (sel) sel.addEventListener('change', function () {
      var v = sel.value; if (!v) return;
      readParks().then(function (parks) { var rec = parks.filter(function (p) { return p.park === v; })[0]; if (rec) applyPark(rec); });
    });
  }
  function init() {
    Promise.all([readBundle(), readPhotos(), readC6()]).then(function (r) {
      var bundle = r[0], photos = r[1] || [], c6 = r[2] || [];
      S.photos = photos; buildCounts(photos);
      var activeKey = null, pre = Promise.resolve();
      if (bundle && Array.isArray(bundle.sections) && bundle.sections.length) {
        activeKey = (bundle.park || (bundle.sections[0] && identOf(bundle.sections[0]).split('-')[0]) || bundle.name || '').trim();
        pre = cachePark(activeKey, bundle.name || activeKey, bundle.sections, c6);
      }
      pre.then(function () {
        refreshParkSelector(activeKey).then(function (chosen) {
          if (chosen) applyPark(chosen);
          else {
            $('pl-nav').innerHTML = '<div class="pl-empty">No park loaded.<br><br>Open <b>Roadwalk2</b>, load a park ' +
              'in the <b>RIP</b> tab, then come back to <b>Plans</b> — it will appear in the park selector.</div>';
            if (!S.map) initMap(); renderSheet(null);
          }
        });
      });
    });
  }

  // ---- left nav -------------------------------------------------------------
  function renderNav() {
    // Roads first (by ident), then lots (areas) — mirrors the app's convention.
    var roads = S.sections.filter(function (s) { return !isArea(s); });
    var lots  = S.sections.filter(isArea);
    var sortFn = function (a, b) { return identOf(a) < identOf(b) ? -1 : 1; };
    roads.sort(sortFn); lots.sort(sortFn);

    function row(s) {
      var id = identOf(s), n = S.counts[id] || 0;
      var sel = (S.selId === s.id) ? ' sel' : '';
      return '<div class="pl-row' + sel + '" data-sid="' + esc(s.id) + '">' +
        '<input type="checkbox" class="pl-ck" data-sid="' + esc(s.id) + '" title="Include in batch print">' +
        '<span class="pl-ident">' + esc(id || s.name || '(route)') + '</span>' +
        '<span class="pl-name">' + esc(s.name || '') + '</span>' +
        '<span class="pl-ph" title="Tagged field photos on this route">' + (n ? ('♥ ' + n) : '') + '</span>' +
        '</div>';
    }
    var html = '';
    if (roads.length) html += '<div class="pl-group">ROADS (' + roads.length + ')</div>' + roads.map(row).join('');
    if (lots.length)  html += '<div class="pl-group">PARKING / LOTS (' + lots.length + ')</div>' + lots.map(row).join('');
    $('pl-nav').innerHTML = html;

    Array.prototype.forEach.call(document.querySelectorAll('.pl-row'), function (el) {
      el.addEventListener('click', function (e) {
        if (e.target.classList.contains('pl-ck')) return;   // checkbox = batch, not open
        if (S.layout && S.layout !== '1') {                 // composer: assign to active panel
          S.panels[S.activePanel] = { routeId: el.getAttribute('data-sid'), view: null };
          renderComposedSheet(); saveComposition();
        } else {
          selectSection(el.getAttribute('data-sid'));
        }
      });
    });
  }

  // ---- geometry helpers -----------------------------------------------------
  // Raw bundle coords are [lng, lat]; Leaflet wants [lat, lng].
  function toLatLngs(coords) { return (coords || []).map(function (c) { return [c[1], c[0]]; }); }

  function selectSection(sid) {
    var s = S.sections.find(function (x) { return x.id === sid; });
    if (!s) return;
    S.selId = sid;
    renderNav();

    var lls = toLatLngs(s.alignment);
    // draw on the live map
    if (S.geoLayer) { S.map.removeLayer(S.geoLayer); S.geoLayer = null; }
    if (lls.length) {
      S.geoLayer = isArea(s)
        ? L.polygon(lls, { color: '#16315E', weight: 2, fillColor: '#2E86DE', fillOpacity: 0.18 })
        : L.polyline(lls, { color: '#C0392B', weight: 3 });
      S.geoLayer.addTo(S.map);
      try { S.map.fitBounds(S.geoLayer.getBounds(), { padding: [30, 30], maxZoom: 19 }); } catch (e) {}
    }
    S.selCallout = null; closeCalloutEditor();
    S.planView = { rot: null, sc: null, center: null };   // each route re-auto-rotates to fill
    Promise.all([readCallouts(S.ftrPark || S.park, identOf(s)), readLinework(S.ftrPark || S.park, identOf(s))])
      .then(function (r) { S.callouts = r[0] || []; S.linework = r[1] || []; renderSheet(s); });
  }

  // ---- live map (imagery reuse: Esri aerial + OSM + opacity) ----------------
  function initMap() {
    S.map = L.map('pl-map', { zoomControl: true }).setView([35.5, -80], 7);
    setBase('esri');
    var op = $('pl-opacity');
    if (op) op.addEventListener('input', function () {
      if (S.baseLayer) S.baseLayer.setOpacity(parseFloat(op.value));
    });
    var sel = $('pl-base');
    if (sel) sel.addEventListener('change', function () { setBase(sel.value); });
    var we = $('pl-wexag');
    if (we) { S.widthExag = parseFloat(we.value) || 1; we.addEventListener('change', function () {
      S.widthExag = parseFloat(we.value) || 1;
      if (S.selId) { var s = S.sections.find(function (x) { return x.id === S.selId; }); if (s) renderSheet(s); }
    }); }
  }

  // Pavement width (ft) samples along a route, preferring Cycle 7 over Cycle 6.
  // Total paved width per 0.02-mi segment = LANE_WIDTH x NO_LANES.
  function widthSamples(route) {
    var c7 = S.c7[route] || [];
    var segs = c7.length ? c7 : (S.c6[route] || []);
    var samples = segs.map(function (s) {
      return { beg: num(s.BEG_MP), end: num(s.END_MP), w: num(s.LANE_WIDTH) * (num(s.NO_LANES) || 1) };
    }).filter(function (x) { return x.w > 0; });
    return { src: c7.length ? 'C7' : (samples.length ? 'C6' : ''), samples: samples };
  }

  // Build a varying-width pavement polygon from centerline sheet-points + width
  // samples. `ppf` = points per foot; width is exaggerated by S.widthExag so a
  // ~10 ft road reads at plan scale (schematic), with a floor so it never vanishes.
  // Pavement band = the centerline stroked at the paved width (constant offset, like the EFL CARL set):
  // a black edge stroke under a gray fill stroke, with a green centerline on top. Smooth round joins,
  // no vertex-offset wobble or miter spikes.
  function ribbon(P, samples, ppf) {
    var i, byw = {}; samples.forEach(function (s) { var k = Math.round(s.w * 10) / 10; byw[k] = (byw[k] || 0) + (s.end - s.beg); });
    var w = parseFloat(Object.keys(byw).sort(function (a, b) { return byw[b] - byw[a]; })[0]) || 10;
    var sw = Math.max(2.4, w * (S.widthExag || 1) * ppf);
    var d = 'M' + P.map(function (p) { return p[0].toFixed(1) + ' ' + p[1].toFixed(1); }).join(' L');
    var cl = P.map(function (p) { return p[0].toFixed(1) + ',' + p[1].toFixed(1); }).join(' ');
    return '<path d="' + d + '" fill="none" stroke="#000" stroke-width="' + (sw + 1.7).toFixed(1) + '" stroke-linejoin="round" stroke-linecap="round"/>' +
      '<path d="' + d + '" fill="none" stroke="#d9d9d9" stroke-width="' + sw.toFixed(1) + '" stroke-linejoin="round" stroke-linecap="round"/>' +
      '<polyline points="' + cl + '" fill="none" stroke="#000" stroke-width="0.9"/>';   // black centerline
  }
  // Predominant paved width (ft) from width samples, for the LENGTH/WIDTH note.
  function pavedWidthFt(route) {
    var ws = widthSamples(route); if (!ws.samples.length) return null;
    var byw = {}; ws.samples.forEach(function (s) { var k = Math.round(s.w * 10) / 10; byw[k] = (byw[k] || 0) + (s.end - s.beg); });
    var best = null, bl = -1; Object.keys(byw).forEach(function (k) { if (byw[k] > bl) { bl = byw[k]; best = parseFloat(k); } });
    return best;
  }
  function setBase(kind) {
    if (S.baseLayer) { S.map.removeLayer(S.baseLayer); S.baseLayer = null; }
    var url, attr, maxNative = 19;
    if (kind === 'osm') {
      url = 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png';
      attr = '© OpenStreetMap';
    } else { // esri aerial (same source the inspection app uses)
      url = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';
      attr = 'Tiles © Esri — Maxar, Earthstar Geographics';
    }
    var op = $('pl-opacity');
    S.baseLayer = L.tileLayer(url, { maxZoom: 22, maxNativeZoom: maxNative, attribution: attr,
      opacity: op ? parseFloat(op.value) : 1 }).addTo(S.map);
  }

  // ---- 11x17 sheet — EXACT FHWA/EFL title block ------------------------------
  // Geometry + text sizes extracted from the EFL progress set (all Times-Roman,
  // 17x17 frame, same grid the CARL set used). viewBox is 1224x792 pt so the
  // PDF coordinates map 1:1 into the SVG. Plan on the left half, FTR figure on
  // the right, EFL title block across the bottom.
  var EFLFONT = "'Times New Roman',Times,serif";
  function svL(x0, y0, x1, y1, w) {
    return '<line x1="' + x0 + '" y1="' + y0 + '" x2="' + x1 + '" y2="' + y1 +
      '" stroke="#000" stroke-width="' + w + '"/>';
  }
  function svT(x, y, t, sz, anc, bold, rot, halo) {
    return '<text x="' + x + '" y="' + y + '" font-family=' + '"' + EFLFONT + '"' +
      ' font-size="' + sz + '"' + (anc ? ' text-anchor="' + anc + '"' : '') +
      (bold ? ' font-weight="700"' : '') +
      (halo ? ' fill="#000" stroke="#fff" stroke-width="' + (sz * 0.28).toFixed(2) + '" paint-order="stroke"' : '') +
      (rot ? ' transform="rotate(' + rot + ' ' + x + ' ' + y + ')"' : '') +
      '>' + esc(t) + '</text>';
  }
  // Round a raw ft/in value up to a standard EFL engineering plan scale
  // (FLH workspace scales.def: 1"=5,10,20,30,40,50,60,100,200,300,400'…).
  // Beyond 600'/in a route should be split across match-line sheets.
  function niceScale(v) {
    var opts = [5, 10, 20, 30, 40, 50, 60, 100, 200, 300, 400, 500, 600];
    for (var i = 0; i < opts.length; i++) if (opts[i] >= v) return opts[i];
    return opts[opts.length - 1];
  }
  // Standard scale when it fits; otherwise an overview scale (long routes get
  // split across match-line sheets later — this just contains them for now).
  function planScale(v) {
    if (v <= 600) return niceScale(v);
    var ov = [800, 1000, 1500, 2000, 2500, 3000, 4000, 5000, 6000, 8000, 10000, 15000, 20000];
    for (var i = 0; i < ov.length; i++) if (ov[i] >= v) return ov[i];
    return Math.ceil(v / 1000) * 1000;
  }
  var FT_PER_DEG = 364000;   // ~ft per degree latitude (plan-preview projection)
  // Plan drawing window — full inner width (callouts with arrowed leaders are
  // placed directly on the plan; no numbered legend). FTR figure is UI-only.
  var PWIN = { x0: 60, y0: 92, x1: 1168, y1: 688 };

  // ---- sheet composer: layouts + per-panel render ---------------------------
  // Shared EFL frame + title block (used by the 1-up sheet and the composer).
  function drawFrameTitle(e, park, titleLine, hasSel) {
    e.push('<rect x="0" y="0" width="1224" height="792" fill="#fff"/>');
    e.push('<rect x="50.6" y="21.7" width="1122.8" height="748.6" fill="none" stroke="#000" stroke-width="1.44"/>');
    e.push(svL(50.6, 698.3, 1173.4, 698.3, 0.96), svL(302.5, 698.3, 302.5, 770.3, 0.96),
           svL(741.5, 698.3, 741.5, 770.3, 0.96), svL(885.5, 698.3, 885.5, 770.3, 0.96));
    e.push(svL(68.6, 698.3, 68.6, 770.3, 0.48), svL(104.6, 698.3, 104.6, 770.3, 0.48), svL(122.6, 698.3, 122.6, 770.3, 0.48));
    [722.6, 734.5, 746.5, 758.3].forEach(function (y) { e.push(svL(50.6, y, 302.5, y, 0.3)); });
    e.push(svT(59.6, 708.5, 'NO.', 7, 'middle'), svT(86.6, 708.5, 'DATE', 6.2, 'middle'),
           svT(113.6, 708.5, 'BY', 6.2, 'middle'), svT(212.5, 708.5, 'REVISIONS', 6.4, 'middle'));
    e.push(svL(741.5, 734.5, 885.5, 734.5, 0.72));
    e.push(svT(813.5, 712, 'U.S. DEPARTMENT OF TRANSPORTATION', 5.2, 'middle'),
           svT(813.5, 719.3, 'FEDERAL HIGHWAY ADMINISTRATION', 5.2, 'middle'),
           svT(813.5, 726.6, 'OFFICE OF FEDERAL LANDS HIGHWAY', 5.2, 'middle'));
    e.push(svT(1029.5, 712, park || 'PARK', 7.2, 'middle'));
    e.push(svT(1029.5, 740, 'PAVEMENT PRESERVATION PLAN', 13.2, 'middle', true));
    e.push(svT(1029.5, 753, titleLine || '—', 8.5, 'middle'));
    e.push(svT(1029.5, 765, 'SHEET ___ OF ___', 7, 'middle'));
    e.push(svL(1029.4, 21.7, 1029.4, 50.5, 0.7), svL(1029.4, 36.1, 1173.4, 36.1, 0.48),
           svL(1029.4, 50.5, 1173.4, 50.5, 0.84), svL(1144.6, 21.7, 1144.6, 50.5, 0.6));
    e.push(svT(1087, 31, 'PROJECT', 5.3, 'middle'), svT(1159, 28, 'SHEET', 5.3, 'middle'),
           svT(1159, 34.5, 'NUMBER', 5.1, 'middle'));
    e.push(svT(1087, 46.5, 'XXXXXX', 7, 'middle'), svT(1159, 46, hasSel ? 'D__' : '—', 5.6, 'middle'));
    e.push(svT(48, 766, 'RoadWalk2 Plans   ' + new Date().toLocaleDateString(), 4.6, 'start', false, -90));
  }
  // Panel rectangles for a layout, inside the plan area.
  function panelRects(layout) {
    var A = { x0: 60, y0: 92, x1: 1168, y1: 688 }, g = 12;
    var W = A.x1 - A.x0, mx = (A.x0 + A.x1) / 2, my = (A.y0 + A.y1) / 2;
    if (layout === '2v') return [{ x0: A.x0, y0: A.y0, x1: A.x1, y1: my - g / 2 }, { x0: A.x0, y0: my + g / 2, x1: A.x1, y1: A.y1 }];
    if (layout === '2h') return [{ x0: A.x0, y0: A.y0, x1: mx - g / 2, y1: A.y1 }, { x0: mx + g / 2, y0: A.y0, x1: A.x1, y1: A.y1 }];
    if (layout === '3h') { var cw = (W - 2 * g) / 3; return [0, 1, 2].map(function (i) { return { x0: A.x0 + i * (cw + g), y0: A.y0, x1: A.x0 + i * (cw + g) + cw, y1: A.y1 }; }); }
    if (layout === '2x2') return [{ x0: A.x0, y0: A.y0, x1: mx - g / 2, y1: my - g / 2 }, { x0: mx + g / 2, y0: A.y0, x1: A.x1, y1: my - g / 2 },
                                  { x0: A.x0, y0: my + g / 2, x1: mx - g / 2, y1: A.y1 }, { x0: mx + g / 2, y0: my + g / 2, x1: A.x1, y1: A.y1 }];
    if (layout === 'strip') { var n = S.stripN || 2, rh = (A.y1 - A.y0 - (n - 1) * g) / n, out = []; for (var k = 0; k < n; k++) out.push({ x0: A.x0, y0: A.y0 + k * (rh + g), x1: A.x1, y1: A.y0 + k * (rh + g) + rh }); return out; }
    return [A];
  }
  // Sub-polyline of an alignment between two cumulative-length fractions (0..1).
  function sliceAlignment(lls, sFrac, eFrac) {
    if (lls.length < 2) return lls;
    var cum = [0], i, d = 0;
    for (i = 1; i < lls.length; i++) { d += Math.hypot(lls[i][1] - lls[i - 1][1], lls[i][0] - lls[i - 1][0]); cum[i] = d; }
    var total = cum[cum.length - 1] || 1, sL = sFrac * total, eL = eFrac * total;
    function at(L) { for (var k = 1; k < cum.length; k++) { if (cum[k] >= L) { var t = (L - cum[k - 1]) / ((cum[k] - cum[k - 1]) || 1); return [lls[k - 1][0] + (lls[k][0] - lls[k - 1][0]) * t, lls[k - 1][1] + (lls[k][1] - lls[k - 1][1]) * t]; } } return lls[lls.length - 1]; }
    var out = [at(sL)];
    for (i = 0; i < cum.length; i++) if (cum[i] > sL + 1e-9 && cum[i] < eL - 1e-9) out.push(lls[i]);
    out.push(at(eL));
    return out;
  }
  // Total route length in feet (for stationing), from the alignment.
  function routeLengthFt(lls) {
    if (lls.length < 2) return 0;
    var lat0 = lls.reduce(function (a, p) { return a + p[0]; }, 0) / lls.length, kx = Math.cos(lat0 * Math.PI / 180) || 1, d = 0;
    for (var i = 1; i < lls.length; i++) d += Math.hypot((lls[i][1] - lls[i - 1][1]) * FT_PER_DEG * kx, (lls[i][0] - lls[i - 1][0]) * FT_PER_DEG);
    return d;
  }
  function fmtSta(ft) { var v = Math.round(ft); return (Math.floor(v / 100)) + '+' + ('0' + (v % 100)).slice(-2); }
  var STA_IVS = [25, 50, 100, 200, 250, 500, 1000, 2000, 5000];
  // Station ticks + labels along a centerline (sheetPts already projected). begFt = station at sheetPts[0].
  function stationMarks(sheetPts, ppf, begFt) {
    if (!sheetPts || sheetPts.length < 2) return '';
    var iv = STA_IVS[0]; for (var c = 0; c < STA_IVS.length; c++) { iv = STA_IVS[c]; if (iv * ppf >= 90) break; }
    var out = [], distPt = 0, markFt = Math.ceil((begFt - 1e-6) / iv) * iv, tk = 9, fs = 8;
    for (var i = 1; i < sheetPts.length; i++) {
      var a = sheetPts[i - 1], b = sheetPts[i], dx = b[0] - a[0], dy = b[1] - a[1], segPt = Math.hypot(dx, dy) || 1e-9;
      var aFt = begFt + distPt / ppf, bFt = aFt + segPt / ppf, ux = dx / segPt, uy = dy / segPt, nx = -uy, ny = ux;
      while (markFt <= bFt + 1e-6) {
        if (markFt >= aFt - 1e-6) {
          var t = (markFt - aFt) / ((bFt - aFt) || 1), px = a[0] + dx * t, py = a[1] + dy * t;
          out.push('<line x1="' + (px - nx * tk).toFixed(1) + '" y1="' + (py - ny * tk).toFixed(1) + '" x2="' + (px + nx * tk).toFixed(1) + '" y2="' + (py + ny * tk).toFixed(1) + '" stroke="#16315E" stroke-width="1"/>');
          out.push('<g transform="translate(' + (px + nx * (tk + 5)).toFixed(1) + ',' + (py + ny * (tk + 5)).toFixed(1) + ')">' +
            '<text x="0" y="2.6" font-family="' + EFLFONT + '" font-size="' + fs + '" text-anchor="middle" fill="#16315E" stroke="#fff" stroke-width="1.3" paint-order="stroke">' + fmtSta(markFt) + '</text></g>');
        }
        markFt += iv;
      }
      distPt += segPt;
    }
    return out.join('');
  }
  var WHEEL_RE = /(\d+)\s+(?:[a-z][a-z ]{0,18})?wheel\s*stops?/i;   // "13 Wheel Stops", "10 Plastic wheel stops"
  function distFt(a, b) { var la = (a[0] + b[0]) / 2, kx = Math.cos(la * Math.PI / 180); return Math.hypot((a[1] - b[1]) * FT_PER_DEG * kx, (a[0] - b[0]) * FT_PER_DEG); }
  function hexRGB(c) { c = String(c || '').replace('#', ''); if (c.length === 3) c = c.split('').map(function (x) { return x + x; }).join(''); var r = parseInt(c.slice(0, 2), 16), g = parseInt(c.slice(2, 4), 16), b = parseInt(c.slice(4, 6), 16); return [r, g, b].some(isNaN) ? null : [r, g, b]; }
  function isDarkColor(c) { var v = hexRGB(c); if (!v) return false; return Math.max(v[0], v[1], v[2]) < 95 && (Math.max(v[0], v[1], v[2]) - Math.min(v[0], v[1], v[2])) < 40; }
  // Map a figure color to a treatment name + standard display color (user legend:
  // green=edge drop, red/pink=patching, blue=drainage, yellow/orange=misc, brown=gate).
  function treatOf(color) {
    var v = hexRGB(color); if (!v) return { name: 'Other', color: '#555' };
    var r = v[0], g = v[1], b = v[2], mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    if (d < 30) return mx < 110 ? { name: 'Curb / Other', color: '#333' } : { name: 'Curb / Other', color: '#7f7f7f' };
    var h; if (mx === r) h = ((g - b) / d) % 6; else if (mx === g) h = (b - r) / d + 2; else h = (r - g) / d + 4; h = h * 60; if (h < 0) h += 360;
    if (h >= 10 && h < 45 && mx < 200 && b < 95 && g < r * 0.72) return { name: 'Gate', color: '#8B4513' };   // brown = dark orange
    if (h < 18 || h >= 300) return { name: 'Patching', color: '#D21F1F' };                                     // red / pink / magenta
    if (h >= 18 && h < 70) return { name: 'Misc', color: '#E8902E' };                                          // yellow / orange
    if (h >= 70 && h < 170) return { name: 'Edge Drop', color: '#00A84A' };                                    // green
    if (h >= 170 && h < 300) return { name: 'Drainage', color: '#1F6FD2' };                                    // cyan / blue
    return { name: 'Other', color: '#555' };
  }
  // Treatment linework in standardized colors; wheel-stop callouts re-dash the REAL nearby line
  // (dash count = number called out). No nearby line => nothing is drawn for that callout.
  // treatsSet (optional) collects {name:color} present, for the legend. fwd(lat,lng)->[x,y].
  function lineworkSVG(features, fwd, cos, ppf, treatsSet) {
    features = features || []; var out = [], wsAssign = {};
    (cos || []).forEach(function (c) {           // associate "N wheel stops" -> nearest real polyline (<=55 ft)
      var m = WHEEL_RE.exec(c.text || ''); if (!m || !isFinite(c.lat)) return;
      var n = parseInt(m[1], 10); if (!(n >= 1) || n > 80) return;
      var bi = -1, bd = 1e9;
      features.forEach(function (f, i) {
        if (f.kind === 'polygon' || !f.coords || f.coords.length < 2) return;
        var pref = isDarkColor(f.color) ? 0 : 14;   // wheel stops are drawn dark — prefer those
        f.coords.forEach(function (vv) { var dd = distFt([c.lat, c.lng], vv) + pref; if (dd < bd) { bd = dd; bi = i; } });
      });
      if (bi >= 0 && bd <= 55 && (!(bi in wsAssign) || n > wsAssign[bi])) wsAssign[bi] = n;
    });
    features.forEach(function (f, i) {
      if (!f.coords || f.coords.length < 2) return;
      var pts = f.coords.map(function (ll) { return fwd(ll[0], ll[1]); });
      var pstr = pts.map(function (q) { return q[0].toFixed(1) + ',' + q[1].toFixed(1); }).join(' ');
      if (i in wsAssign) {                         // wheel-stop row: dash the real line so there are N dashes
        var n = wsAssign[i], L = 0, k; for (k = 1; k < pts.length; k++) L += Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]);
        var u = L / Math.max(1, 2 * n - 1);
        out.push('<polyline points="' + pstr + '" fill="none" stroke="#111" stroke-width="2.4" stroke-linecap="butt" stroke-dasharray="' + u.toFixed(2) + ' ' + u.toFixed(2) + '"/>');
        if (treatsSet) treatsSet['Wheel Stops'] = '#111';
        return;
      }
      var t = treatOf(f.color);
      if (f.kind === 'polygon') out.push('<polygon points="' + pstr + '" fill="' + t.color + '22" stroke="' + t.color + '" stroke-width="1.2"/>');
      else out.push('<polyline points="' + pstr + '" fill="none" stroke="' + t.color + '" stroke-width="1.6"/>');
      if (treatsSet) treatsSet[t.name] = t.color;
    });
    return out.join('');
  }
  // Upright legend box (bottom-left of the plan window) listing the treatments present.
  function legendBox(treats) {
    var names = Object.keys(treats || {}); if (!names.length) return '';
    var w = 128, rh = 11, x = PWIN.x0 + 8, h = names.length * rh + 17, y = PWIN.y1 - 8 - h;
    var g = ['<g>', '<rect x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" fill="#fff" fill-opacity="0.92" stroke="#000" stroke-width="0.6"/>'];
    g.push(svT(x + 6, y + 11, 'LEGEND', 6.5, 'start', true));
    names.forEach(function (nm, i) {
      var ly = y + 17 + i * rh + 5, col = treats[nm];
      if (nm === 'Wheel Stops') g.push('<line x1="' + (x + 6) + '" y1="' + ly + '" x2="' + (x + 28) + '" y2="' + ly + '" stroke="#111" stroke-width="2.2" stroke-dasharray="3 2"/>');
      else g.push('<line x1="' + (x + 6) + '" y1="' + ly + '" x2="' + (x + 28) + '" y2="' + ly + '" stroke="' + col + '" stroke-width="2.4"/>');
      g.push(svT(x + 33, ly + 2.2, nm, 5.6, 'start'));
    });
    g.push('</g>'); return g.join('');
  }
  // Adjacent context: OTHER roads as a solid black centerline; OTHER parking lots as a light-gray
  // fill (no border); both labeled with their ident. Projected by fwd(lat,lng)->[x,y].
  function adjacentLinework(curId, fwd) {
    var out = [];
    (S.sections || []).forEach(function (o) {
      if (o.id === curId) return;
      var lls = toLatLngs(o.alignment); if (lls.length < 2) return;
      var pts = lls.map(function (p) { return fwd(p[0], p[1]); });
      var pstr = pts.map(function (q) { return q[0].toFixed(1) + ',' + q[1].toFixed(1); }).join(' ');
      if (isArea(o)) {
        var cx = 0, cy = 0; pts.forEach(function (q) { cx += q[0]; cy += q[1]; }); cx /= pts.length; cy /= pts.length;
        out.push('<polygon points="' + pstr + '" fill="#c6c6c6" fill-opacity="0.55" stroke="none"/>');   // light gray, no border
        out.push(svT(cx, cy, identOf(o), 5, 'middle', false, 0, true));
      } else {
        out.push('<polyline points="' + pstr + '" fill="none" stroke="#000" stroke-width="1.4" stroke-linejoin="round"/>');   // solid, pronounced
        var m = pts[Math.floor(pts.length / 2)];
        out.push(svT(m[0], m[1] - 2.5, identOf(o), 4.6, 'middle', false, 0, true));
      }
    });
    return out.join('');
  }
  // Fit a route into a rect; scOverride/centerOverride apply per-panel zoom/pan.
  function projectFit(lls, inX0, inY0, inX1, inY1, scOverride, centerOverride, rotDeg) {
    var lat0 = lls.reduce(function (a, p) { return a + p[0]; }, 0) / lls.length;
    var kx = Math.cos(lat0 * Math.PI / 180) || 1;
    var pts = lls.map(function (p) { return [p[1] * FT_PER_DEG * kx, p[0] * FT_PER_DEG]; });
    var xs = pts.map(function (p) { return p[0]; }), ys = pts.map(function (p) { return p[1]; });
    var minX = Math.min.apply(null, xs), maxX = Math.max.apply(null, xs), minY = Math.min.apply(null, ys), maxY = Math.max.apply(null, ys);
    var iw = inX1 - inX0, ih = inY1 - inY0;
    var cxf = centerOverride ? centerOverride[0] : (minX + maxX) / 2;
    var cyf = centerOverride ? centerOverride[1] : (minY + maxY) / 2;
    // fit the ROTATED bbox so a turned route/panel fills its window
    var rr = (rotDeg || 0) * Math.PI / 180, rbx = [], rby = [];
    pts.forEach(function (p) { var ox = p[0] - cxf, oy = -(p[1] - cyf); rbx.push(ox * Math.cos(rr) - oy * Math.sin(rr)); rby.push(ox * Math.sin(rr) + oy * Math.cos(rr)); });
    var Wr = (Math.max.apply(null, rbx) - Math.min.apply(null, rbx)) || 1, Hr = (Math.max.apply(null, rby) - Math.min.apply(null, rby)) || 1;
    var autoSc = planScale(Math.max(Wr / iw, Hr / ih) * 72 / 0.9);
    var sc = scOverride || autoSc, ppf = 72 / sc;
    var mx = (inX0 + inX1) / 2, my = (inY0 + inY1) / 2;
    return { kx: kx, ppf: ppf, sc: sc, autoSc: autoSc, cxf: cxf, cyf: cyf, mx: mx, my: my, rot: (rotDeg || 0),
      centroid: [(minX + maxX) / 2, (minY + maxY) / 2],
      sheetPts: pts.map(function (p) { return [mx + (p[0] - cxf) * ppf, my - (p[1] - cyf) * ppf]; }) };
  }
  // Auto-rotation for a lat/lng polyline (principal axis -> horizontal).
  function autoRotLL(lls) {
    if (lls.length < 2) return 0;
    var lat0 = lls.reduce(function (a, p) { return a + p[0]; }, 0) / lls.length, kx = Math.cos(lat0 * Math.PI / 180) || 1;
    var pts = lls.map(function (p) { return [p[1] * FT_PER_DEG * kx, p[0] * FT_PER_DEG]; });
    var cxf = pts.reduce(function (a, p) { return a + p[0]; }, 0) / pts.length, cyf = pts.reduce(function (a, p) { return a + p[1]; }, 0) / pts.length;
    return autoRotFill(pts, cxf, cyf);
  }
  var EFL_SCALES = [5, 10, 20, 30, 40, 50, 60, 100, 200, 300, 400, 500, 600, 800, 1000, 1500, 2000];
  function panelObj(p) { return (typeof p === 'string') ? { routeId: p, view: null } : (p || null); }
  function aerialTag(fit, inX0, inY0, pw, ph) {
    var lng0 = fit.cxf / (FT_PER_DEG * fit.kx), lat0d = fit.cyf / FT_PER_DEG;
    var dLng = (pw / 2 / fit.ppf) / (FT_PER_DEG * fit.kx), dLat = (ph / 2 / fit.ppf) / FT_PER_DEG;
    var aw = Math.min(1500, Math.round(pw * 2.2)), ah = Math.max(1, Math.round(aw * (ph * fit.kx) / pw));
    var abox = [(lng0 - dLng).toFixed(7), (lat0d - dLat).toFixed(7), (lng0 + dLng).toFixed(7), (lat0d + dLat).toFixed(7)].join(',');
    var url = 'https://services.nconemap.gov/secure/rest/services/Imagery/Orthoimagery_Latest/ImageServer/exportImage'
      + '?bbox=' + abox + '&bboxSR=4326&imageSR=4326&size=' + aw + ',' + ah + '&format=png&f=image';
    return '<image href="' + url + '" x="' + inX0 + '" y="' + inY0 + '" width="' + pw + '" height="' + ph + '" opacity="0.55" preserveAspectRatio="none"/>';
  }
  function drawPanel(p, R, e, idx) {
    var pw = R.x1 - R.x0, ph = R.y1 - R.y0, cid = 'pcl' + idx, active = S.activePanel === idx;
    e.push('<clipPath id="' + cid + '"><rect x="' + R.x0 + '" y="' + R.y0 + '" width="' + pw + '" height="' + ph + '"/></clipPath>');
    e.push('<rect class="pl-panel" data-pi="' + idx + '" x="' + R.x0 + '" y="' + R.y0 + '" width="' + pw + '" height="' + ph +
      '" fill="#fff" stroke="' + (active ? '#2E86DE' : '#9aa3ad') + '" stroke-width="' + (active ? 1.4 : 0.6) + '"' + (active ? ' stroke-dasharray="4 2"' : '') + ' style="cursor:pointer"/>');
    var pobj = panelObj(p), s = pobj ? S.sections.find(function (x) { return x.id === pobj.routeId; }) : null;
    if (!s) {
      e.push(svT((R.x0 + R.x1) / 2, (R.y0 + R.y1) / 2 - 3, '(empty panel)', 9, 'middle'));
      e.push(svT((R.x0 + R.x1) / 2, (R.y0 + R.y1) / 2 + 11, active ? 'click a route in the list to add it' : 'click to select this panel', 6.5, 'middle'));
      return;
    }
    var route = identOf(s), rname = s.name || '', lls0 = toLatLngs(s.alignment), view = pobj.view || {};
    var seg = pobj.seg, lls = seg ? sliceAlignment(lls0, seg.s, seg.e) : lls0, fullFt = routeLengthFt(lls0);
    var staLabel = seg ? ('  (STA ' + fmtSta(seg.s * fullFt) + ' – ' + fmtSta(seg.e * fullFt) + ')') : '';
    e.push(svT((R.x0 + R.x1) / 2, R.y0 + 12, route + (rname ? ('  ' + rname) : '') + staLabel, 8, 'middle', true));
    if (!lls.length) { e.push(svT((R.x0 + R.x1) / 2, (R.y0 + R.y1) / 2, 'No geometry', 8, 'middle')); return; }
    var inX0 = R.x0 + 6, inY0 = R.y0 + 18, inX1 = R.x1 - 6, inY1 = R.y1 - 24;
    var rot = (view.rot != null) ? view.rot : (isArea(s) ? 0 : autoRotLL(lls));
    var fit = projectFit(lls, inX0, inY0, inX1, inY1, view.sc, view.center, rot);
    var mx = fit.mx, my = fit.my;
    pobj._fit = fit;                                            // stash for pan math
    var sp = fit.sheetPts.map(function (q) { return q[0].toFixed(1) + ',' + q[1].toFixed(1); }).join(' ');
    var rrp = rot * Math.PI / 180, cap = Math.abs(Math.cos(rrp)), sap = Math.abs(Math.sin(rrp));  // size aerial to cover the rotated panel
    var aw0 = ((inX1 - inX0) * cap + (inY1 - inY0) * sap) * 1.06, ah0 = ((inX1 - inX0) * sap + (inY1 - inY0) * cap) * 1.06;
    var aer = aerialTag({ kx: fit.kx, ppf: fit.ppf, cxf: fit.cxf, cyf: fit.cyf }, mx - aw0 / 2, my - ah0 / 2, aw0, ah0);
    var shape;
    if (isArea(s)) shape = '<polygon points="' + sp + '" fill="#8aa0b533" stroke="#000" stroke-width="1.2"/>';
    else {
      var ws = widthSamples(route);
      if (seg && ws.samples.length) {           // restrict pavement widths to this window's MP range
        var b0 = ws.samples[0].beg, e0 = ws.samples[ws.samples.length - 1].end, span = (e0 - b0) || 1;
        var wb = b0 + seg.s * span, we = b0 + seg.e * span;
        ws = { src: ws.src, samples: ws.samples.filter(function (x) { return x.end > wb && x.beg < we; }).map(function (x) { return { beg: Math.max(x.beg, wb), end: Math.min(x.end, we), w: x.w }; }) };
      }
      shape = (ws.samples.length && fit.sheetPts.length > 1) ? ribbon(fit.sheetPts, ws.samples, fit.ppf) : '<polyline points="' + sp + '" fill="none" stroke="#000" stroke-width="1.6"/>';
    }
    var ml = '';
    if (seg && fit.sheetPts.length > 1) {        // match lines at interior window cuts
      var mlf = function (pi, ni, sta) {
        var P = fit.sheetPts[pi], Q = fit.sheetPts[ni], dx = Q[0] - P[0], dy = Q[1] - P[1], Ln = Math.hypot(dx, dy) || 1;
        var nx = -dy / Ln, ny = dx / Ln, len = Math.min(70, (inX1 - inX0) * 0.3);
        return '<line x1="' + (P[0] - nx * len).toFixed(1) + '" y1="' + (P[1] - ny * len).toFixed(1) + '" x2="' + (P[0] + nx * len).toFixed(1) + '" y2="' + (P[1] + ny * len).toFixed(1) + '" stroke="#C0392B" stroke-width="1.2" stroke-dasharray="5 3"/>' +
          svT(P[0] + (dx / Ln) * 3, P[1] + (dy / Ln) * 3, 'MATCH LINE  STA ' + fmtSta(sta), 5.5, 'middle', true);
      };
      if (seg.s > 0.0001) ml += mlf(0, 1, seg.s * fullFt);
      if (seg.e < 0.9999) ml += mlf(fit.sheetPts.length - 1, fit.sheetPts.length - 2, seg.e * fullFt);
    }
    var pfwd = function (lat, lng) { return fitFwd(fit, lat, lng); };
    var adj = adjacentLinework(s.id, pfwd);
    var sta = isArea(s) ? '' : stationMarks(fit.sheetPts, fit.ppf, ((s.mp_start || 0) * 5280) + (seg ? seg.s * fullFt : 0));
    var lwk = lineworkSVG(S.lwCache[route] || [], pfwd, S.coCache[route] || [], fit.ppf);   // treatment + wheel-stop lines
    e.push('<g clip-path="url(#' + cid + ')"><g transform="rotate(' + rot + ' ' + mx + ' ' + my + ')">' + aer + adj + shape + sta + lwk + ml + '</g></g>');
    // north arrow (rotates to keep pointing true north), top-right
    var nx = R.x1 - 14, ny = R.y0 + 32;
    e.push('<g transform="rotate(' + rot + ' ' + nx + ' ' + ny + ')">' +
      '<polygon points="' + nx + ',' + (ny - 13) + ' ' + (nx - 4) + ',' + ny + ' ' + nx + ',' + (ny - 4) + '" fill="#000"/>' +
      '<polygon points="' + nx + ',' + (ny - 13) + ' ' + (nx + 4) + ',' + ny + ' ' + nx + ',' + (ny - 4) + '" fill="none" stroke="#000" stroke-width="0.5"/>' +
      '<text x="' + nx + '" y="' + (ny - 15) + '" font-family="' + EFLFONT + '" font-size="6.5" font-weight="700" text-anchor="middle">N</text></g>');
    // scale bar (axis-aligned, bottom-left)
    var bx = R.x0 + 10, by = R.y1 - 11, seg = 22;
    for (var j = 0; j < 4; j++) e.push('<rect x="' + (bx + seg * j) + '" y="' + by + '" width="' + seg + '" height="3" fill="' + (j % 2 ? 'none' : '#000') + '" stroke="#000" stroke-width="0.3"/>');
    [0, 2, 4].forEach(function (j) { e.push(svT(bx + seg * j, by - 2, String(fit.sc * j / 2), 5, 'middle')); });
    e.push(svT(bx + 44, by + 9, '1" = ' + fit.sc + '\'' + (view.sc ? '' : ' (fit)'), 5.5, 'middle'));
    // callouts for this route, re-projected into the panel (upright text, rotated anchors, clipped to panel)
    var cos = S.coCache[route] || [];
    if (cos.length) {
      var pj = null, items = [];
      cos.forEach(function (co) {                         // project tips; auto-fan boxes into panel columns
        if (!isFinite(co.lat)) { pj = pj || computeProj(s); if (pj) ensureCoGeo(co, pj); }
        if (!isFinite(co.lat)) return;
        var t = rotatePt(fitFwd(fit, co.lat, co.lng), mx, my, rot);
        if (t[0] < R.x0 - 25 || t[0] > R.x1 + 25 || t[1] < R.y0 - 25 || t[1] > R.y1 + 25) return;  // tip off-panel
        items.push({ co: co, t: t });
      });
      var fanItems = items.map(function (it) { return { tx: it.t[0], ty: it.t[1], text: it.co.text, co: it.co, t: it.t }; }), coOut = [];
      var innerR = { x0: R.x0 + 2, y0: R.y0 + 16, x1: R.x1 - 2, y1: R.y1 - 10 };
      fanCallouts(fanItems, innerR, function (fi) { coOut.push(calloutSVG(fi.co, fi.t, [fi.bx, fi.by], false, false)); });
      if (coOut.length) e.push('<g clip-path="url(#' + cid + ')">' + coOut.join('') + '</g>');
    }
  }
  function renderComposedSheet() {
    // Ensure every placed route's callouts are cached by IDENT (so drawPanel can render them synchronously).
    var park = S.ftrPark || S.park;
    var routes = (S.panels || []).map(function (p) {
      var o = panelObj(p); if (!o) return null;
      var s = S.sections.find(function (x) { return x.id === o.routeId; });
      return s ? identOf(s) : null;
    }).filter(Boolean);
    var need = routes.filter(function (r) { return !S.coCache[r] || !S.lwCache[r]; });
    if (need.length) {
      Promise.all(need.map(function (r) {
        return Promise.all([readCallouts(park, r), readLinework(park, r)]).then(function (x) { S.coCache[r] = x[0] || []; S.lwCache[r] = x[1] || []; });
      })).then(_renderComposedNow);
      return;
    }
    _renderComposedNow();
  }
  function _renderComposedNow() {
    var svg = $('pl-sheet'); if (!svg) return;
    closePlanControls();
    var e = [];
    drawFrameTitle(e, (S.park || '').toUpperCase(), 'MULTIPLE ROUTES — SEE PLAN PANELS', true);
    var rects = panelRects(S.layout); S._rects = rects;
    if (S.panels.length !== rects.length) { var np = []; for (var i = 0; i < rects.length; i++) np[i] = S.panels[i] || null; S.panels = np; }
    rects.forEach(function (R, i) { drawPanel(S.panels[i], R, e, i); });
    svg.innerHTML = e.join('');
    Array.prototype.forEach.call(svg.querySelectorAll('.pl-panel'), function (el) {
      el.addEventListener('click', function () { S.activePanel = parseInt(el.getAttribute('data-pi'), 10) || 0; renderComposedSheet(); });
    });
    showPanelControls();
  }
  function closePanelControls() { var ed = document.getElementById('pl-panel-ctrl'); if (ed) ed.style.display = 'none'; }
  function showPanelControls() {
    var ed = document.getElementById('pl-panel-ctrl'), idx = S.activePanel, pobj = panelObj(S.panels[idx]);
    if (S.layout === '1' || !pobj || !pobj._fit) { if (ed) ed.style.display = 'none'; return; }
    if (!ed) {
      ed = document.createElement('div'); ed.id = 'pl-panel-ctrl';
      // match the Leaflet zoom-control look: white, hairline border, soft shadow
      ed.style.cssText = 'position:fixed;z-index:9998;background:#fff;border:1px solid #bbb;border-radius:4px;box-shadow:0 1px 5px rgba(0,0,0,.4);padding:3px;font:11px "IBM Plex Sans",system-ui;color:#333;display:flex;gap:2px;align-items:center';
      document.body.appendChild(ed);
    }
    function btn(id, t, title) { return '<button data-a="' + id + '" title="' + (title || '') + '" style="background:#fff;color:#333;border:1px solid #ccc;border-radius:3px;min-width:24px;height:24px;padding:0 5px;cursor:pointer;font:600 13px \'IBM Plex Sans\',system-ui" onmouseover="this.style.background=\'#f4f4f4\'" onmouseout="this.style.background=\'#fff\'">' + t + '</button>'; }
    ed.innerHTML = '<span style="font:600 11px \'IBM Plex Mono\',monospace;padding:0 4px;color:#16315E">1"=' + pobj._fit.sc + '\'</span>'
      + btn('zin', '−', 'Zoom in') + btn('zout', '+', 'Zoom out')
      + '<span style="opacity:.4">|</span>' + btn('rl', '↺', 'Rotate left') + btn('rr', '↻', 'Rotate right')
      + '<span style="opacity:.4">|</span>' + btn('pl', '◄', 'Pan') + btn('pu', '▲', 'Pan') + btn('pd', '▼', 'Pan') + btn('pr', '►', 'Pan')
      + '<span style="opacity:.4">|</span>' + btn('rst', 'Fit', 'Reset to auto-fit') + btn('rm', '✕', 'Remove from panel');
    var R = S._rects[idx], svg = $('pl-sheet'), ctm = svg.getScreenCTM(), pt = svg.createSVGPoint();
    pt.x = R.x0; pt.y = R.y0; var sp = pt.matrixTransform(ctm);
    ed.style.left = Math.max(8, Math.min(window.innerWidth - 330, sp.x + 4)) + 'px';
    ed.style.top = Math.max(60, sp.y + 4) + 'px';
    ed.style.display = 'flex';
    Array.prototype.forEach.call(ed.querySelectorAll('button'), function (b) { b.onclick = function () { panelAction(b.getAttribute('data-a')); }; });
  }
  function panelAction(a) {
    var idx = S.activePanel, pobj = panelObj(S.panels[idx]); if (!pobj) return;
    var fit = pobj._fit; if (a !== 'rm' && !fit) return;
    var v = pobj.view = pobj.view || {};
    var curSc = v.sc || fit.autoSc, i = EFL_SCALES.indexOf(curSc);
    if (i < 0) i = EFL_SCALES.reduce(function (b, s, k) { return Math.abs(s - curSc) < Math.abs(EFL_SCALES[b] - curSc) ? k : b; }, 0);
    var center = v.center || (fit ? [fit.cxf, fit.cyf] : null), step = fit ? (72 / fit.ppf) * 1.2 : 50;
    if (a === 'zin') { v.sc = EFL_SCALES[Math.max(0, i - 1)]; v.center = center; }
    else if (a === 'zout') { v.sc = EFL_SCALES[Math.min(EFL_SCALES.length - 1, i + 1)]; v.center = center; }
    else if (a === 'rl') { v.rot = ((v.rot != null) ? v.rot : (fit ? fit.rot : 0)) - 15; }
    else if (a === 'rr') { v.rot = ((v.rot != null) ? v.rot : (fit ? fit.rot : 0)) + 15; }
    else if (a === 'pl') { v.sc = v.sc || fit.autoSc; v.center = [center[0] - step, center[1]]; }
    else if (a === 'pr') { v.sc = v.sc || fit.autoSc; v.center = [center[0] + step, center[1]]; }
    else if (a === 'pu') { v.sc = v.sc || fit.autoSc; v.center = [center[0], center[1] + step]; }
    else if (a === 'pd') { v.sc = v.sc || fit.autoSc; v.center = [center[0], center[1] - step]; }
    else if (a === 'rst') { pobj.view = null; }
    else if (a === 'rm') { S.panels[idx] = null; }
    renderComposedSheet(); saveComposition();
  }

  function renderSheet(s) {
    if (S.layout && S.layout !== '1') return renderComposedSheet();
    closePanelControls();
    var svg = $('pl-sheet'); if (!svg) return;
    var park = (S.park || '').toUpperCase();
    var route = s ? (identOf(s) || '') : '';
    var rname = s ? (s.name || '') : '';
    var e = [];

    drawFrameTitle(e, park, rname ? (route + '   ' + rname) : (route || '—'), !!s);
    e.push('<defs><clipPath id="pl-planclip"><rect x="' + PWIN.x0 + '" y="' + PWIN.y0 +
      '" width="' + (PWIN.x1 - PWIN.x0) + '" height="' + (PWIN.y1 - PWIN.y0) + '"/></clipPath></defs>');

    // --- plan heading (full-width plan; arrowed-leader callouts go on it) ---
    e.push(svT(614, 70, 'PLAN' + (route ? (' — ' + route + (rname ? ('   ' + rname) : '')) : ''), 9, 'middle', true));

    // --- plan geometry (metric, real scale) ---
    if (s) {
      var lls = toLatLngs(s.alignment);
      if (lls.length) {
        var lat0 = lls.reduce(function (a, p) { return a + p[0]; }, 0) / lls.length;
        var kx = Math.cos(lat0 * Math.PI / 180) || 1;
        var pts = lls.map(function (p) { return [p[1] * FT_PER_DEG * kx, p[0] * FT_PER_DEG]; }); // ft
        var xs = pts.map(function (p) { return p[0]; }), ys = pts.map(function (p) { return p[1]; });
        var minX = Math.min.apply(null, xs), maxX = Math.max.apply(null, xs);
        var minY = Math.min.apply(null, ys), maxY = Math.max.apply(null, ys);
        var pw = PWIN.x1 - PWIN.x0, ph = PWIN.y1 - PWIN.y0;
        var mx = (PWIN.x0 + PWIN.x1) / 2, my = (PWIN.y0 + PWIN.y1) / 2;
        var pv = S.planView || (S.planView = { rot: null, sc: null, center: null });
        var cxf = pv.center ? pv.center[0] : (minX + maxX) / 2, cyf = pv.center ? pv.center[1] : (minY + maxY) / 2;
        var rot = (pv.rot != null) ? pv.rot : (isArea(s) ? 0 : autoRotFill(pts, cxf, cyf));
        // fit the ROTATED bbox so a turned route fills the sheet
        var rr = rot * Math.PI / 180, rbx = [], rby = [];
        pts.forEach(function (p) { var ox = p[0] - cxf, oy = -(p[1] - cyf);
          rbx.push(ox * Math.cos(rr) - oy * Math.sin(rr)); rby.push(ox * Math.sin(rr) + oy * Math.cos(rr)); });
        var Wr = (Math.max.apply(null, rbx) - Math.min.apply(null, rbx)) || 1, Hr = (Math.max.apply(null, rby) - Math.min.apply(null, rby)) || 1;
        var sc = pv.sc || planScale(Math.max(Wr / pw, Hr / ph) * 72 / 0.9);
        var overview = sc > 600, ppf = 72 / sc;
        S.planProj = { kx: kx, ppf: ppf, cxf: cxf, cyf: cyf, mx: mx, my: my, rot: rot };
        var tf = function (p) { return [mx + (p[0] - cxf) * ppf, my - (p[1] - cyf) * ppf]; };   // north-up
        var sheetPts = pts.map(tf);
        var sp = sheetPts.map(function (q) { return q[0].toFixed(1) + ',' + q[1].toFixed(1); }).join(' ');
        S.widthSrc = '';
        // aerial (north-up) sized to exactly cover the rotated plan window (no corner gaps)
        var ca = Math.abs(Math.cos(rr)), sa = Math.abs(Math.sin(rr));
        var awg = (pw * ca + ph * sa) * 1.06, ahg = (pw * sa + ph * ca) * 1.06;
        var lng0 = cxf / (FT_PER_DEG * kx), lat0d = cyf / FT_PER_DEG;
        var dLng = (awg / 2 / ppf) / (FT_PER_DEG * kx), dLat = (ahg / 2 / ppf) / FT_PER_DEG;
        var aw = Math.min(1800, Math.round(awg * 2.0)), ah = Math.max(1, Math.round(aw * (ahg * kx) / awg));
        var abox = [(lng0 - dLng).toFixed(7), (lat0d - dLat).toFixed(7), (lng0 + dLng).toFixed(7), (lat0d + dLat).toFixed(7)].join(',');
        var aURL = 'https://services.nconemap.gov/secure/rest/services/Imagery/Orthoimagery_Latest/ImageServer/exportImage'
          + '?bbox=' + abox + '&bboxSR=4326&imageSR=4326&size=' + aw + ',' + ah + '&format=png&f=image';
        // aerial + geometry in ONE rotate group (north-up coords), clipped to the plan window
        var g = ['<g clip-path="url(#pl-planclip)"><g transform="rotate(' + rot + ' ' + mx + ' ' + my + ')">'];
        g.push('<image href="' + aURL + '" x="' + (mx - awg / 2).toFixed(1) + '" y="' + (my - ahg / 2).toFixed(1) + '" width="' + awg.toFixed(1) + '" height="' + ahg.toFixed(1) + '" opacity="0.55" preserveAspectRatio="none"/>');
        var fwdNU = function (lat, lng) { return [mx + (lng * FT_PER_DEG * kx - cxf) * ppf, my - (lat * FT_PER_DEG - cyf) * ppf]; };
        g.push(adjacentLinework(s.id, fwdNU));              // adjacent roadway linework (context)
        if (isArea(s)) {
          g.push('<polygon points="' + sp + '" fill="#8aa0b533" stroke="#000" stroke-width="1.4"/>');
        } else {
          var ws = widthSamples(route); S.widthSrc = ws.src;
          g.push((ws.samples.length && sheetPts.length > 1) ? ribbon(sheetPts, ws.samples, ppf) : '<polyline points="' + sp + '" fill="none" stroke="#000" stroke-width="2"/>');
          g.push(stationMarks(sheetPts, ppf, (s.mp_start || 0) * 5280));   // stations + intervals
        }
        g.push(lineworkSVG(S.linework, fwdNU, S.callouts, ppf));    // treatment linework + wheel-stop dashes (no legend; leaders only)
        g.push('</g></g>');
        e.push(g.join(''));
        // north arrow — turns with the map so it still points true north
        var nx = 1146, ny = 122;
        e.push('<g transform="rotate(' + rot + ' ' + nx + ' ' + ny + ')">' +
          '<polygon points="' + nx + ',' + (ny - 24) + ' ' + (nx - 6) + ',' + ny + ' ' + nx + ',' + (ny - 6) + '" fill="#000"/>' +
          '<polygon points="' + nx + ',' + (ny - 24) + ' ' + (nx + 6) + ',' + ny + ' ' + nx + ',' + (ny - 6) + '" fill="none" stroke="#000" stroke-width="0.6"/>' +
          '<text x="' + nx + '" y="' + (ny - 27) + '" font-family="' + EFLFONT + '" font-size="9" text-anchor="middle" font-weight="700">N</text></g>');
        // graphic scale bar (in the empty title-strip cell x302.5-741.5)
        var bx = 325, by = 735, seg = 36;   // 4 segments of 0.5in; total 2in = 2*sc ft
        for (var j = 0; j < 4; j++) {
          e.push('<rect x="' + (bx + seg * j) + '" y="' + by + '" width="' + seg + '" height="4" fill="' + (j % 2 ? 'none' : '#000') + '" stroke="#000" stroke-width="0.4"/>');
        }
        [0, 2, 4].forEach(function (j) { e.push(svT(bx + seg * j, by - 3, String(sc * j / 2), 6, 'middle')); });
        e.push(svT(bx + 72, by + 12, 'SCALE IN FEET    1" = ' + sc + '\'  (11x17)' + (overview ? '   (OVERVIEW)' : ''), 6, 'middle'));
        // LENGTH / PAVED WIDTH / SHAPE / AERIAL notes (EFL CARL-set style)
        var noteY = by + 22, cyc = (S.widthSrc === 'C7' ? 'CYCLE 7' : 'CYCLE 6');
        if (!isArea(s)) {
          var lenFt = routeLengthFt(lls), pw2 = pavedWidthFt(route);
          e.push(svT(474, noteY, 'LENGTH: ' + (lenFt / 5280).toFixed(3) + ' MI (' + Math.round(lenFt) + ' FT)' +
            (pw2 ? ('    PAVED WIDTH: ' + pw2.toFixed(1) + ' FT (RIP ' + cyc + ')') : '') +
            (S.widthExag !== 1 ? '   (WIDTH ×' + S.widthExag + ', SCHEMATIC)' : ''), 6, 'start', true));
          e.push(svT(474, noteY + 9, 'SHAPE: FHWA RIP CYCLE 7 CENTERLINE OFFSET TO THE PAVED WIDTH SHOWN.  NOT A FIELD SURVEY.', 4.6, 'start'));
          e.push(svT(474, noteY + 17, 'AERIAL: NC ONEMAP ORTHOIMAGERY.', 4.6, 'start'));
        } else {
          e.push(svT(474, noteY, 'AREA: ' + (s.area_sqft ? (Math.round(s.area_sqft).toLocaleString() + ' SF') : '—') + '    SHAPE: FHWA RIP CYCLE 7 PARKING POLYGON.', 6, 'start', true));
        }
      } else {
        e.push(svT(614, 360, 'No geometry for this route.', 10, 'middle'));
      }
    } else {
      e.push(svT(614, 360, 'Select a route from the list.', 10, 'middle'));
    }

    e.push('<g id="pl-colayer"></g>');     // callout layer (filled by drawCallouts)
    svg.innerHTML = e.join('');
    drawCallouts();
    showPlanControls(!!(s && toLatLngs(s.alignment).length));
  }
  function closePlanControls() { var ed = document.getElementById('pl-plan-ctrl'); if (ed) ed.style.display = 'none'; }
  // Floating control bar for the 1-up plan: rotate, true-north, zoom-to-extent (Leaflet-control look).
  function showPlanControls(show) {
    var ed = document.getElementById('pl-plan-ctrl');
    if (!show || !S.planProj) { if (ed) ed.style.display = 'none'; return; }
    if (!ed) {
      ed = document.createElement('div'); ed.id = 'pl-plan-ctrl';
      ed.style.cssText = 'position:fixed;z-index:9998;background:#fff;border:1px solid #bbb;border-radius:4px;box-shadow:0 1px 5px rgba(0,0,0,.4);padding:3px;font:11px "IBM Plex Sans",system-ui;color:#333;display:flex;gap:2px;align-items:center';
      document.body.appendChild(ed);
    }
    function btn(id, t, title) { return '<button data-a="' + id + '" title="' + (title || '') + '" style="background:#fff;color:#333;border:1px solid #ccc;border-radius:3px;min-width:24px;height:24px;padding:0 6px;cursor:pointer;font:600 12px \'IBM Plex Sans\',system-ui" onmouseover="this.style.background=\'#f4f4f4\'" onmouseout="this.style.background=\'#fff\'">' + t + '</button>'; }
    ed.innerHTML = '<span style="font:600 11px \'IBM Plex Mono\',monospace;padding:0 4px;color:#16315E">1"=' + Math.round(72 / S.planProj.ppf) + '\'</span>'
      + btn('zin', '−', 'Zoom in') + btn('zout', '+', 'Zoom out')
      + '<span style="opacity:.4">|</span>' + btn('rl', '↺', 'Rotate left') + btn('rr', '↻', 'Rotate right')
      + '<span style="opacity:.4">|</span>' + btn('north', '⊙ N', 'True north') + btn('ext', '⤢ Fit', 'Zoom to extent');
    var svg = $('pl-sheet'), ctm = svg.getScreenCTM(), pt = svg.createSVGPoint();
    pt.x = PWIN.x0; pt.y = PWIN.y0; var sp = pt.matrixTransform(ctm);
    ed.style.left = Math.max(8, Math.min(window.innerWidth - 320, sp.x + 4)) + 'px';
    ed.style.top = Math.max(60, sp.y + 4) + 'px';
    ed.style.display = 'flex';
    Array.prototype.forEach.call(ed.querySelectorAll('button'), function (b) { b.onclick = function () { planAction(b.getAttribute('data-a')); }; });
  }
  function planAction(a) {
    if (!S.selId) return;
    var pv = S.planView || (S.planView = { rot: null, sc: null, center: null }), P = S.planProj, rot = P ? P.rot : 0;
    var curSc = P ? Math.round(72 / P.ppf) : 100, i = EFL_SCALES.indexOf(curSc);
    if (i < 0) i = EFL_SCALES.reduce(function (b, s, k) { return Math.abs(s - curSc) < Math.abs(EFL_SCALES[b] - curSc) ? k : b; }, 0);
    if (a === 'zin') { pv.sc = EFL_SCALES[Math.max(0, i - 1)]; }
    else if (a === 'zout') { pv.sc = EFL_SCALES[Math.min(EFL_SCALES.length - 1, i + 1)]; }
    else if (a === 'rl') { pv.rot = rot - 15; }
    else if (a === 'rr') { pv.rot = rot + 15; }
    else if (a === 'north') { pv.rot = 0; pv.sc = null; pv.center = null; }    // true north + refit
    else if (a === 'ext') { pv.sc = null; pv.center = null; }                   // zoom to extent (keep rotation)
    var s = S.sections.find(function (x) { return x.id === S.selId; }); if (s) renderSheet(s);
  }

  // ---- FTR library (per-park PDF store; reference/QC pane, NOT printed) ------
  var FTR_DB = 'roadwalk2_plans', FTR_STORE = 'ftr', CO_STORE = 'callouts', PARK_STORE = 'parks', SHEET_STORE = 'sheets', LW_STORE = 'linework', _ftrURL = null;
  function ftrDB() {
    return new Promise(function (res, rej) {
      var rq = indexedDB.open(FTR_DB, 5);
      rq.onupgradeneeded = function () {
        var db = rq.result;
        if (!db.objectStoreNames.contains(FTR_STORE)) db.createObjectStore(FTR_STORE, { keyPath: 'id' });
        if (!db.objectStoreNames.contains(CO_STORE)) db.createObjectStore(CO_STORE, { keyPath: 'id' });
        if (!db.objectStoreNames.contains(PARK_STORE)) db.createObjectStore(PARK_STORE, { keyPath: 'id' });
        if (!db.objectStoreNames.contains(SHEET_STORE)) db.createObjectStore(SHEET_STORE, { keyPath: 'id' });
        if (!db.objectStoreNames.contains(LW_STORE)) db.createObjectStore(LW_STORE, { keyPath: 'id' });
      };
      rq.onsuccess = function () { res(rq.result); };
      rq.onerror = function () { rej(rq.error); };
    });
  }
  function readLinework(park, route) {
    return ftrDB().then(function (db) {
      if (!db.objectStoreNames.contains(LW_STORE)) return [];
      return new Promise(function (res) {
        var rq = db.transaction(LW_STORE, 'readonly').objectStore(LW_STORE).get(coKey(park, route));
        rq.onsuccess = function () { res((rq.result && rq.result.features) || []); };
        rq.onerror = function () { res([]); };
      });
    }).catch(function () { return []; });
  }
  // Composed sheet (layout + panel assignments/views) per park.
  function saveComposition() {
    var park = S.ftrPark || S.park; if (!park) return;
    var panels = (S.panels || []).map(function (p) { var o = panelObj(p); return o ? { routeId: o.routeId, view: o.view || null, seg: o.seg || null } : null; });
    ftrDB().then(function (db) { try { db.transaction(SHEET_STORE, 'readwrite').objectStore(SHEET_STORE).put({ id: park, layout: S.layout, stripN: S.stripN, panels: panels }); } catch (e) {} });
  }
  function readComposition(park) {
    return ftrDB().then(function (db) {
      if (!db.objectStoreNames.contains(SHEET_STORE)) return null;
      return new Promise(function (res) {
        var rq = db.transaction(SHEET_STORE, 'readonly').objectStore(SHEET_STORE).get(park);
        rq.onsuccess = function () { res(rq.result || null); }; rq.onerror = function () { res(null); };
      });
    }).catch(function () { return null; });
  }
  // Plans caches each park it sees (so the park selector can reopen any of them,
  // even though RoadWalk2 only keeps the ONE active park loaded at a time).
  function cachePark(key, name, sections, c6segs) {
    if (!key) return Promise.resolve();
    return ftrDB().then(function (db) {
      return new Promise(function (res) {
        var tx = db.transaction(PARK_STORE, 'readwrite');
        tx.objectStore(PARK_STORE).put({ id: key, park: key, name: name || key, sections: sections || [], segments: c6segs || [], savedAt: Date.now() });
        tx.oncomplete = res; tx.onerror = res;
      });
    }).catch(function () {});
  }
  function readParks() {
    return ftrDB().then(function (db) {
      return new Promise(function (res) {
        var rq = db.transaction(PARK_STORE, 'readonly').objectStore(PARK_STORE).getAll();
        rq.onsuccess = function () { res(rq.result || []); };
        rq.onerror = function () { res([]); };
      });
    }).catch(function () { return []; });
  }
  function coKey(park, route) { return (park || '') + '|' + (route || ''); }
  function readCallouts(park, route) {
    return ftrDB().then(function (db) {
      return new Promise(function (res) {
        var rq = db.transaction(CO_STORE, 'readonly').objectStore(CO_STORE).get(coKey(park, route));
        rq.onsuccess = function () { res((rq.result && rq.result.callouts) || []); };
        rq.onerror = function () { res([]); };
      });
    }).catch(function () { return []; });
  }
  function saveCallouts() {
    var s = S.sections.find(function (x) { return x.id === S.selId; }); if (!s) return;
    var rid = identOf(s), key = coKey(S.ftrPark || S.park, rid);
    S.coCache[rid] = S.callouts.slice();      // keep the composer's cache in sync with 1-up edits
    ftrDB().then(function (db) {
      try { db.transaction(CO_STORE, 'readwrite').objectStore(CO_STORE).put({ id: key, callouts: S.callouts }); } catch (e) {}
    });
  }
  function readFTR(park) {
    if (!park) return Promise.resolve([]);
    return ftrDB().then(function (db) {
      return new Promise(function (res) {
        var rq = db.transaction(FTR_STORE, 'readonly').objectStore(FTR_STORE).get(park);
        rq.onsuccess = function () { res((rq.result && rq.result.files) || []); };
        rq.onerror = function () { res([]); };
      });
    }).catch(function () { return []; });
  }
  function saveFTR(park, files) {
    return ftrDB().then(function (db) {
      return new Promise(function (res, rej) {
        var tx = db.transaction(FTR_STORE, 'readwrite');
        tx.objectStore(FTR_STORE).put({ id: park, park: park, files: files });
        tx.oncomplete = res; tx.onerror = function () { rej(tx.error); };
      });
    });
  }
  function initFTR() {
    var up = $('pl-ftr-up'), inp = $('pl-ftr-file'), sel = $('pl-ftr-sel');
    if (up && inp) up.addEventListener('click', function () { inp.click(); });
    if (inp) inp.addEventListener('change', function () {
      var chosen = Array.prototype.slice.call(inp.files || []); inp.value = '';
      if (!chosen.length) return;
      Promise.all(chosen.map(function (f) {
        return f.arrayBuffer().then(function (buf) {
          return { name: f.name, blob: new Blob([buf], { type: f.type || 'application/pdf' }) };
        });
      })).then(function (added) {
        added.forEach(function (x) {
          var i = S.ftrFiles.findIndex(function (y) { return y.name === x.name; });
          if (i >= 0) S.ftrFiles[i] = x; else S.ftrFiles.push(x);   // replace same-name
        });
        return saveFTR(S.ftrPark || S.park, S.ftrFiles);
      }).then(function () { renderFTRPane(S.ftrFiles.length - 1); });
    });
    if (sel) sel.addEventListener('change', function () { showFTR(parseInt(sel.value, 10) || 0); });
  }
  function renderFTRPane(idx) {
    var sel = $('pl-ftr-sel');
    if (sel) {
      sel.innerHTML = S.ftrFiles.map(function (f, i) { return '<option value="' + i + '">' + esc(f.name) + '</option>'; }).join('');
      sel.style.display = S.ftrFiles.length ? '' : 'none';
    }
    showFTR(idx || 0);
  }
  function showFTR(idx) {
    var view = $('pl-ftr-view'); if (!view) return;
    if (_ftrURL) { try { URL.revokeObjectURL(_ftrURL); } catch (e) {} _ftrURL = null; }
    var f = S.ftrFiles[idx];
    if (!f) {
      view.innerHTML = '<div class="ftr-empty">No Field Trip Report uploaded for this park yet.<br>Use <b>⬆ Upload FTR</b> to add the Appendix&nbsp;C PDF(s).</div>';
      return;
    }
    _ftrURL = URL.createObjectURL(f.blob);
    view.innerHTML = '<iframe src="' + _ftrURL + '#toolbar=1&navpanes=0" title="' + esc(f.name) + '"></iframe>';
    var sel = $('pl-ftr-sel'); if (sel) sel.value = String(idx);
  }

  // ---- resizable panes (aerial | FTR  above the sheet) ----------------------
  function mapResize() { if (S.map) setTimeout(function () { try { S.map.invalidateSize(); } catch (e) {} }, 0); }
  function dragSplit(el, onMove, horiz) {
    el.addEventListener('mousedown', function (e) {
      e.preventDefault();
      var start = horiz ? e.clientX : e.clientY;
      function mv(ev) { var cur = horiz ? ev.clientX : ev.clientY; onMove(cur - start); start = cur; }
      function up() { document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up); document.body.style.userSelect = ''; }
      document.body.style.userSelect = 'none';
      document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
    });
  }
  function initSplitters() {
    var vs = $('pl-vsplit'), hs = $('pl-hsplit'), aerial = $('pl-aerial'), ftr = $('pl-ftr'), toprow = $('pl-toprow');
    if (vs && aerial && ftr) dragSplit(vs, function (dx) {
      var total = aerial.offsetWidth + ftr.offsetWidth;
      var aw = Math.max(80, Math.min(total - 80, aerial.offsetWidth + dx));
      aerial.style.flex = '0 0 ' + aw + 'px'; ftr.style.flex = '1 1 auto';
      mapResize();
    }, true);
    if (hs && toprow) dragSplit(hs, function (dy) {
      toprow.style.flex = '0 0 ' + Math.max(100, toprow.offsetHeight + dy) + 'px';
      mapResize();
    }, false);
  }

  // ---- callouts (arrowed-leader text boxes placed on the plan) --------------
  var CO_FS = 7.5, CO_LH = 9.2, CO_PAD = 3.6;
  function coBoxSize(co) {
    var lines = String(co.text || '').split('\n');
    var maxch = lines.reduce(function (m, l) { return Math.max(m, l.length); }, 1);
    return { w: Math.max(42, Math.round(maxch * CO_FS * 0.5 + 2 * CO_PAD)),
             h: Math.round(lines.length * CO_LH + 2 * CO_PAD), lines: lines };
  }
  function rectBorderPoint(x, y, w, h, px, py) {
    var cx = x + w / 2, cy = y + h / 2, dx = px - cx, dy = py - cy;
    if (!dx && !dy) return { x: cx, y: cy };
    var t = Math.min((w / 2) / Math.abs(dx || 1e-9), (h / 2) / Math.abs(dy || 1e-9));
    return { x: cx + dx * t, y: cy + dy * t };
  }
  function leaderHead(type, ax, ay, cx, cy) {
    var dx = ax - cx, dy = ay - cy, L = Math.hypot(dx, dy) || 1, ux = dx / L, uy = dy / L, nx = -uy, ny = ux;
    if (type === 'dot') return '<circle cx="' + ax.toFixed(1) + '" cy="' + ay.toFixed(1) + '" r="2.4" fill="#000"/>';
    if (type === 'area') {   // open (unfilled) arrowhead
      return '<polyline points="' + (ax - ux * 7 - nx * 3).toFixed(1) + ',' + (ay - uy * 7 - ny * 3).toFixed(1) + ' ' + ax.toFixed(1) + ',' + ay.toFixed(1) +
        ' ' + (ax - ux * 7 + nx * 3).toFixed(1) + ',' + (ay - uy * 7 + ny * 3).toFixed(1) + '" fill="none" stroke="#000" stroke-width="0.9"/>';
    }
    return '<polygon points="' + ax.toFixed(1) + ',' + ay.toFixed(1) + ' ' + (ax - ux * 6.5 - nx * 2.4).toFixed(1) + ',' + (ay - uy * 6.5 - ny * 2.4).toFixed(1) +
      ' ' + (ax - ux * 6.5 + nx * 2.4).toFixed(1) + ',' + (ay - uy * 6.5 + ny * 2.4).toFixed(1) + '" fill="#000"/>';
  }
  // Shared callout renderer: tip and boxTL already in sheet coords (panel-rotated if needed).
  function calloutSVG(co, tip, boxTL, sel, interactive) {
    var sz = coBoxSize(co), bw = sz.w, bh = sz.h, bx = boxTL[0], by = boxTL[1], cx = bx + bw / 2, cy = by + bh / 2, tx = tip[0], ty = tip[1];
    var an = rectBorderPoint(bx, by, bw, bh, tx, ty);
    var g = ['<g class="pl-co" data-cid="' + co.cid + '">'];
    g.push('<line x1="' + an.x.toFixed(1) + '" y1="' + an.y.toFixed(1) + '" x2="' + tx.toFixed(1) + '" y2="' + ty.toFixed(1) + '" stroke="#000" stroke-width="0.8"/>');
    g.push(leaderHead(co.type, tx, ty, cx, cy));
    g.push('<rect class="pl-co-box" x="' + bx.toFixed(1) + '" y="' + by.toFixed(1) + '" width="' + bw + '" height="' + bh + '" fill="#fff" stroke="#000" stroke-width="' + (sel ? 1.1 : 0.8) + '"' + (sel ? ' stroke-dasharray="3 1.5"' : '') + (interactive ? ' style="cursor:move"' : '') + '/>');
    sz.lines.forEach(function (ln, i) {
      g.push('<text x="' + (bx + CO_PAD).toFixed(1) + '" y="' + (by + CO_PAD + CO_FS + i * CO_LH).toFixed(1) + '" font-family="' + EFLFONT + '" font-size="' + CO_FS + '" style="pointer-events:none">' + esc(ln) + '</text>');
    });
    if (sel && interactive) g.push('<rect class="pl-co-tip" x="' + (tx - 3).toFixed(1) + '" y="' + (ty - 3).toFixed(1) + '" width="6" height="6" fill="#2E86DE" stroke="#fff" stroke-width="0.7" style="cursor:crosshair"/>');
    g.push('</g>');
    return g.join('');
  }
  // Migrate a legacy callout (sheet-coord only) to a geographic anchor, using a {fwd,inv} proj.
  function ensureCoGeo(co, proj) {
    var changed = false;
    if (!isFinite(co.lat) && isFinite(co.tx)) { var t = proj.inv(co.tx, co.ty); co.lat = t[0]; co.lng = t[1]; changed = true; }
    if (!isFinite(co.blat) && isFinite(co.bx)) { var b = proj.inv(co.bx, co.by); co.blat = b[0]; co.blng = b[1]; changed = true; }
    return changed;
  }
  function drawCallouts() {
    var layer = document.getElementById('pl-colayer'); if (!layer) return;
    if (!S.selId) { layer.innerHTML = ''; return; }
    var proj = planProjFns(); if (!proj) { layer.innerHTML = ''; return; }
    var migrated = false;
    var out = S.callouts.map(function (co) {
      if (ensureCoGeo(co, proj)) migrated = true;
      var tip, box;
      if (co._dragging) { tip = [co.tx, co.ty]; box = [co.bx, co.by]; }   // live drag uses sheet coords
      else { tip = proj.fwd(co.lat, co.lng); box = proj.fwd(co.blat, co.blng); co.tx = tip[0]; co.ty = tip[1]; co.bx = box[0]; co.by = box[1]; }
      return calloutSVG(co, tip, box, S.selCallout === co.cid, true);
    });
    layer.innerHTML = out.join('');
    if (migrated) saveCallouts();
    Array.prototype.forEach.call(layer.querySelectorAll('.pl-co'), function (gEl) {
      var cid = gEl.getAttribute('data-cid');
      var box = gEl.querySelector('.pl-co-box'), tip = gEl.querySelector('.pl-co-tip');
      if (box) box.addEventListener('mousedown', function (e) { startCoDrag(e, cid, 'box'); });
      if (tip) tip.addEventListener('mousedown', function (e) { startCoDrag(e, cid, 'tip'); });
    });
  }
  function svgPt(evt) {
    var svg = $('pl-sheet'), m = svg.getScreenCTM().inverse(), p = svg.createSVGPoint();
    p.x = evt.clientX; p.y = evt.clientY; var r = p.matrixTransform(m); return { x: r.x, y: r.y };
  }
  function startCoDrag(e, cid, what) {
    e.preventDefault(); e.stopPropagation();
    S.selCallout = cid;
    var co = S.callouts.find(function (c) { return c.cid === cid; }); if (!co) { drawCallouts(); return; }
    var start = svgPt(e), obx = co.bx, oby = co.by, otx = co.tx, oty = co.ty, moved = false;
    co._dragging = what;
    function mv(ev) {
      var p = svgPt(ev), dx = p.x - start.x, dy = p.y - start.y;
      if (Math.abs(dx) + Math.abs(dy) > 0.6) moved = true;
      if (what === 'box') { co.bx = obx + dx; co.by = oby + dy; } else { co.tx = otx + dx; co.ty = oty + dy; }
      drawCallouts();
    }
    function up() {
      document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up);
      delete co._dragging;
      var proj = planProjFns();
      if (proj) {                                     // bake the drag back into the geographic anchor
        if (what === 'box') { var b = proj.inv(co.bx, co.by); co.blat = b[0]; co.blng = b[1]; }
        else { var t = proj.inv(co.tx, co.ty); co.lat = t[0]; co.lng = t[1]; }
      }
      drawCallouts(); saveCallouts();
      if (!moved) openCalloutEditor(cid);
    }
    document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
    drawCallouts();
  }
  function enterAddCallout() {
    if (!S.selId) { alert('Select a route first.'); return; }
    S.addMode = true; var svg = $('pl-sheet'); if (svg) svg.style.cursor = 'crosshair';
    function once(e) {
      svg.removeEventListener('click', once); svg.style.cursor = ''; S.addMode = false;
      var p = svgPt(e), cid = 'co' + Date.now();
      var bxp = Math.max(56, Math.min(1110, p.x - 120)), byp = Math.max(60, Math.min(686, p.y - 46));
      var proj = planProjFns();
      var co = { cid: cid, text: 'New callout', type: 'arrow', tx: p.x, ty: p.y, bx: bxp, by: byp };
      if (proj) { var t = proj.inv(p.x, p.y), b = proj.inv(bxp, byp); co.lat = t[0]; co.lng = t[1]; co.blat = b[0]; co.blng = b[1]; }
      S.callouts.push(co); S.selCallout = cid; drawCallouts(); saveCallouts(); openCalloutEditor(cid);
    }
    if (svg) svg.addEventListener('click', once);
  }
  function openCalloutEditor(cid) {
    var co = S.callouts.find(function (c) { return c.cid === cid; }); if (!co) return;
    S.selCallout = cid; drawCallouts();
    var ed = document.getElementById('pl-co-editor');
    if (!ed) {
      ed = document.createElement('div'); ed.id = 'pl-co-editor';
      ed.style.cssText = 'position:fixed;z-index:9999;background:#fff;border:1px solid #16315E;border-radius:8px;box-shadow:0 6px 20px rgba(0,0,0,.3);padding:9px;width:250px;font:12px "IBM Plex Sans",system-ui';
      document.body.appendChild(ed);
    }
    ed.innerHTML =
      '<textarea id="pl-co-text" rows="3" style="width:100%;font:12px inherit;resize:vertical;border:1px solid #c7ccd2;border-radius:6px;padding:5px"></textarea>' +
      '<div style="display:flex;gap:6px;align-items:center;margin-top:7px">' +
      '<label style="font-size:11px;color:#5b6673;display:flex;gap:4px;align-items:center">Leader ' +
      '<select id="pl-co-type" style="font:11px inherit"><option value="arrow">Arrow</option><option value="dot">Dot (point)</option><option value="area">Area (region)</option></select></label>' +
      '<span style="flex:1 1 auto"></span>' +
      '<button id="pl-co-del" style="background:#C0392B;color:#fff;border:0;border-radius:6px;padding:4px 9px;cursor:pointer">Delete</button>' +
      '<button id="pl-co-done" style="background:#2E86DE;color:#fff;border:0;border-radius:6px;padding:4px 9px;cursor:pointer">Done</button></div>';
    var svg = $('pl-sheet'), ctm = svg.getScreenCTM(), pt = svg.createSVGPoint();
    pt.x = co.bx; pt.y = co.by; var sp = pt.matrixTransform(ctm);
    ed.style.left = Math.max(8, Math.min(window.innerWidth - 262, sp.x)) + 'px';
    ed.style.top = Math.max(8, Math.min(window.innerHeight - 150, sp.y + 22)) + 'px';
    ed.style.display = 'block';
    var ta = document.getElementById('pl-co-text'); ta.value = co.text; ta.focus(); ta.select();
    ta.oninput = function () { co.text = ta.value; drawCallouts(); };
    ta.onblur = function () { saveCallouts(); };
    var ty = document.getElementById('pl-co-type'); ty.value = co.type;
    ty.onchange = function () { co.type = ty.value; drawCallouts(); saveCallouts(); };
    document.getElementById('pl-co-del').onclick = function () {
      S.callouts = S.callouts.filter(function (c) { return c.cid !== cid; });
      S.selCallout = null; closeCalloutEditor(); drawCallouts(); saveCallouts();
    };
    document.getElementById('pl-co-done').onclick = function () { closeCalloutEditor(); saveCallouts(); };
  }
  function closeCalloutEditor() { var ed = document.getElementById('pl-co-editor'); if (ed) ed.style.display = 'none'; }
  // Fan callouts into clean left/right columns (boxes at the plan-window edges, leaders to each tip).
  function arrangeCallouts() {
    if (!S.selId || !S.callouts.length) return;
    var proj = planProjFns(); if (!proj) return;
    S.callouts.forEach(function (c) { ensureCoGeo(c, proj); var t = proj.fwd(c.lat, c.lng); c.tx = t[0]; c.ty = t[1]; });
    fanCallouts(S.callouts, PWIN, function (c) { var b = proj.inv(c.bx, c.by); c.blat = b[0]; c.blng = b[1]; });
    drawCallouts(); saveCallouts();
  }
  // Fan callouts to the edges that suit the route's orientation: a WIDE (rotated-horizontal) route
  // gets top/bottom rows; a TALL route gets left/right columns. Boxes track their tip, no overlap.
  // R = window rect; each item needs .tx/.ty (tip) + coBoxSize; onPlace(item) records the final box.
  function fanCallouts(items, R, onPlace) {
    if (!items.length) return;
    var txs = items.map(function (c) { return c.tx; }), tys = items.map(function (c) { return c.ty; });
    var wide = (Math.max.apply(null, txs) - Math.min.apply(null, txs)) >= (Math.max.apply(null, tys) - Math.min.apply(null, tys));
    if (wide) {
      var midY = (R.y0 + R.y1) / 2, T = [], B = [];
      items.forEach(function (c) { (c.ty <= midY ? T : B).push(c); });
      [[T, true], [B, false]].forEach(function (grp) {
        var list = grp[0]; list.sort(function (a, b) { return a.tx - b.tx; });
        var prevR = R.x0 + 4;
        list.forEach(function (c) {
          var sz = coBoxSize(c), bx = Math.min(R.x1 - 4 - sz.w, Math.max(prevR, c.tx - sz.w / 2));
          c.bx = bx; c.by = grp[1] ? (R.y0 + 6) : (R.y1 - 6 - sz.h); onPlace(c); prevR = bx + sz.w + 5;
        });
      });
    } else {
      var midX = (R.x0 + R.x1) / 2, L = [], Rr = [];
      items.forEach(function (c) { (c.tx < midX ? L : Rr).push(c); });
      [[L, true], [Rr, false]].forEach(function (grp) {
        var list = grp[0]; list.sort(function (a, b) { return a.ty - b.ty; });
        var prevB = R.y0 + 4;
        list.forEach(function (c) {
          var sz = coBoxSize(c), bx = grp[1] ? (R.x0 + 6) : (R.x1 - 6 - sz.w);
          var by = Math.min(R.y1 - 4 - sz.h, Math.max(prevB, c.ty - sz.h / 2));
          c.bx = bx; c.by = by; onPlace(c); prevB = by + sz.h + 4;
        });
      });
    }
  }
  function initCallouts() {
    var add = $('pl-co-add'); if (add) add.addEventListener('click', enterAddCallout);
    var tidy = $('pl-co-tidy'); if (tidy) tidy.addEventListener('click', arrangeCallouts);
    var svg = $('pl-sheet');
    if (svg) svg.addEventListener('click', function (e) {
      if (S.addMode) return;
      if (!e.target.closest || !e.target.closest('.pl-co')) { S.selCallout = null; closeCalloutEditor(); drawCallouts(); }
    });
    window.__plansArrange = arrangeCallouts;   // callable for scripted first-pass tidy
  }

  // ---- import callouts (from the offline FTR-extraction JSON) ----------------
  // Projection for a route (same math as renderSheet): lat/lng -> sheet points.
  function computeProj(s) {
    var lls = toLatLngs(s.alignment); if (!lls.length) return null;
    var lat0 = lls.reduce(function (a, p) { return a + p[0]; }, 0) / lls.length;
    var kx = Math.cos(lat0 * Math.PI / 180) || 1;
    var pts = lls.map(function (p) { return [p[1] * FT_PER_DEG * kx, p[0] * FT_PER_DEG]; });
    var xs = pts.map(function (p) { return p[0]; }), ys = pts.map(function (p) { return p[1]; });
    var minX = Math.min.apply(null, xs), maxX = Math.max.apply(null, xs);
    var minY = Math.min.apply(null, ys), maxY = Math.max.apply(null, ys);
    var pw = PWIN.x1 - PWIN.x0, ph = PWIN.y1 - PWIN.y0;
    var ppf = 72 / planScale(Math.max(((maxX - minX) || 1) / pw, ((maxY - minY) || 1) / ph) * 72 / 0.9);
    var cxf = (minX + maxX) / 2, cyf = (minY + maxY) / 2, mx = (PWIN.x0 + PWIN.x1) / 2, my = (PWIN.y0 + PWIN.y1) / 2;
    return {
      fwd: function (lat, lng) { return [mx + (lng * FT_PER_DEG * kx - cxf) * ppf, my - (lat * FT_PER_DEG - cyf) * ppf]; },
      inv: function (x, y) { return [((my - y) / ppf + cyf) / FT_PER_DEG, ((x - mx) / ppf + cxf) / (FT_PER_DEG * kx)]; }
    };
  }
  // Forward projection for a composed panel's fit (lat/lng -> pre-rotation sheet pt).
  function fitFwd(fit, lat, lng) { return [fit.mx + (lng * FT_PER_DEG * fit.kx - fit.cxf) * fit.ppf, fit.my - (lat * FT_PER_DEG - fit.cyf) * fit.ppf]; }
  // Rotate a sheet point about (cx,cy) by deg (to match a panel's rotate() group while keeping text upright).
  function rotatePt(p, cx, cy, deg) {
    if (!deg) return [p[0], p[1]];
    var r = deg * Math.PI / 180, c = Math.cos(r), s = Math.sin(r), dx = p[0] - cx, dy = p[1] - cy;
    return [cx + dx * c - dy * s, cy + dx * s + dy * c];
  }
  // Auto-rotation (deg, screen) that turns a route's principal axis horizontal to fill the landscape sheet.
  function autoRotFill(pts, cxf, cyf) {
    var Sxx = 0, Syy = 0, Sxy = 0;
    pts.forEach(function (p) { var ox = p[0] - cxf, oy = -(p[1] - cyf); Sxx += ox * ox; Syy += oy * oy; Sxy += ox * oy; });
    var rot = -0.5 * Math.atan2(2 * Sxy, Sxx - Syy) * 180 / Math.PI;
    while (rot > 90) rot -= 180; while (rot <= -90) rot += 180;
    return Math.round(rot);
  }
  // The 1-up plan projection (north-up fit + plan rotation), stored by renderSheet so callouts stay in sync.
  function planProjFns() {
    var P = S.planProj; if (!P) return null;
    function nf(lat, lng) { return [P.mx + (lng * FT_PER_DEG * P.kx - P.cxf) * P.ppf, P.my - (lat * FT_PER_DEG - P.cyf) * P.ppf]; }
    function ni(x, y) { return [((P.my - y) / P.ppf + P.cyf) / FT_PER_DEG, ((x - P.mx) / P.ppf + P.cxf) / (FT_PER_DEG * P.kx)]; }
    return {
      fwd: function (lat, lng) { return rotatePt(nf(lat, lng), P.mx, P.my, P.rot); },
      inv: function (x, y) { var q = rotatePt([x, y], P.mx, P.my, -P.rot); return ni(q[0], q[1]); }
    };
  }
  function initImportCallouts() {
    var btn = $('pl-co-import'), inp = $('pl-co-imp-file');
    if (btn && inp) btn.addEventListener('click', function () { inp.click(); });
    if (inp) inp.addEventListener('change', function () {
      var f = inp.files && inp.files[0]; inp.value = '';
      if (f) f.text().then(importCalloutsJSON);
    });
    window.__plansImport = importCalloutsJSON;   // scripted import (same path as the file picker)
  }
  // Accepts both the app format ({routes:{ident:[{text,lat,lng,type,side}]}}) and the offline
  // extraction format ({park,routes:{ "<ident>"|"lot:<ident>": {callouts:[...],geo_method,geo_confidence,...}}}).
  function importCalloutsJSON(txt) {
    var data; try { data = JSON.parse(txt); } catch (e) { alert('Not valid JSON.'); return; }
    var routes = data.routes || data || {}, rids = Object.keys(routes), placed = 0, matched = [], unmatched = [], lowConf = [];
    var jobs = rids.map(function (rid) {
      var entry = routes[rid];
      var arr = Array.isArray(entry) ? entry : ((entry && entry.callouts) || []);   // extraction: .callouts; app: array
      var ident = String(rid).replace(/^lot:/i, '');                                 // lot:CAHA-0900 -> CAHA-0900
      var sec = S.sections.find(function (s) { return identOf(s) === ident; });
      if (!sec) { if (arr.length) unmatched.push(ident); return Promise.resolve(); }
      matched.push(ident);
      if (entry && entry.geo_confidence === 'low') lowConf.push(ident);
      var proj = computeProj(sec); if (!proj) return Promise.resolve();
      var cos = arr.filter(function (c) { return isFinite(c.lat) && isFinite(c.lng); }).map(function (c, i) {
        var tip = proj.fwd(c.lat, c.lng), dx = (c.side === 'R') ? 90 : -120;
        var bxp = Math.max(56, Math.min(1110, tip[0] + dx)), byp = Math.max(60, Math.min(686, tip[1] - 40)), bll = proj.inv(bxp, byp);
        placed++;
        return { cid: 'im' + Date.now() + '_' + i + '_' + Math.random().toString(36).slice(2, 6),
                 text: c.text || '', type: c.type || 'arrow',
                 lat: c.lat, lng: c.lng, blat: bll[0], blng: bll[1],
                 tx: Math.round(tip[0] * 10) / 10, ty: Math.round(tip[1] * 10) / 10, bx: Math.round(bxp), by: Math.round(byp) };
      });
      var lw = (entry && Array.isArray(entry.linework)) ? entry.linework.filter(function (f) { return f && f.coords && f.coords.length > 1; }) : [];
      if (!cos.length && !lw.length) return Promise.resolve();
      var key = coKey(S.ftrPark || S.park, ident), park2 = S.ftrPark || S.park;
      return readCallouts(park2, ident).then(function (ex) {
        return ftrDB().then(function (db) {
          return new Promise(function (res) {
            var tx = db.transaction([CO_STORE, LW_STORE], 'readwrite');
            if (cos.length) tx.objectStore(CO_STORE).put({ id: key, callouts: ex.concat(cos) });
            if (lw.length) tx.objectStore(LW_STORE).put({ id: key, features: lw });   // treatment linework
            tx.oncomplete = res; tx.onerror = res;
          });
        });
      });
    });
    Promise.all(jobs).then(function () {
      matched.forEach(function (r) { delete S.coCache[r]; delete S.lwCache[r]; });   // force re-read of imported routes
      if (S.layout && S.layout !== '1') renderComposedSheet();
      if (S.selId) { var s = S.sections.find(function (x) { return x.id === S.selId; });
        if (s) selectSection(S.selId); }
      alert('Imported ' + placed + ' callout(s) across ' + matched.length + ' route(s).' +
        (unmatched.length ? '\nNot found in this park: ' + unmatched.join(', ') : '') +
        (lowConf.length ? '\n⚠ Low-confidence georef (verify): ' + lowConf.join(', ') : ''));
    });
  }

  // ---- print ----------------------------------------------------------------
  function printSheet() {
    var svg = $('pl-sheet');
    if (!svg || !S.selId) { alert('Pick a route first.'); return; }
    var w = window.open('', '_blank');
    if (!w) { alert('Pop-up blocked — allow pop-ups to print.'); return; }
    var markup = new XMLSerializer().serializeToString(svg);
    w.document.write('<!doctype html><title>Plan Sheet</title>' +
      '<style>@page{size:17in 11in;margin:0}html,body{margin:0}svg{width:17in;height:11in;display:block}</style>' +
      markup +
      '<scr' + 'ipt>window.addEventListener("load",function(){setTimeout(function(){window.print();},300);});</scr' + 'ipt>');
    w.document.close();
  }

  // ---- wire up --------------------------------------------------------------
  document.addEventListener('DOMContentLoaded', function () {
    var pb = $('pl-print'); if (pb) pb.addEventListener('click', printSheet);
    initFTR();
    initSplitters();
    initCallouts();
    initImportCallouts();
    initParkSelector();
    initComposer();
    init();
  });
})();
