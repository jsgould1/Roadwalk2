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

  // ---- state ----------------------------------------------------------------
  var S = { park: '', sections: [], counts: {}, selId: null, map: null,
            baseLayer: null, geoLayer: null };

  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  // A section's ident (road or lot) as used for photo tagging + titleblock.
  function identOf(s) { return s.project_code || s.route_id || s.id || ''; }
  function isArea(s) { return s.type === 'area'; }

  // ---- bootstrap ------------------------------------------------------------
  function init() {
    Promise.all([readBundle(), readPhotos()]).then(function (r) {
      var bundle = r[0], photos = r[1] || [];
      if (!bundle || !Array.isArray(bundle.sections) || !bundle.sections.length) {
        $('pl-nav').innerHTML =
          '<div class="pl-empty">No park loaded.<br><br>Open <b>Roadwalk2</b>, load a park ' +
          'in the <b>RIP</b> tab, then come back to <b>Plans</b>.</div>';
        return;
      }
      S.park = bundle.park || bundle.name || '';
      S.sections = bundle.sections.slice();

      // Photo counts per ident: a photo's rip_route (roads) or rip_lot (lots).
      var c = {};
      photos.forEach(function (p) {
        [p && p.rip_route, p && p.rip_lot].forEach(function (k) {
          if (k) c[k] = (c[k] || 0) + 1;
        });
      });
      S.counts = c;

      $('pl-park').textContent = S.park || '(unnamed park)';
      initMap();
      initSheetFrame();
      renderNav();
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
        selectSection(el.getAttribute('data-sid'));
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
    drawSheet(s);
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

  // ---- 11x17 sheet (paper space, ANSI B landscape = 1224 x 792 pt) ----------
  var SHEET_W = 1224, SHEET_H = 792, MARGIN = 36;        // 0.5" border margin
  var TB_W = 320, TB_H = 108;                            // title block (lower-right)

  function initSheetFrame() {
    var svg = $('pl-sheet');
    // Border + inner frame + title block skeleton. Drawing region is the area
    // left of / above the title block, inset by MARGIN.
    var innerX = MARGIN, innerY = MARGIN,
        innerW = SHEET_W - 2 * MARGIN, innerH = SHEET_H - 2 * MARGIN;
    var tbX = SHEET_W - MARGIN - TB_W, tbY = SHEET_H - MARGIN - TB_H;
    svg.setAttribute('viewBox', '0 0 ' + SHEET_W + ' ' + SHEET_H);
    svg.innerHTML =
      '<rect x="18" y="18" width="' + (SHEET_W - 36) + '" height="' + (SHEET_H - 36) + '" fill="#fff" stroke="#16315E" stroke-width="3"/>' +
      '<rect x="' + innerX + '" y="' + innerY + '" width="' + innerW + '" height="' + innerH + '" fill="none" stroke="#16315E" stroke-width="1"/>' +
      '<g id="pl-geom"></g>' +
      // title block
      '<g id="pl-tb">' +
      '<rect x="' + tbX + '" y="' + tbY + '" width="' + TB_W + '" height="' + TB_H + '" fill="#fff" stroke="#16315E" stroke-width="1.5"/>' +
      '<line x1="' + tbX + '" y1="' + (tbY + 34) + '" x2="' + (tbX + TB_W) + '" y2="' + (tbY + 34) + '" stroke="#16315E" stroke-width="0.75"/>' +
      '<line x1="' + tbX + '" y1="' + (tbY + 72) + '" x2="' + (tbX + TB_W) + '" y2="' + (tbY + 72) + '" stroke="#16315E" stroke-width="0.75"/>' +
      '<text x="' + (tbX + 10) + '" y="' + (tbY + 23) + '" font-family="Arial" font-weight="700" font-size="15" fill="#16315E">AECOM — NPS PAVEMENT PRESERVATION</text>' +
      '<text id="tb-park"  x="' + (tbX + 10) + '" y="' + (tbY + 57) + '" font-family="Arial" font-weight="700" font-size="13" fill="#1A1D22">PARK</text>' +
      '<text id="tb-route" x="' + (tbX + 10) + '" y="' + (tbY + 93) + '" font-family="Arial" font-weight="700" font-size="16" fill="#1A1D22">—</text>' +
      '<text id="tb-date"  x="' + (tbX + TB_W - 10) + '" y="' + (tbY + 93) + '" text-anchor="end" font-family="Arial" font-size="11" fill="#5b6673"></text>' +
      '</g>';
    S._draw = { x: innerX + 8, y: innerY + 8, w: innerW - 16, h: innerH - TB_H - 24 };
  }

  function drawSheet(s) {
    var g = $('pl-geom'); if (!g) return;
    var park = (S.park || '').toUpperCase();
    var tbPark = $('tb-park'), tbRoute = $('tb-route'), tbDate = $('tb-date');
    if (tbPark)  tbPark.textContent  = park || 'PARK';
    if (tbRoute) tbRoute.textContent = (identOf(s) || s.name || '—') + (s.name ? ('   ' + s.name) : '');
    if (tbDate)  tbDate.textContent  = new Date().toLocaleDateString();

    // Fit the route's coords into the drawing region (equirectangular preview;
    // real projected placement + aerial raster comes next iteration).
    var lls = toLatLngs(s.alignment);
    if (!lls.length) { g.innerHTML = '<text x="' + (S._draw.x) + '" y="' + (S._draw.y + 20) +
      '" font-family="Arial" font-size="13" fill="#888">No geometry for this route.</text>'; return; }
    var lat0 = lls.reduce(function (a, p) { return a + p[0]; }, 0) / lls.length;
    var k = Math.cos(lat0 * Math.PI / 180) || 1;
    var pts = lls.map(function (p) { return [p[1] * k, p[0]]; });   // [x=lng*k, y=lat]
    var xs = pts.map(function (p) { return p[0]; }), ys = pts.map(function (p) { return p[1]; });
    var minX = Math.min.apply(null, xs), maxX = Math.max.apply(null, xs);
    var minY = Math.min.apply(null, ys), maxY = Math.max.apply(null, ys);
    var bw = (maxX - minX) || 1e-6, bh = (maxY - minY) || 1e-6;
    var d = S._draw, scale = Math.min(d.w / bw, d.h / bh) * 0.92;
    var ox = d.x + (d.w - bw * scale) / 2, oy = d.y + (d.h - bh * scale) / 2;
    var sp = pts.map(function (p) {
      var X = ox + (p[0] - minX) * scale;
      var Y = oy + (maxY - p[1]) * scale;              // flip y (screen space)
      return X.toFixed(1) + ',' + Y.toFixed(1);
    }).join(' ');
    g.innerHTML = isArea(s)
      ? '<polygon points="' + sp + '" fill="#2E86DE22" stroke="#16315E" stroke-width="1.5"/>'
      : '<polyline points="' + sp + '" fill="none" stroke="#C0392B" stroke-width="2.25"/>';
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
    init();
  });
})();
