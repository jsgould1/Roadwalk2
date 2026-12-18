/* RoadWalk2 — Signs module (sibling page, shares the app's IndexedDB).
 * Clusters field photos (RoadWalk2GeoPhotos_v1/geophotos) by location + time into
 * candidate SIGN POSTS, snaps each to its route/station (already on the photos),
 * lets you confirm/edit/assign, persists to roadwalk2_signs, and prints a report.
 * Offline / on-device only — no cloud. */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var FT_PER_DEG = 364000;
  var PHOTO_DB = 'RoadWalk2GeoPhotos_v1', PHOTO_STORE = 'geophotos';
  var ACTIVE_DB = 'roadwalk2-active-v1', ACTIVE_STORE = 'active-project';
  var SIGN_DB = 'roadwalk2_signs', SIGN_STORE = 'signs';

  var S = { allPhotos: [], scope: '*', photoType: 'sign', pool: [], photos: [], posts: [], sel: null, multi: {},
            map: null, base: null, photoLayer: null, postLayer: null, routeLayer: null, bundle: null, libParks: {},
            radius: 12, gap: 45, nearM: 45, assignMode: false, selPhotos: {}, _knownParks: {}, showRoutes: true, showPosts: true, showPhotos: true,
            svArming: false, svPano: null, svDiv: null, svArmedPlace: true, _svWired: false, svSeedAim: null,
            mly: [], mlyLayer: null, mlyShow: true, mlyMissed: false, mlyBuf: 25, mlyById: {} };
  // Photo type tags (group_type) from the main app; only the selected type is clustered into posts.
  var PHOTO_TYPES = { sign: 'Signs', mile_marker: 'Mile Markers', culvert: 'Drainage', pavement: 'Pavement', gate: 'Gates', swale: 'Swales', guardrail: 'Guardrails', wall: 'Ret. Walls', parking: 'Parking', curb: 'Curbs', curb_gutter: 'Curb & Gutter', sidewalk: 'Sidewalks', edge_drop: 'Edge Drops', bridge: 'Bridges', other: 'Other' };
  function typeLabel(t) { return PHOTO_TYPES[t] || (t ? t : '(untagged)'); }
  function inType(p) { if (S.photoType === 'signlist') return !!p._signImport; if (S.photoType === '*') return true; if (S.photoType === 'untagged') return !p.group_type; return (p.group_type || '') === S.photoType; }
  function typedPool() { return S.photoType === '*' ? S.pool : S.pool.filter(inType); }

  // ---- IndexedDB helpers ----------------------------------------------------
  function readAll(dbName, store) {
    return new Promise(function (res) {
      var rq = indexedDB.open(dbName);
      rq.onsuccess = function (e) {
        var db = e.target.result;
        if (!db.objectStoreNames.contains(store)) { res([]); return; }
        var g = db.transaction(store, 'readonly').objectStore(store).getAll();
        g.onsuccess = function () { res(g.result || []); db.close(); }; g.onerror = function () { res([]); db.close(); };
      };
      rq.onerror = function () { res([]); };
    });
  }
  function readBundle() {
    return new Promise(function (res) {
      var rq = indexedDB.open(ACTIVE_DB);
      rq.onsuccess = function (e) {
        var db = e.target.result;
        if (!db.objectStoreNames.contains(ACTIVE_STORE)) { res(null); return; }
        var g = db.transaction(ACTIVE_STORE, 'readonly').objectStore(ACTIVE_STORE).get('bundle');
        g.onsuccess = function () { res(g.result || null); db.close(); }; g.onerror = function () { res(null); db.close(); };
      };
      rq.onerror = function () { res(null); };
    });
  }
  function signsDB() {
    return new Promise(function (res, rej) {
      var rq = indexedDB.open(SIGN_DB, 1);
      rq.onupgradeneeded = function () { var db = rq.result; if (!db.objectStoreNames.contains(SIGN_STORE)) db.createObjectStore(SIGN_STORE, { keyPath: 'id' }); };
      rq.onsuccess = function () { res(rq.result); }; rq.onerror = function () { rej(rq.error); };
    });
  }
  // Load every park's saved posts (one record per park), tag each with its park.
  function loadAllPosts() {
    return signsDB().then(function (db) {
      return new Promise(function (res) {
        var g = db.transaction(SIGN_STORE, 'readonly').objectStore(SIGN_STORE).getAll();
        g.onsuccess = function () {
          var out = [];
          (g.result || []).forEach(function (rec) {
            S._knownParks[rec.id] = 1;
            (rec.posts || []).forEach(function (p) { p._park = p._park || rec.id; out.push(p); });
          });
          res(out);
        };
        g.onerror = function () { res([]); };
      });
    }).catch(function () { return []; });
  }
  // Persist posts grouped by their park, one record per park (empty record if a park's posts were all removed).
  function persist() {
    var byPark = {};
    S.posts.forEach(function (p) { var k = postPark(p) || 'UNK'; S._knownParks[k] = 1; (byPark[k] = byPark[k] || []).push(p); });
    signsDB().then(function (db) {
      try {
        var store = db.transaction(SIGN_STORE, 'readwrite').objectStore(SIGN_STORE);
        Object.keys(S._knownParks).forEach(function (k) { store.put({ id: k, posts: byPark[k] || [] }); });
      } catch (e) {}
    });
  }
  // Every imported park's route/lot linework, keyed by unit code (roadwalk2_lib/sections).
  function readLibrary() {
    return new Promise(function (res) {
      var rq = indexedDB.open('roadwalk2_lib');
      rq.onsuccess = function (e) {
        var db = e.target.result;
        if (!db.objectStoreNames.contains('sections')) { res({}); db.close(); return; }
        var g = db.transaction('sections', 'readonly').objectStore('sections').getAll();
        g.onsuccess = function () {
          var out = {};
          (g.result || []).forEach(function (rec) {
            var unit = rec.unit || (rec.bundle && rec.bundle.park), secs = rec.bundle && rec.bundle.sections;
            if (unit && secs && secs.length) out[unit] = secs;
          });
          res(out); db.close();
        };
        g.onerror = function () { res({}); db.close(); };
      };
      rq.onerror = function () { res({}); };
    });
  }

  // ---- geo helpers ----------------------------------------------------------
  function distM(a, b) {                     // a,b = [lat,lng] -> meters
    var la = (a[0] + b[0]) / 2 * Math.PI / 180;
    return Math.hypot((a[1] - b[1]) * Math.cos(la) * 111320, (a[0] - b[0]) * 110540);
  }
  function centroid(list) {
    var la = 0, lo = 0; list.forEach(function (p) { la += p.lat; lo += p.lng; });
    return [la / list.length, lo / list.length];
  }
  function parseTs(ts) { if (ts == null) return 0; var n = (typeof ts === 'number') ? ts : Date.parse(ts); return isFinite(n) ? n : 0; }
  function minTs(sign) { return sign.photoIds.reduce(function (m, id) { var t = parseTs((photoById(id) || {}).ts); return (m === 0 || (t && t < m)) ? t : m; }, 0); }
  function mode(arr) { var m = {}, best = '', bc = 0; arr.forEach(function (v) { if (!v) return; m[v] = (m[v] || 0) + 1; if (m[v] > bc) { bc = m[v]; best = v; } }); return best; }
  function median(arr) { arr = arr.filter(function (v) { return isFinite(v); }).sort(function (a, b) { return a - b; }); return arr.length ? arr[Math.floor(arr.length / 2)] : null; }
  function fmtSta(ft) { if (!isFinite(ft)) return ''; var v = Math.round(ft); return Math.floor(v / 100) + '+' + ('0' + (v % 100)).slice(-2); }
  // ---- route/station snap: project a post onto the nearest route centerline -------
  function identOfSec(s) { return s.project_code || s.route_id || s.id || ''; }
  function isAreaSec(s) { return s.type === 'area'; }
  function projFt(lat, lng, lat0) { var kx = Math.cos(lat0 * Math.PI / 180) || 1; return [lng * FT_PER_DEG * kx, lat * FT_PER_DEG]; }
  function nearestOnLine(P, pts) {      // min perpendicular distance (ft) + cumulative ft to that point
    var best = { d: 1e18, cum: 0 }, acc = 0;
    for (var i = 1; i < pts.length; i++) {
      var a = pts[i - 1], b = pts[i], abx = b[0] - a[0], aby = b[1] - a[1], L2 = abx * abx + aby * aby || 1e-9;
      var t = ((P[0] - a[0]) * abx + (P[1] - a[1]) * aby) / L2; t = Math.max(0, Math.min(1, t));
      var px = a[0] + abx * t, py = a[1] + aby * t, d = Math.hypot(P[0] - px, P[1] - py), seg = Math.hypot(abx, aby);
      if (d < best.d) { best.d = d; best.cum = acc + seg * t; }
      acc += seg;
    }
    return best;
  }
  // Linework for a given park: the active working-copy bundle wins (has AECOM edits), else the library.
  function sectionsForPark(unit) {
    if (S.bundle && S.bundle.park === unit && S.bundle.sections) return S.bundle.sections;
    return S.libParks[unit] || [];
  }
  function parksWithLinework() {
    var set = {}; Object.keys(S.libParks).forEach(function (u) { set[u] = 1; }); if (S.bundle && S.bundle.park) set[S.bundle.park] = 1;
    return Object.keys(set);
  }
  function parkFromPhotos(ph) { for (var i = 0; i < ph.length; i++) { var k = parkOf(ph[i]); if (k) return k; } return ''; }
  function postPark(post) {
    if (post._park) return post._park;
    var k = parkFromPhotos((post.photoIds || []).map(photoById).filter(Boolean));
    return k || (S.scope !== '*' ? S.scope : (S.bundle && S.bundle.park) || '');
  }
  function snapPost(post, force) {       // fill route/station from the nearest linear section; force overrides
    var secs = sectionsForPark(postPark(post));
    if (!secs.length || !isFinite(post.lat)) return false;
    var lat0 = post.lat, P = projFt(post.lat, post.lng, lat0), best = null;
    secs.forEach(function (s) {
      if (isAreaSec(s)) return; var ll = s.alignment || []; if (ll.length < 2) return;
      var pts = ll.map(function (c) { return projFt(c[1], c[0], lat0); });   // alignment is [lng,lat]
      var r = nearestOnLine(P, pts);
      if (!best || r.d < best.d) best = { d: r.d, cum: r.cum, sec: s };
    });
    if (!best || best.d > 500) return false;    // > ~500 ft from any route: leave it
    var mp = (best.sec.mp_start != null) ? best.sec.mp_start : 0;
    if (force || !post.route) { post.route = identOfSec(best.sec); post.route_name = best.sec.name || ''; post.lot = ''; }
    if (force || post.sta == null) post.sta = mp * 5280 + best.cum;
    return true;
  }
  function pad4(n) { return ('0000' + n).slice(-4); }
  // Route ident for IDs: a road keeps its full ident (CARL-0400AZ); a lot -> <park>-<lot> (CARL-0901).
  function routeIdent(post) { return post.route || (post.lot ? (postPark(post) + '-' + post.lot) : (postPark(post) || 'UNK')); }
  // Assign per-route sequential Post IDs (<ident>_POST-####) and Sign IDs (<ident>_Sign-####, one per photo).
  function assignIds() {
    var byR = {};
    S.posts.forEach(function (p) { var id = routeIdent(p); (byR[id] = byR[id] || []).push(p); });
    Object.keys(byR).forEach(function (id) {
      var list = byR[id].sort(function (a, b) { return ((a.sta || 0) - (b.sta || 0)) || (a.n - b.n); });
      var sign = 0;
      list.forEach(function (p, i) {
        p.postId = id + '_POST-' + pad4(i + 1);
        p.pnum = i + 1;   // per-route post number shown on the map pin (matches the list ID)
        ensureSigns(p);
        p.signs.sort(function (a, b) { return minTs(a) - minTs(b); });
        p.signs.forEach(function (sg) { sign++; sg.sid = id + '_Sign-' + pad4(sign); });
      });
    });
  }

  // ---- map ------------------------------------------------------------------
  // NC OneMap latest orthoimagery as a slippy layer — the ImageServer has no tile
  // cache, so request exportImage per 256px tile from its Web-Mercator bbox.
  function ncOneMapLayer() {
    var T = L.TileLayer.extend({
      getTileUrl: function (c) {
        var n = 1 << c.z, R = 20037508.342789244, w = 2 * R / n;
        var minx = -R + c.x * w, maxx = minx + w, maxy = R - c.y * w, miny = maxy - w;
        return 'https://services.nconemap.gov/secure/rest/services/Imagery/Orthoimagery_Latest/ImageServer/exportImage'
          + '?bbox=' + [minx, miny, maxx, maxy].join(',') + '&bboxSR=3857&imageSR=3857&size=256,256&format=jpgpng&f=image';
      }
    });
    return new T('', { tileSize: 256, maxZoom: 23, maxNativeZoom: 20, attribution: 'NC OneMap Orthoimagery' });
  }
  var NEARMAP_KEY = 'ODdmZDAwYTctODJjOS00MmU3LTk3YzEtOTQzMjk4MjllY2E5';
  var BASEMAPS = {
    esri:        { label: 'Esri Aerial', url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', attr: 'Tiles © Esri — Maxar, Earthstar', maxNative: 19 },
    nconemap:    { label: 'NC OneMap Ortho', custom: ncOneMapLayer },
    nearmap:     { label: 'Nearmap Aerial', url: 'https://api.nearmap.com/tiles/v3/Vert/{z}/{x}/{y}.jpg?apikey=' + NEARMAP_KEY, attr: '© Nearmap', maxNative: 23 },
    usgs_imagery:{ label: 'USGS Imagery', url: 'https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}', attr: 'USGS · The National Map', maxNative: 16 },
    usgs_topo:   { label: 'USGS Topo', url: 'https://basemap.nationalmap.gov/arcgis/rest/services/USGSTopo/MapServer/tile/{z}/{y}/{x}', attr: 'USGS · The National Map', maxNative: 16 },
    esri_street: { label: 'Esri Street', url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', attr: 'Tiles © Esri', maxNative: 19 },
    esri_topo:   { label: 'Esri Topo', url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}', attr: 'Tiles © Esri', maxNative: 19 },
    osm:         { label: 'OSM Street', url: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', attr: '© OpenStreetMap', maxNative: 19 }
  };
  function initMap() {
    if (S.map) return;
    S.map = L.map('sg-map', { zoomControl: true, preferCanvas: true }).setView([35.6, -82], 13);
    S.routeLayer = L.layerGroup().addTo(S.map);     // under photos/posts
    S.photoLayer = L.layerGroup().addTo(S.map);
    S.postLayer = L.layerGroup().addTo(S.map);
    var b = $('sg-base');
    if (b) {
      b.innerHTML = Object.keys(BASEMAPS).map(function (k) { return '<option value="' + k + '">' + esc(BASEMAPS[k].label) + '</option>'; }).join('');
      b.value = 'esri';
      b.addEventListener('change', function () { setBase(b.value); });
    }
    setBase('esri');
    var o = $('sg-opacity'); if (o) o.addEventListener('input', function () { if (S.base) S.base.setOpacity(parseFloat(o.value)); });
    var rt = $('sg-routes'); if (rt) { S.showRoutes = rt.checked; rt.addEventListener('change', function () { S.showRoutes = rt.checked; renderRoutes(); }); }
    var sp = $('sg-showposts'); if (sp) { S.showPosts = sp.checked; sp.addEventListener('change', function () { S.showPosts = sp.checked; renderMap(); }); }
    var sh = $('sg-showphotos'); if (sh) { S.showPhotos = sh.checked; sh.addEventListener('change', function () { S.showPhotos = sh.checked; renderMap(); }); }
    // Armed Street-View capture: a bare map click (not on a dot) opens SV there.
    S.map.on('click', function (e) { if (S.svArming) { openSvAt(e.latlng.lat, e.latlng.lng, e.latlng.lat, e.latlng.lng); } });
  }
  function setBase(kind) {
    if (S.base) { S.map.removeLayer(S.base); S.base = null; }
    var cfg = BASEMAPS[kind] || BASEMAPS.esri, op = $('sg-opacity');
    S.base = cfg.custom ? cfg.custom() : L.tileLayer(cfg.url, { maxZoom: 23, maxNativeZoom: cfg.maxNative || 19, attribution: cfg.attr });
    S.base.setOpacity(op ? parseFloat(op.value) : 1);
    S.base.addTo(S.map);
    if (S.base.bringToBack) S.base.bringToBack();
  }
  // Route centerlines (red) + parking-lot polygons (navy) from the active bundle — the same linework the main map uses.
  function renderRoutes() {
    if (!S.routeLayer) return;
    S.routeLayer.clearLayers();
    if (S.showRoutes === false) return;
    var units = (S.scope === '*') ? parksWithLinework() : [S.scope];
    units.forEach(function (u) {
      sectionsForPark(u).forEach(function (s) {
        var ll = s.alignment || []; if (ll.length < 2) return;
        var pts = ll.map(function (c) { return [c[1], c[0]]; });   // alignment is [lng,lat] -> [lat,lng]
        var label = (u !== S.scope ? u + ' · ' : '') + (identOfSec(s) || '') + (s.name ? ' — ' + s.name : '');
        if (isAreaSec(s)) {
          L.polygon(pts, { color: '#16315E', weight: 1.5, opacity: 0.85, fill: true, fillColor: '#16315E', fillOpacity: 0.06 })
            .bindTooltip(label || 'Lot', { sticky: true }).addTo(S.routeLayer);
        } else {
          L.polyline(pts, { color: '#C0392B', weight: 2.5, opacity: 0.9 })
            .bindTooltip(label, { sticky: true }).addTo(S.routeLayer);
        }
      });
    });
  }
  function postOfPhoto(id) { for (var i = 0; i < S.posts.length; i++) if (S.posts[i].photoIds.indexOf(id) >= 0) return S.posts[i]; return null; }
  function visiblePosts() { return S.scope === '*' ? S.posts : S.posts.filter(function (p) { return postPark(p) === S.scope; }); }
  function photoThumb(p) { return '<img src="' + p.dataUrl + '" style="width:150px;height:auto;display:block;border-radius:3px">'; }
  function photoPopupHTML(p) {
    var owner = postOfPhoto(p.id), meta = [];
    if (p.rip_route) meta.push(esc(p.rip_route));
    if (isFinite(p.rip_route_sta)) meta.push('STA ' + fmtSta(p.rip_route_sta));
    if (p.rip_lot) meta.push('lot ' + esc(p.rip_lot));
    if (isFinite(p.lat)) meta.push(p.lat.toFixed(6) + ', ' + p.lng.toFixed(6));
    if (p.ts) meta.push(esc(new Date(parseTs(p.ts)).toLocaleString()));
    return '<div style="max-width:260px">' + (p.dataUrl ? '<img src="' + p.dataUrl + '" style="width:100%;height:auto;border-radius:4px;display:block;margin-bottom:5px">' : '') +
      '<div style="font:600 11px monospace;color:#16315E">' + esc(p._name || p.id) + '</div>' +
      '<div style="font-size:11px;color:#5b6673">' + meta.join(' · ') + '</div>' +
      (owner ? '<div style="font-size:11px;color:#B8860B;margin-top:3px">' + esc(owner.postId || ('Post ' + owner.n)) + '</div>' : '') + '</div>';
  }
  function renderMap() {
    S.photoLayer.clearLayers(); S.postLayer.clearLayers();
    renderRoutes();
    var bounds = [];
    if (S.showPhotos !== false) S.photos.forEach(function (p) {
      if (!isFinite(p.lat) || !isFinite(p.lng)) return;
      bounds.push([p.lat, p.lng]);
      var owner = postOfPhoto(p.id), inSel = S.sel && owner === S.sel;
      // blue = unassigned sign photo, muted = already on a post, gold = on the selected post
      var color = inSel ? '#B8860B' : (owner ? '#8a94a0' : '#2563A8');
      var mk = L.circleMarker([p.lat, p.lng], { radius: 5, weight: 1, color: '#fff', fillColor: color, fillOpacity: 0.95 });
      if (p.dataUrl) mk.bindTooltip(photoThumb(p), { direction: 'top', opacity: 1, className: 'sg-phototip', offset: [0, -4] });
      mk.on('click', function () { onPhotoClick(p, mk); });
      mk.addTo(S.photoLayer);
    });
    if (S.showPosts !== false) visiblePosts().forEach(function (post) {
      if (!isFinite(post.lat) || !isFinite(post.lng)) return;
      if (S.showPhotos === false) bounds.push([post.lat, post.lng]);
      var cls = 'sg-pin' + (post.confirmed ? '' : ' unconf') + (S.sel === post ? ' sel' : '');
      var icon = L.divIcon({ className: '', html: '<div class="' + cls + '">' + (post.pnum != null ? post.pnum : post.n) + '</div>', iconSize: [24, 24], iconAnchor: [12, 12] });
      L.marker([post.lat, post.lng], { icon: icon, zIndexOffset: 1000 }).on('click', function () { selectPost(post); }).addTo(S.postLayer);
    });
    if (bounds.length && !S._fitted) { try { S.map.fitBounds(bounds, { padding: [40, 40], maxZoom: 18 }); S._fitted = true; } catch (e) {} }
  }
  function fmtClock(ts) { var t = parseTs(ts); if (!t) return ''; try { return new Date(t).toLocaleTimeString(); } catch (e) { return ''; } }
  // Click a sign -> picker of sign photos within S.nearM metres, in timestamp order, to build a post.
  function buildNearbyPopup(p) {
    var maxM = S.nearM || 45;
    var near = S.photos.filter(function (q) { return isFinite(q.lat) && isFinite(q.lng) && distM([p.lat, p.lng], [q.lat, q.lng]) <= maxM; });
    near.sort(function (a, b) { return (parseTs(a.ts) || 0) - (parseTs(b.ts) || 0); });
    if (near.indexOf(p) < 0) near.unshift(p);
    var sel = {}; sel[p.id] = true;
    var wrap = document.createElement('div'); wrap.className = 'sg-nearpop';
    var head = document.createElement('div'); head.className = 'np-head';
    var svBtn = document.createElement('button'); svBtn.className = 'np-sv'; svBtn.title = 'Open Street View aimed at this sign to drop a post by ray-cast'; svBtn.textContent = '📍 Street View';
    svBtn.onclick = function () { if (S.map) S.map.closePopup(); openSvAt(p.lat, p.lng, p.lat, p.lng); };
    head.appendChild(svBtn);
    var ht = document.createElement('div'); ht.innerHTML = '<b>' + esc(p._signLegend || 'Sign') + '</b><br>' + near.length + ' sign photo(s) within ' + maxM + ' m — tick the ones for this post';
    head.appendChild(ht);
    wrap.appendChild(head);
    var list = document.createElement('div'); list.className = 'np-list';
    near.forEach(function (q) {
      var row = document.createElement('label'); row.className = 'np-row' + (q === p ? ' me' : '');
      var cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = !!sel[q.id];
      cb.onchange = function () { sel[q.id] = cb.checked; updateCount(); };
      var img = document.createElement('img'); img.src = q.dataUrl || '';
      var d = Math.round(distM([p.lat, p.lng], [q.lat, q.lng]));
      var meta = document.createElement('span'); meta.className = 'np-meta';
      meta.innerHTML = '<span class="np-t">' + esc(fmtClock(q.ts)) + '</span><span class="np-l">' + esc(q._signLegend || '') + '</span><span class="np-d">' + d + ' m</span>';
      row.appendChild(cb); row.appendChild(img); row.appendChild(meta);
      list.appendChild(row);
    });
    wrap.appendChild(list);
    var bar = document.createElement('div'); bar.className = 'np-bar';
    var cnt = document.createElement('span'); cnt.className = 'np-cnt';
    var mkBtn = document.createElement('button'); mkBtn.textContent = '➕ Create post here';
    bar.appendChild(cnt); bar.appendChild(mkBtn); wrap.appendChild(bar);
    function updateCount() { cnt.textContent = near.filter(function (q) { return sel[q.id]; }).length + ' selected'; }
    updateCount();
    mkBtn.onclick = function () {
      var chosen = near.filter(function (q) { return sel[q.id]; });
      if (!chosen.length) { alert('Tick at least one photo.'); return; }
      var n = S.posts.reduce(function (m, x) { return Math.max(m, x.n); }, 0) + 1;
      var post = makePost(chosen, n);
      post.lat = p.lat; post.lng = p.lng;            // anchor the post at the clicked sign
      if (post.sta == null || !post.route) snapPost(post, false);
      S.posts.push(post); renumber(); persist(); if (S.map) S.map.closePopup();
      selectPost(post);                               // leave it selected so you can click more dots to add images
      $('sg-hint').textContent = 'Post created here with ' + chosen.length + ' photo(s). Click more sign dots to add them, or ✓ Confirm.';
    };
    return wrap;
  }
  function onPhotoClick(p, mk) {
    if (S.svArming) { openSvAt(p.lat, p.lng, p.lat, p.lng); return; }   // armed: open Street View aimed at this sign photo
    if (!S.sel) { if (mk) mk.bindPopup(buildNearbyPopup(p), { maxWidth: 360, minWidth: 300 }).openPopup(); return; }   // no active post: nearby-signs picker
    if (S.sel.photoIds.indexOf(p.id) >= 0) { removePhotoFromPost(S.sel, p.id); }   // toggle membership
    else { var o = postOfPhoto(p.id); if (o) removePhotoFromPost(o, p.id); S.sel.signs.push({ photoIds: [p.id] }); syncPhotoIds(S.sel); }
    recalcPost(S.sel); persist(); renderAll(); renderDetail();
  }

  // ---- Street View post capture (ray-cast) ---------------------------------
  // Ported from the main app (index.html): drop a POST at a precise ground
  // location by clicking it in a Google Street View panorama. The click pixel
  // is converted to a (heading, pitch) ray and intersected with a flat ground
  // plane SV_CAMERA_HEIGHT_FT below the camera.
  var GOOGLE_KEY = 'AIzaSyC08XlTHR2qzT46s19YGKBzjixAznwlzjM';   // same key the main app hardcodes
  var SV_CAMERA_HEIGHT_FT = 8.2, RAY_MAX_DIST_FT = 500, RAY_MIN_PITCH_DEG = 1.0;
  var SV_PHOTO_FOV_MIN = 10, SV_PHOTO_FOV_MAX = 120, SV_PHOTO_ZOOM_LEVEL = 1, SV_PHOTO_SIZE = '1280x1280';

  // Lazy-load Google Maps JS (v=3, no loading=async — bundles geometry so the
  // corporate proxy can't corrupt the separate chunk). Resolves when ready.
  function ensureGoogleSDK() {
    if (window._rwGoogleReady) return window._rwGoogleReady;
    window._rwGoogleReady = new Promise(function (resolve, reject) {
      if (window.google && window.google.maps && window.google.maps.StreetViewPanorama) { resolve(); return; }
      var s = document.createElement('script');
      s.src = 'https://maps.googleapis.com/maps/api/js?key=' + encodeURIComponent(GOOGLE_KEY) + '&v=3';
      s.async = true; s.defer = true;
      s.onerror = function () { reject(new Error('Google Maps JS load failed (check key / billing / proxy)')); };
      s.onload = function () { resolve(); };
      document.head.appendChild(s);
    });
    return window._rwGoogleReady;
  }

  // Cast a ray from the camera at heading/pitch to a ground plane. -> [lat,lng] or null.
  function rayCastToGround(pano, headingDeg, pitchDeg) {
    if (!pano || !pano.getPosition) return null;
    if (pitchDeg >= -RAY_MIN_PITCH_DEG) return null;           // looking up / horizon
    var pitchRad = pitchDeg * Math.PI / 180;
    var horizFt = SV_CAMERA_HEIGHT_FT / Math.tan(-pitchRad);
    if (!isFinite(horizFt) || horizFt > RAY_MAX_DIST_FT || horizFt < 0) return null;
    var pos = pano.getPosition(), camLat = pos.lat(), camLng = pos.lng();
    var headRad = headingDeg * Math.PI / 180;                  // 0=N, +90=E
    var dEastFt = horizFt * Math.sin(headRad), dNorthFt = horizFt * Math.cos(headRad);
    var FT_PER_DEG_LAT = 364320;
    var dLat = dNorthFt / FT_PER_DEG_LAT;
    var dLng = dEastFt / (FT_PER_DEG_LAT * Math.cos(camLat * Math.PI / 180));
    return [camLat + dLat, camLng + dLng];
  }

  // Click pixel -> (heading, pitch) given the pano's current POV + zoom.
  function pixelToHeadingPitch(pano, panoDiv, clientX, clientY) {
    var rect = panoDiv.getBoundingClientRect(), w = rect.width, h = rect.height;
    if (w < 20 || h < 20) return null;
    var px = clientX - rect.left, py = clientY - rect.top;
    var zoom = (pano.getZoom && pano.getZoom()) || 1;
    var hFovDeg = 180 / Math.pow(2, zoom), halfH = hFovDeg / 2, halfV = halfH * (h / w);
    var dxNorm = (px - w / 2) / (w / 2), dyNorm = (py - h / 2) / (h / 2);
    var pov = pano.getPov();
    return { headingDeg: pov.heading + dxNorm * halfH, pitchDeg: pov.pitch - dyNorm * halfV };
  }

  // Initial compass bearing from camera -> aim point (degrees, 0=N).
  function bearingTo(aLat, aLng, bLat, bLng) {
    var r = Math.PI / 180;
    var y = Math.sin((bLng - aLng) * r) * Math.cos(bLat * r);
    var x = Math.cos(aLat * r) * Math.sin(bLat * r) - Math.sin(aLat * r) * Math.cos(bLat * r) * Math.cos((bLng - aLng) * r);
    return (Math.atan2(y, x) / r + 360) % 360;
  }

  function svStatus(msg, ok) { var el = $('sg-sv-status'); if (el) { el.textContent = msg || ''; el.style.color = ok === false ? '#ff8a80' : (ok ? '#9be29b' : '#cdd6e6'); } }
  function showSvModal() { var m = $('sg-sv'); if (m) m.style.display = 'flex'; }
  function closeSvModal() {
    var m = $('sg-sv'); if (m) m.style.display = 'none';
    S.svPano = null; var d = $('sg-sv-pano'); if (d) d.innerHTML = '';
  }

  // Arm the next map/dot click to open Street View there.
  function armSvCapture() {
    S.svArming = true;
    var mc = S.map && S.map.getContainer(); if (mc) mc.style.cursor = 'crosshair';
    $('sg-hint').textContent = 'Street View: click a point on the map (or a sign dot) to open Street View there, then click the sign on the ground.';
    var b = $('sg-svpost'); if (b) b.classList.add('primary');
  }
  function disarmSvCapture() {
    S.svArming = false;
    var mc = S.map && S.map.getContainer(); if (mc) mc.style.cursor = '';
    var b = $('sg-svpost'); if (b) b.classList.remove('primary');
  }

  // Open Street View near (camLat,camLng), aimed toward (aimLat,aimLng).
  function openSvAt(camLat, camLng, aimLat, aimLng) {
    disarmSvCapture();
    if (aimLat == null) { aimLat = camLat; aimLng = camLng; }
    S.svSeedAim = { lat: aimLat, lng: aimLng };
    $('sg-hint').textContent = 'Loading Street View…';
    ensureGoogleSDK().then(function () {
      var svc = new google.maps.StreetViewService();
      // Escalate: tight outdoor → wide outdoor → wide any-source. Mountain-road
      // coverage is sparse, so a small radius often misses the nearest pano.
      var tries = [
        { radius: 120, source: google.maps.StreetViewSource.OUTDOOR },
        { radius: 400, source: google.maps.StreetViewSource.OUTDOOR },
        { radius: 400 },
      ];
      (function attempt(i) {
        if (i >= tries.length) {
          alert('No Street View imagery within ~400 m of that spot. Try a point closer to the road.');
          $('sg-hint').textContent = ''; return;
        }
        var req = { location: { lat: camLat, lng: camLng }, radius: tries[i].radius };
        if (tries[i].source) req.source = tries[i].source;
        svc.getPanorama(req, function (data, status) {
          if (status !== 'OK' || !data || !data.location) { attempt(i + 1); return; }
          onPano(data);
        });
      })(0);
      function onPano(data) {
        var panoDiv = $('sg-sv-pano'); panoDiv.innerHTML = '';
        var camPos = data.location.latLng;
        var heading = bearingTo(camPos.lat(), camPos.lng(), aimLat, aimLng);
        var pano = new google.maps.StreetViewPanorama(panoDiv, {
          pano: data.location.pano,
          pov: { heading: heading, pitch: -10 }, zoom: 1,
          addressControl: false, fullscreenControl: true,
          motionTracking: false, motionTrackingControl: false,
          clickToGo: true, linksControl: true, showRoadLabels: true,
        });
        S.svPano = pano; S.svDiv = panoDiv; S.svArmedPlace = true;
        syncSvPlaceBtn();
        if (!S._svWired) { wireSvClick(panoDiv); S._svWired = true; }
        showSvModal();
        svStatus('Place mode ON — click the base of the sign/post on the ground.', true);
        $('sg-hint').textContent = '';
      }
    }).catch(function (err) { alert('Street View failed: ' + (err && err.message || err)); $('sg-hint').textContent = ''; });
  }

  function syncSvPlaceBtn() {
    var b = $('sg-sv-place'); if (!b) return;
    b.classList.toggle('on', !!S.svArmedPlace);
    b.textContent = S.svArmedPlace ? '🎯 Place mode: ON' : '🎯 Place mode: OFF';
    if (S.svDiv) S.svDiv.style.cursor = S.svArmedPlace ? 'crosshair' : '';
  }

  // Click capture on the pano: a genuine click (not drag/long-press) while in
  // place mode raycasts to the ground and drops a post there.
  function wireSvClick(panoDiv) {
    var dx0 = 0, dy0 = 0, t0 = 0;
    panoDiv.addEventListener('pointerdown', function (e) { dx0 = e.clientX; dy0 = e.clientY; t0 = e.timeStamp; }, true);
    panoDiv.addEventListener('pointerup', function (e) {
      if (!S.svArmedPlace || !S.svPano) return;
      if (Math.hypot(e.clientX - dx0, e.clientY - dy0) > 6) return;   // a drag (pan), not a click
      if (e.timeStamp - t0 > 400) return;                            // a long-press
      e.stopPropagation(); e.preventDefault();                       // suppress pano click-to-navigate
      var ang = pixelToHeadingPitch(S.svPano, panoDiv, e.clientX, e.clientY);
      if (!ang) { svStatus('Could not resolve the click angle — try again.', false); return; }
      var tgt = rayCastToGround(S.svPano, ang.headingDeg, ang.pitchDeg);
      if (!tgt) { svStatus('Click lower — on the ground, not the sky or horizon.', false); return; }
      placePostFromSv(tgt[0], tgt[1], ang);
    }, true);
  }

  // Fetch a Static Street View snapshot framed at the clicked angles.
  function fetchStaticSV(pano, ang) {
    var pos = pano.getPosition(), panoId = pano.getPano && pano.getPano();
    var fovDeg = Math.max(SV_PHOTO_FOV_MIN, Math.min(SV_PHOTO_FOV_MAX, 180 / Math.pow(2, SV_PHOTO_ZOOM_LEVEL)));
    var params = new URLSearchParams({ size: SV_PHOTO_SIZE, heading: ang.headingDeg.toFixed(2), pitch: ang.pitchDeg.toFixed(2), fov: fovDeg.toFixed(2), key: GOOGLE_KEY, return_error_code: 'true' });
    if (panoId) params.set('pano', panoId); else params.set('location', pos.lat() + ',' + pos.lng());
    return fetch('https://maps.googleapis.com/maps/api/streetview?' + params.toString()).then(function (res) {
      if (!res.ok) throw new Error('Static SV HTTP ' + res.status);
      return res.blob();
    }).then(function (blob) {
      if (!blob.type.indexOf || blob.type.indexOf('image/') !== 0) throw new Error('non-image response');
      return new Promise(function (resolve, reject) { var r = new FileReader(); r.onload = function () { resolve(r.result); }; r.onerror = function () { reject(new Error('read failed')); }; r.readAsDataURL(blob); });
    }).then(function (dataUrl) {
      return { dataUrl: dataUrl, source: 'streetview-static', captured_at: new Date().toISOString(),
        meta: { pano_id: panoId, heading: ang.headingDeg, pitch: ang.pitchDeg, fov: fovDeg, from_camera_pos: { lat: pos.lat(), lng: pos.lng() } } };
    });
  }

  function placePostFromSv(lat, lng, ang) {
    var pano = S.svPano;
    var n = S.posts.reduce(function (m, p) { return Math.max(m, p.n); }, 0) + 1;
    var post = { id: 'sp' + Date.now() + Math.random().toString(36).slice(2, 6), n: n,
      photoIds: [], signs: [], confirmed: false, label: '',
      lat: lat, lng: lng, route: '', route_name: '', lot: '', sta: null,
      _park: (S.scope !== '*' ? S.scope : ''), source: 'streetview-raycast',
      _sv_camera: pano && pano.getPosition ? { lat: pano.getPosition().lat(), lng: pano.getPosition().lng() } : null,
      _sv_pano_id: pano && pano.getPano ? pano.getPano() : null };
    snapPost(post, false);                 // route + station from nearest centerline
    S.posts.push(post); renumber(); persist(); selectPost(post);
    var staTxt = isFinite(post.sta) ? ' · STA ' + fmtSta(post.sta) : '';
    svStatus('✓ Post placed' + (post.route ? ' on ' + post.route : '') + staTxt + '. Fetching snapshot…', true);
    $('sg-hint').textContent = 'Post ' + (post.pnum || post.n) + ' placed from Street View' + (post.route ? ' on ' + post.route + staTxt : '') + '. Click sign dots to attach field photos, or ✓ Confirm.';
    // Fire-and-forget snapshot attach
    fetchStaticSV(pano, ang).then(function (photo) {
      post._sv_photo = photo; persist();
      if (S.sel === post) renderDetail();
      svStatus('✓ Post placed + Street View snapshot attached. Click again to place another, or ✕ Close.', true);
    }).catch(function (err) {
      svStatus('✓ Post placed (snapshot failed: ' + (err && err.message || err) + ')', false);
    });
  }

  // ---- Mapillary (guidance-only sign leads) --------------------------------
  // Mapillary is GUIDANCE ONLY: it surfaces sign leads (location + class +
  // MUTCD hint) and flags signs with no post ("possible misses"). The stored /
  // exported data must be backed by the user's OWN images (field photo or SV
  // capture). Posts seeded from a lead are tagged source:'mapillary-guided'.
  var MLY_GRAPH = 'https://graph.mapillary.com';
  // Classified sign categories we keep (skip generic 'object--*' and 'marking--*').
  var MLY_CATS = { regulatory: '#8E44AD', warning: '#E67E22', information: '#2980B9', complementary: '#16A085', construction: '#E74C3C', general: '#7F8C8D' };
  function mlyToken() { try { return localStorage.getItem('rw2_mly_token') || ''; } catch (e) { return ''; } }
  function mlySetToken(t) { try { localStorage.setItem('rw2_mly_token', t || ''); } catch (e) {} }
  function mlyIsSign(v) { return !!MLY_CATS[(v || '').split('--')[0]]; }
  // Minimal value->MUTCD hints (guidance; expand as needed).
  var MLY_MUTCD = { 'regulatory--stop--g1': 'R1-1', 'regulatory--yield--g1': 'R1-2', 'regulatory--no-entry--g1': 'R5-1',
    'regulatory--no-parking--g1': 'R8-3', 'regulatory--one-way-left--g1': 'R6-1L', 'regulatory--one-way-right--g1': 'R6-1R',
    'regulatory--do-not-enter--g1': 'R5-1', 'regulatory--keep-right--g1': 'R4-7', 'regulatory--speed-limit--g1': 'R2-1',
    'warning--curve-left--g1': 'W1-2L', 'warning--curve-right--g1': 'W1-2R', 'warning--pedestrians-crossing--g4': 'W11-2',
    'warning--winding-road-first-left--g1': 'W1-5L', 'warning--road-narrows--g1': 'W5-1',
    'complementary--chevron-left--g1': 'W1-8L', 'complementary--chevron-right--g1': 'W1-8R' };
  function mlyMutcd(v) { return MLY_MUTCD[v] || ''; }
  function mlyClassLabel(v) { var p = (v || '').split('--'); return p.length >= 2 ? p[1].replace(/-/g, ' ') : (v || ''); }

  function inScopeSections() {
    var parks = S.scope === '*' ? parksWithLinework() : [S.scope];
    var secs = [];
    parks.forEach(function (u) { sectionsForPark(u).forEach(function (s) { if ((s.alignment || []).length >= 2) secs.push(s); }); });
    return secs;
  }
  // Collect the ~0.02° grid cells the routes pass through — densified ALONG each
  // segment (not just at vertices, so a long straight segment can't skip a cell)
  // and expanded by one ring of neighbours so a wide buffer still catches signs
  // in cells the route only grazes.
  function mlyCells(secs, step) {
    var cells = {};
    function add(lng, lat) { var gx = Math.floor(lng / step), gy = Math.floor(lat / step); cells[gx + ',' + gy] = [gx, gy]; }
    secs.forEach(function (s) {
      var a = s.alignment;
      for (var i = 0; i < a.length; i++) {
        add(a[i][0], a[i][1]);
        if (i > 0) {
          var p = a[i - 1], q = a[i], dx = q[0] - p[0], dy = q[1] - p[1];
          var n = Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) / (step * 0.5)) || 1;
          for (var k = 1; k < n; k++) add(p[0] + dx * k / n, p[1] + dy * k / n);
        }
      }
    });
    // one-ring neighbour expansion
    var out = {};
    Object.keys(cells).forEach(function (key) {
      var gx = cells[key][0], gy = cells[key][1];
      for (var ax = -1; ax <= 1; ax++) for (var ay = -1; ay <= 1; ay++) out[(gx + ax) + ',' + (gy + ay)] = [(gx + ax) * step, (gy + ay) * step];
    });
    return Object.keys(out).map(function (k) { return out[k]; });
  }
  function mlyFetch() {
    var tok = mlyToken();
    if (!tok) { mlyPromptToken(); return; }
    var secs = inScopeSections();
    if (!secs.length) { alert('No route linework in ' + scopeName() + '. Load a park first (↻ Reload, or build it in the main app).'); return; }
    var step = 0.02, cells = mlyCells(secs, step);
    var lat0 = secs[0].alignment[0][1];
    S._mlyLat0 = lat0;
    var projSecs = secs.map(function (s) { return s.alignment.map(function (c) { return projFt(c[1], c[0], lat0); }); });
    var found = {}, done = 0;
    $('sg-mly-fetch').disabled = true;
    $('sg-hint').textContent = 'Mapillary: fetching ' + cells.length + ' cell(s)…';
    (function fetchCell(i) {
      if (i >= cells.length) { $('sg-mly-fetch').disabled = false; mlyFinish(found); return; }
      var c = cells[i], bbox = c[0].toFixed(5) + ',' + c[1].toFixed(5) + ',' + (c[0] + step).toFixed(5) + ',' + (c[1] + step).toFixed(5);
      fetch(MLY_GRAPH + '/map_features?fields=id,object_value,geometry,first_seen_at,last_seen_at&bbox=' + bbox + '&limit=2000', { headers: { Authorization: 'OAuth ' + tok } })
        .then(function (r) { if (r.status === 401) throw new Error('401'); return r.json(); })
        .then(function (d) {
          (d.data || []).forEach(function (f) {
            if (!mlyIsSign(f.object_value)) return;
            var g = f.geometry && f.geometry.coordinates; if (!g || found[f.id]) return;
            var P = projFt(g[1], g[0], lat0), best = 1e18;
            for (var k = 0; k < projSecs.length; k++) { var r2 = nearestOnLine(P, projSecs[k]); if (r2.d < best) best = r2.d; }
            // keep ALL classified signs with their true distance; buffer filtering happens at render
            found[f.id] = { id: f.id, value: f.object_value, cat: (f.object_value || '').split('--')[0], lat: g[1], lng: g[0], first: f.first_seen_at, last: f.last_seen_at, distFt: best };
          });
          done++; $('sg-hint').textContent = 'Mapillary: ' + done + '/' + cells.length + ' cells · ' + Object.keys(found).length + ' classified sign(s)…';
          fetchCell(i + 1);
        })
        .catch(function (e) {
          if (String(e.message) === '401') { $('sg-mly-fetch').disabled = false; alert('Mapillary token rejected (401). Re-enter it with 🔑 Set token.'); $('sg-hint').textContent = ''; return; }
          done++; fetchCell(i + 1);
        });
    })(0);
  }
  function mlyFinish(found) {
    S.mly = Object.keys(found).map(function (k) { return found[k]; });
    S.mlyById = {}; S.mly.forEach(function (f) { S.mlyById[f.id] = f; });
    renderMlyLayer();
    if (!S.mly.length) { $('sg-hint').textContent = 'Mapillary: no classified traffic signs found near these routes. Coverage may be sparse here.'; return; }
    var minFt = Math.min.apply(null, S.mly.map(function (f) { return f.distFt; }));
    mlyReport('fetched ' + S.mly.length + ' classified sign(s); nearest is ' + Math.round(minFt) + ' ft (' + Math.round(minFt * 0.3048) + ' m) from a route. Adjust Buffer to include more/fewer.');
  }
  // Count + describe what the current buffer shows (called live from the buffer input too).
  function mlyReport(extra) {
    var bufFt = (S.mlyBuf || 25) / 0.3048;
    var within = S.mly.filter(function (f) { return f.distFt <= bufFt; });
    var miss = within.filter(mlyIsMissed).length;
    $('sg-hint').textContent = 'Mapillary @ ' + (S.mlyBuf || 25) + ' m: ' + within.length + ' lead(s) · ' + miss + ' not on a post (red ring)' + (extra ? ' · ' + extra : '') + '. Click a dot → image + “Create post here”.';
  }
  function mlyIsMissed(f) {
    var thr = 20 / 0.3048, lat0 = f.lat, P = projFt(f.lat, f.lng, lat0);
    for (var i = 0; i < S.posts.length; i++) { var p = S.posts[i]; if (!isFinite(p.lat)) continue; var q = projFt(p.lat, p.lng, lat0); if (Math.hypot(P[0] - q[0], P[1] - q[1]) <= thr) return false; }
    return true;
  }
  function renderMlyLayer() {
    if (!S.map) return;
    if (!S.mlyLayer) S.mlyLayer = L.layerGroup().addTo(S.map);
    S.mlyLayer.clearLayers();
    if (!S.mlyShow) return;
    var bufFt = (S.mlyBuf || 25) / 0.3048;
    S.mly.forEach(function (f) {
      if (f.distFt > bufFt) return;                 // buffer filter at render time (live via slider)
      var missed = mlyIsMissed(f);
      if (S.mlyMissed && !missed) return;
      var mk = L.circleMarker([f.lat, f.lng], { radius: 6, weight: missed ? 3 : 1, color: missed ? '#E8130B' : '#fff', fillColor: MLY_CATS[f.cat] || '#8E44AD', fillOpacity: 0.9 });
      mk.on('click', function () { mlyOpenPopup(f, mk); });
      mk.addTo(S.mlyLayer);
    });
  }
  function mlyIsMissed(f) {
    var thr = 20 / 0.3048, lat0 = f.lat, P = projFt(f.lat, f.lng, lat0);
    for (var i = 0; i < S.posts.length; i++) { var p = S.posts[i]; if (!isFinite(p.lat)) continue; var q = projFt(p.lat, p.lng, lat0); if (Math.hypot(P[0] - q[0], P[1] - q[1]) <= thr) return false; }
    return true;
  }
  function renderMlyLayer() {
    if (!S.map) return;
    if (!S.mlyLayer) S.mlyLayer = L.layerGroup().addTo(S.map);
    S.mlyLayer.clearLayers();
    if (!S.mlyShow) return;
    S.mly.forEach(function (f) {
      var missed = mlyIsMissed(f);
      if (S.mlyMissed && !missed) return;
      var mk = L.circleMarker([f.lat, f.lng], { radius: 6, weight: missed ? 3 : 1, color: missed ? '#E8130B' : '#fff', fillColor: MLY_CATS[f.cat] || '#8E44AD', fillOpacity: 0.9 });
      mk.on('click', function () { mlyOpenPopup(f, mk); });
      mk.addTo(S.mlyLayer);
    });
  }
  function mlyOpenPopup(f, mk) {
    var tok = mlyToken(), mutcd = mlyMutcd(f.value), missed = mlyIsMissed(f);
    var div = document.createElement('div'); div.className = 'sg-nearpop'; div.style.width = '300px';
    div.innerHTML = '<div class="np-head"><b>' + esc(mlyClassLabel(f.value)) + '</b>' + (mutcd ? ' <span style="color:#16315E">(' + esc(mutcd) + ')</span>' : '') +
      '<br><span style="font-size:10.5px;color:#5b6673">' + esc(f.value) + '</span><br>' +
      (missed ? '<span style="color:#E8130B;font-weight:600">● not on a post (possible miss)</span>' : '<span style="color:#1a7f37">● has a nearby post</span>') +
      '<br><span style="font-size:10.5px;color:#5b6673">seen ' + esc((f.last || '').slice(0, 10)) + ' · ' + Math.round(f.distFt) + ' ft from route</span></div>' +
      '<div class="mly-thumb" style="margin:6px 0;min-height:60px;color:#5b6673;font-size:11px">loading image…</div>' +
      '<div class="np-bar"><a class="mly-link" target="_blank" rel="noopener" style="font-size:11px;color:#16315E">Mapillary ↗</a>' +
      '<button class="mly-mk">➕ Create post here (guidance)</button></div>' +
      '<div style="font-size:9.5px;color:#9BA0A8;margin-top:4px">Image © Mapillary contributors (CC BY-SA). Guidance only — confirm with your own photos.</div>';
    var thumb = div.querySelector('.mly-thumb');
    fetch(MLY_GRAPH + '/' + f.id + '?fields=images', { headers: { Authorization: 'OAuth ' + tok } })
      .then(function (r) { return r.json(); }).then(function (d) {
        var imgId = d.images && d.images.data && d.images.data[0] && d.images.data[0].id;
        div.querySelector('.mly-link').href = imgId ? ('https://www.mapillary.com/app/?pKey=' + imgId) : ('https://www.mapillary.com/app/?lat=' + f.lat + '&lng=' + f.lng + '&z=19');
        if (!imgId) { thumb.textContent = '(no image)'; return; }
        return fetch(MLY_GRAPH + '/' + imgId + '?fields=thumb_1024_url', { headers: { Authorization: 'OAuth ' + tok } }).then(function (r) { return r.json(); }).then(function (im) {
          if (im.thumb_1024_url) {
            f._imgId = imgId;
            var img = new Image();
            img.style.cssText = 'width:100%;border-radius:4px';
            img.onload = function () { f._thumb = im.thumb_1024_url; thumb.innerHTML = ''; thumb.appendChild(img); };
            img.onerror = function () { thumb.innerHTML = '<span style="color:#B33A2F">⚠ image blocked (likely AECOM VPN blocks Mapillary\'s image CDN). Use the Mapillary ↗ link, or view off-VPN.</span>'; };
            img.src = im.thumb_1024_url;
          } else thumb.textContent = '(no image)';
        });
      }).catch(function () { thumb.textContent = '(image unavailable)'; });
    div.querySelector('.mly-mk').onclick = function () { mlyCreatePost(f); if (S.map) S.map.closePopup(); };
    mk.bindPopup(div, { maxWidth: 340, minWidth: 280 }).openPopup();
  }
  function mlyCreatePost(f) {
    var n = S.posts.reduce(function (m, p) { return Math.max(m, p.n); }, 0) + 1;
    var post = { id: 'sp' + Date.now() + Math.random().toString(36).slice(2, 6), n: n, photoIds: [], signs: [], confirmed: false,
      label: mlyClassLabel(f.value) + (mlyMutcd(f.value) ? (' (' + mlyMutcd(f.value) + ')') : ''),
      lat: f.lat, lng: f.lng, route: '', route_name: '', lot: '', sta: null,
      _park: (S.scope !== '*' ? S.scope : ''), source: 'mapillary-guided',
      _mly: { feature_id: f.id, value: f.value, mutcd: mlyMutcd(f.value), first_seen: f.first, last_seen: f.last, image_id: f._imgId || null, thumb_url: f._thumb || null } };
    snapPost(post, false);
    S.posts.push(post); renumber(); persist(); selectPost(post);
    renderMlyLayer();
    $('sg-hint').textContent = 'Post seeded from Mapillary lead (' + mlyClassLabel(f.value) + '). Attach YOUR field photos / SV capture to confirm — Mapillary is guidance only.';
  }
  function mlyPromptToken() {
    var t = prompt('Paste your Mapillary access token (starts with MLY|). Stored only in this browser — never committed.', mlyToken() || '');
    if (t != null) { mlySetToken(t.trim()); if (t.trim()) mlyFetch(); }
  }

  // ---- detection (clustering) ----------------------------------------------
  function recalcPost(post) {
    var ph = post.photoIds.map(photoById).filter(Boolean);
    if (!ph.length) return;
    var c = centroid(ph); post.lat = c[0]; post.lng = c[1];
    post.route = mode(ph.map(function (p) { return p.rip_route; }));
    post.route_name = mode(ph.map(function (p) { return p.rip_route_name; }));
    post.lot = mode(ph.map(function (p) { return p.rip_lot; }));
    post.sta = median(ph.map(function (p) { return p.rip_route_sta; }));
    post._park = parkFromPhotos(ph) || post._park || (S.scope !== '*' ? S.scope : '');
    if (post.sta == null || !post.route) snapPost(post, false);   // fill from centerline if photos lack it
  }
  function makePost(list, n) {
    var post = { id: 'sp' + Date.now() + Math.random().toString(36).slice(2, 6), n: n,
      photoIds: list.map(function (p) { return p.id; }),
      signs: list.map(function (p) { return { photoIds: [p.id] }; }),   // one sign per photo by default
      confirmed: false, label: '' };
    recalcPost(post); return post;
  }
  // A post owns SIGNS; each sign has 1+ photos (wide/mid/close of the same physical sign).
  function ensureSigns(post) { if (!post.signs) post.signs = (post.photoIds || []).map(function (id) { return { photoIds: [id] }; }); }
  function syncPhotoIds(post) { post.photoIds = []; post.signs.forEach(function (s) { s.photoIds.forEach(function (id) { post.photoIds.push(id); }); }); }
  function removePhotoFromPost(post, id) {
    post.signs.forEach(function (s) { s.photoIds = s.photoIds.filter(function (x) { return x !== id; }); });
    post.signs = post.signs.filter(function (s) { return s.photoIds.length; });
    syncPhotoIds(post);
  }
  function detect() {
    // keep confirmed posts (any park) + everything outside the current scope; re-detect unconfirmed in-scope
    S.posts = S.posts.filter(function (p) { return p.confirmed || (S.scope !== '*' && postPark(p) !== S.scope); });
    var assigned = {}; S.posts.forEach(function (p) { p.photoIds.forEach(function (id) { assigned[id] = 1; }); });
    var pool = S.photos.filter(function (p) { return isFinite(p.lat) && isFinite(p.lng) && !assigned[p.id]; });
    pool.forEach(function (p) { p._t = parseTs(p.ts); });
    pool.sort(function (a, b) { return (a._t - b._t) || String(a.id).localeCompare(String(b.id)); });
    var clusters = [], cur = null;
    pool.forEach(function (p) {
      if (cur) {
        var d = distM([p.lat, p.lng], centroid(cur));
        var gapOk = (p._t && cur._lastT) ? (p._t - cur._lastT) / 1000 <= S.gap : true;
        if (d <= S.radius && gapOk) { cur.push(p); if (p._t) cur._lastT = p._t; return; }
      }
      cur = [p]; cur._lastT = p._t || 0; clusters.push(cur);
    });
    var n = S.posts.reduce(function (m, p) { return Math.max(m, p.n); }, 0);
    clusters.forEach(function (cl) { S.posts.push(makePost(cl, ++n)); });
    renumber(); persist(); renderAll();
    $('sg-hint').textContent = clusters.length + ' new post(s) proposed from ' + pool.length + ' unassigned photo(s).';
  }
  function renumber() {   // order by route then station; keep confirmed numbers stable-ish by re-sequencing all
    S.posts.sort(function (a, b) { return String(a.route).localeCompare(String(b.route)) || ((a.sta || 0) - (b.sta || 0)); });
    S.posts.forEach(function (p, i) { p.n = i + 1; });
  }

  // ---- photo lookup ----------------------------------------------------------
  var _byId = {};
  function photoById(id) { return _byId[id]; }

  // ---- list + detail --------------------------------------------------------
  function storeSummary() {
    var byType = {}; S.pool.forEach(function (p) { var t = p.group_type || 'untagged'; byType[t] = (byType[t] || 0) + 1; });
    var tparts = Object.keys(byType).sort(function (a, b) { return byType[b] - byType[a]; }).map(function (t) { return typeLabel(t === 'untagged' ? '' : t) + ' ' + byType[t]; });
    return S.pool.length + ' loaded GPS photo(s) · tags: ' + (tparts.join(', ') || 'none') + '. Only the Photo-type above is clustered.';
  }
  function renderList() {
    var el = $('sg-list');
    var vp = visiblePosts(), conf = vp.filter(function (p) { return p.confirmed; }).length;
    var scopeLabel = S.scope === '*' ? 'all parks' : S.scope;
    $('sg-count').textContent = vp.length + ' POST(S) · ' + conf + ' CONFIRMED · ' + S.photos.length + ' PHOTOS · ' + scopeLabel;
    if (!vp.length) {
      el.innerHTML = '<div class="sg-empty">' + (S.photos.length
        ? S.photos.length + ' loaded photo(s) in <b>' + esc(scopeLabel) + '</b> — <b>Review photos → signs</b> to confirm signs, then click a sign dot on the map to build a post.'
        : 'No loaded GPS photos in <b>' + esc(scopeLabel) + '</b>.') +
        '<br><span style="opacity:.65;font-size:11px">' + esc(storeSummary()) + '</span></div>';
      return;
    }
    el.innerHTML = vp.map(function (p) {
      var sel = S.sel === p, multi = !!S.multi[p.id];
      var loc = (p.route || (p.lot ? 'lot ' + p.lot : '—')) + (isFinite(p.sta) ? '  STA ' + fmtSta(p.sta) : '');
      var seq = p.postId ? String(parseInt(p.postId.slice(-4), 10)) : p.n;
      return '<div class="sg-row' + (sel ? ' sel' : '') + (multi ? ' multi' : '') + '" data-id="' + p.id + '">' +
        '<span class="sg-badge' + (p.confirmed ? '' : ' unconf') + '">' + seq + '</span>' +
        '<span class="sg-meta"><span class="t">' + esc(p.postId || ('Post ' + p.n)) + '</span><span class="s">' + esc(loc + (p.label ? '  ·  ' + p.label : '')) + '</span></span>' +
        '<span class="sg-ph">' + p.photoIds.length + '📷</span></div>';
    }).join('');
    Array.prototype.forEach.call(el.querySelectorAll('.sg-row'), function (r) {
      r.addEventListener('click', function (ev) {
        var p = S.posts.find(function (x) { return x.id === r.getAttribute('data-id'); });
        if (ev.ctrlKey || ev.metaKey) { S.multi[p.id] = !S.multi[p.id]; renderList(); }
        else { S.multi = {}; selectPost(p); }
      });
    });
  }
  function selectPost(post) {
    S.sel = post || null; S.selPhotos = {};
    if (S.sel && S.map && isFinite(S.sel.lat)) S.map.panTo([S.sel.lat, S.sel.lng]);
    renderAll(); renderDetail();
  }
  function renderDetail() {
    var strip = $('sg-strip'), lbl = $('sg-label');
    $('sg-confirm').disabled = $('sg-delete').disabled = lbl.disabled = $('sg-group').disabled = $('sg-ungroup').disabled = $('sg-edit').disabled = !S.sel;
    if (!S.sel) { strip.innerHTML = '<div class="sg-dempty">No post selected. Select a post, then click photo dots on the map to add/remove them.</div>'; $('sg-dnote').textContent = 'Select a post to see its sign photos.'; lbl.value = ''; return; }
    lbl.value = S.sel.label || '';
    $('sg-confirm').textContent = S.sel.confirmed ? '✓ Confirmed' : '✓ Confirm';
    $('sg-dnote').textContent = (S.sel.postId || '') + '  ·  ' + (S.sel.route || S.sel.lot || '') + (isFinite(S.sel.sta) ? '  STA ' + fmtSta(S.sel.sta) : '') + '  ·  click map dots to assign';
    assignIds();
    var svCard = S.sel._sv_photo ? '<div class="sg-sign sg-svcard" title="Street View snapshot at the captured post location"><div class="sg-thumb" style="cursor:default;border-color:#2E86DE"><img src="' + S.sel._sv_photo.dataUrl + '" alt=""><span class="cap">📍 Street View</span></div></div>' : '';
    var mlyCard = (S.sel._mly && S.sel._mly.thumb_url) ? '<div class="sg-sign" title="Mapillary lead image (guidance only — CC BY-SA). Confirm with your own photos."><div class="sg-thumb" style="cursor:default;border-color:#8E44AD"><img src="' + S.sel._mly.thumb_url + '" alt=""><span class="cap">🛰 Mapillary (guidance)</span></div></div>' : '';
    var lead = svCard + mlyCard;
    if (!S.sel.signs || !S.sel.signs.length) { strip.innerHTML = lead || '<div class="sg-dempty">No photos on this post. Click sign dots on the map to attach field photos.</div>'; return; }
    strip.innerHTML = lead + S.sel.signs.map(function (sg) {
      var thumbs = sg.photoIds.map(function (id, j) {
        var p = photoById(id) || {}, src = p.dataUrl || '', selc = S.selPhotos[id] ? ' selp' : '';
        return '<div class="sg-thumb' + (j === 0 ? ' cover' : '') + selc + '" data-id="' + id + '">' +
          (src ? '<img src="' + src + '" alt="">' : '<div class="sg-dempty" style="width:110px;height:110px">no image</div>') +
          '<button class="x" title="Remove from post">×</button>' +
          '<span class="cap">' + esc(j === 0 ? (sg.sid || '') : (p._name || '')) + '</span></div>';
      }).join('');
      return '<div class="sg-sign' + (sg.photoIds.length > 1 ? ' multi' : '') + '" title="' + esc(sg.sid || '') + '">' + thumbs + '</div>';
    }).join('');
    Array.prototype.forEach.call(strip.querySelectorAll('.sg-thumb'), function (t) {
      t.addEventListener('click', function (e) { if (e.target.classList.contains('x')) return;
        var id = t.getAttribute('data-id'); if (S.selPhotos[id]) delete S.selPhotos[id]; else S.selPhotos[id] = true; renderDetail(); });
    });
    Array.prototype.forEach.call(strip.querySelectorAll('.sg-thumb .x'), function (x) {
      x.addEventListener('click', function (e) { e.stopPropagation(); var id = x.parentNode.getAttribute('data-id');
        delete S.selPhotos[id]; removePhotoFromPost(S.sel, id); recalcPost(S.sel); persist(); renderAll(); renderDetail(); });
    });
  }
  function renderAll() { assignIds(); renderList(); renderMap(); renderMlyLayer(); }

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  // ---- park loading ---------------------------------------------------------
  // Park key for a photo: explicit rip_park, else the route's alpha prefix (CARL-0400AZ -> CARL),
  // else the active bundle's park, else a catch-all so untagged field photos still cluster.
  function parkOf(p) {
    if (p.rip_park) return p.rip_park;
    if (p.rip_route && /^[A-Za-z]{3,4}-/.test(String(p.rip_route))) return String(p.rip_route).split('-')[0].toUpperCase();
    if (S.bundle && S.bundle.park) return S.bundle.park;
    return '(untagged)';
  }
  // Photo-type selector — only the chosen group_type is clustered (default Signs).
  function refreshTypeSel() {
    var sel = $('sg-phototype'); if (!sel) return;
    var counts = {}; S.pool.forEach(function (p) { var t = p.group_type || 'untagged'; counts[t] = (counts[t] || 0) + 1; });
    var imp = S.pool.filter(function (p) { return p._signImport; }).length;
    if (!sel._init) { S.photoType = counts.sign ? 'sign' : '*'; sel._init = 1; }
    var order = ['sign', 'mile_marker', 'gate', 'culvert', 'guardrail', 'wall', 'edge_drop', 'curb', 'curb_gutter', 'sidewalk', 'swale', 'parking', 'pavement', 'bridge', 'other', 'untagged'];
    var opts = [];
    if (imp) opts.push('<option value="signlist">Imported signs (' + imp + ')</option>');
    opts.push('<option value="*">All types (' + S.pool.length + ')</option>');
    order.filter(function (t) { return counts[t]; }).forEach(function (t) {
      opts.push('<option value="' + t + '">' + esc(typeLabel(t === 'untagged' ? '' : t)) + ' (' + counts[t] + ')</option>');
    });
    sel.innerHTML = opts.join('');
    sel.value = S.photoType;
    sel.onchange = function () { S.photoType = sel.value; refreshParkSel(S.scope); selectScope(S.scope); };
  }
  function refreshParkSel(def) {
    var sel = $('sg-park-sel'); if (!sel) return;
    var tp = typedPool();
    var parks = {}; tp.forEach(function (p) { var k = parkOf(p); parks[k] = (parks[k] || 0) + 1; });
    Object.keys(S._knownParks).forEach(function (k) { if (!(k in parks)) parks[k] = 0; });   // parks with saved posts
    parksWithLinework().forEach(function (k) { if (!(k in parks)) parks[k] = 0; });           // parks with linework
    var names = Object.keys(parks).sort();
    var cur = def || '*';
    var opts = ['<option value="*">All parks (' + tp.length + ')</option>'];
    names.forEach(function (k) { opts.push('<option value="' + k + '">' + esc(k) + ' (' + parks[k] + ')</option>'); });
    sel.innerHTML = opts.join('');
    sel.value = cur;
    sel.onchange = function () { selectScope(sel.value); };
    // always-visible park filter (robust against native-dropdown render quirks with many parks)
    var chips = $('sg-parkchips');
    if (chips) {
      var ch = ['<button data-k="*"' + (cur === '*' ? ' class="on"' : '') + '>All (' + tp.length + ')</button>'];
      names.forEach(function (k) { ch.push('<button data-k="' + esc(k) + '"' + (cur === k ? ' class="on"' : '') + '>' + esc(k) + ' (' + parks[k] + ')</button>'); });
      chips.innerHTML = ch.join('');
      Array.prototype.forEach.call(chips.querySelectorAll('button'), function (b) { b.addEventListener('click', function () { selectScope(b.getAttribute('data-k')); }); });
    }
  }
  function syncScopeUI() {
    var sel = $('sg-park-sel'); if (sel) sel.value = S.scope;
    var chips = $('sg-parkchips'); if (chips) Array.prototype.forEach.call(chips.querySelectorAll('button'), function (b) { b.classList.toggle('on', b.getAttribute('data-k') === S.scope); });
  }
  function selectScope(scope) {
    S.scope = scope; S.sel = null; S._fitted = false;
    var tp = typedPool();
    S.photos = (scope === '*') ? tp : tp.filter(function (p) { return parkOf(p) === scope; });
    syncScopeUI();
    renderAll(); renderDetail();
  }
  function scopeName() { return S.scope === '*' ? 'All Parks' : S.scope; }
  function scopeFile() { return S.scope === '*' ? 'all_parks' : (S.scope || 'signs'); }

  // ---- report ---------------------------------------------------------------
  function report() {
    var posts = visiblePosts();
    if (!posts.length) { alert('No posts in ' + scopeName() + ' — create posts first (Review signs, then click a sign dot).'); return; }
    var rows = posts.slice().sort(function (a, b) { return a.n - b.n; }).map(function (p) {
      var ph = p.photoIds.map(photoById).filter(Boolean);
      var imgs = ph.map(function (q) { return q.dataUrl ? '<img src="' + q.dataUrl + '">' : ''; }).join('');
      var loc = (p.route ? ('Route ' + esc(p.route) + (p.route_name ? ' — ' + esc(p.route_name) : '')) : (p.lot ? 'Lot ' + esc(p.lot) : '—')) +
        (isFinite(p.sta) ? '  ·  STA ' + fmtSta(p.sta) : '') + '  ·  ' + p.lat.toFixed(6) + ', ' + p.lng.toFixed(6);
      return '<div class="post"><div class="h"><span class="n">' + p.n + '</span><div><div class="lb">' + esc(p.label || ('Post ' + p.n)) +
        '</div><div class="lo">' + loc + '  ·  ' + ph.length + ' photo(s)' + (p.confirmed ? '' : '  (UNCONFIRMED)') + '</div></div></div><div class="imgs">' + imgs + '</div></div>';
    }).join('');
    var html = '<!doctype html><meta charset="utf-8"><title>' + esc(scopeName()) + ' — Sign Inventory</title><style>' +
      'body{font:12px "Segoe UI",Arial,sans-serif;color:#1A1D22;margin:24px}h1{font-size:18px;margin:0 0 4px}.sub{color:#666;margin:0 0 16px}' +
      '.post{break-inside:avoid;border:1px solid #ccc;border-radius:8px;padding:10px;margin:0 0 12px}.h{display:flex;gap:10px;align-items:center;margin-bottom:8px}' +
      '.n{width:26px;height:26px;border-radius:50%;background:#B8860B;color:#fff;font-weight:700;display:flex;align-items:center;justify-content:center;flex:0 0 auto}' +
      '.lb{font-weight:700;font-size:13px}.lo{color:#555;font-size:11px}.imgs{display:flex;flex-wrap:wrap;gap:6px}.imgs img{height:150px;border-radius:4px;border:1px solid #ddd}' +
      '@media print{.post{page-break-inside:avoid}}</style>' +
      '<h1>' + esc(scopeName()) + ' — Sign Post Inventory</h1><p class="sub">' + posts.length + ' posts · ' +
      posts.filter(function (p) { return p.confirmed; }).length + ' confirmed · generated ' + new Date().toLocaleString() + '</p>' + rows +
      '<script>onload=function(){setTimeout(print,400)}<\/script>';
    var w = window.open('', '_blank'); if (w) { w.document.write(html); w.document.close(); }
  }
  // Advanced report — one page per post (Pin) in the RoadWalk-1 "Sign Inventory Report" style.
  function condColor(v) { v = String(v || '').toLowerCase(); return v === 'good' || v === 'new' ? '#1a7f37' : v === 'fair' ? '#B8860B' : v === 'poor' ? '#C0392B' : '#555'; }
  function reportAdvanced() {
    assignIds();
    var posts = visiblePosts().slice().sort(function (a, b) { return String(a.postId).localeCompare(String(b.postId)); });
    if (!posts.length) { alert('No posts in ' + scopeName() + ' — create posts first (Review signs, then click a sign dot).'); return; }
    var fmss = (S.bundle && S.bundle.name) ? '' : '';
    function kv(label, val) { return '<div class="kv"><span class="k">' + esc(label) + '</span><span class="v">' + (val === '' || val == null ? '&mdash;' : esc(val)) + '</span></div>'; }
    function cond(label, val) { return '<div class="kv"><span class="k">' + esc(label) + '</span><span class="v" style="color:' + condColor(val) + ';font-weight:700">' + (val ? esc(val) : '&mdash;') + '</span></div>'; }
    var pages = posts.map(function (p, pi) {
      var desc = (p.signs || []).map(function (s) { return s.description || s.signCode; }).filter(Boolean).join(' / ') || p.label || '';
      var aw = 260, ah = 180, lat0 = p.lat, lng0 = p.lng, dLat = 0.0016, dLng = dLat / (Math.cos(lat0 * Math.PI / 180) || 1);
      var abox = [(lng0 - dLng).toFixed(6), (lat0 - dLat).toFixed(6), (lng0 + dLng).toFixed(6), (lat0 + dLat).toFixed(6)].join(',');
      var mapURL = 'https://services.nconemap.gov/secure/rest/services/Imagery/Orthoimagery_Latest/ImageServer/exportImage?bbox=' + abox + '&bboxSR=4326&imageSR=4326&size=' + aw + ',' + ah + '&format=png&f=image';
      var postBox = '<div class="box"><div class="bh">POST 1</div><div class="grid">' +
        kv('TYPE', p.postType) + kv('COUNT', p.count) + kv('HEIGHT (FT)', p.heightFt) + kv('FOUNDATION', p.foundation) +
        kv('FINISH', p.finish) + kv('BREAKAWAY', p.breakaway) + cond('CONDITION', p.postCondition) + kv('DAMAGE', p.postDamage) +
        kv('NOTES', p.postNotes) + '</div></div>';
      var panels = (p.signs || []).map(function (sg, i) {
        return '<div class="box"><div class="bh">PANEL ' + (i + 1) + ' &middot; ' + esc(sg.azimuth || '0° FRONT') + ' &middot; ' + esc(sg.signCode || '') + (sg.description ? ' (' + esc(sg.description) + ')' : '') + '</div><div class="grid">' +
          kv('SIGN CODE', sg.signCode) + kv('SHEETING TYPE', sg.sheetingType) + cond('PANEL CONDITION', sg.panelCondition) + cond('SHEET CONDITION', sg.sheetCondition) +
          cond('RETRO DAY', sg.retroDay) + cond('RETRO NIGHT', sg.retroNight) + kv('DAMAGE', sg.damage) + kv('PANEL SIZE', sg.panelSize) +
          kv('MOUNTING', sg.mounting) + kv('PANEL TYPE', sg.panelType) + kv('BACK PANEL', sg.backPanel) + kv('INSTALL DATE', sg.installDate) +
          kv('DESCRIPTION', sg.description) + (sg.notes ? kv('NOTES', sg.notes) : '') + '</div></div>';
      }).join('');
      var photos = p.photoIds.map(photoById).filter(function (q) { return q && q.dataUrl; }).map(function (q) {
        var cap = (q.lat != null ? q.lat.toFixed(6) + ', ' + q.lng.toFixed(6) : '') + (q.bearing != null ? '  brg ' + q.bearing + '&deg;' : '') + (q.ts ? '<br>' + esc(new Date(q.ts).toLocaleString()) : '');
        return '<div class="ph"><img src="' + q.dataUrl + '"><span class="cap">' + cap + '</span></div>';
      }).join('');
      return '<section class="page"><div class="hd"><div><div class="t">Sign Inventory Report</div><div class="s">' +
        esc(p.route || p.lot || postPark(p)) + (p.route_name ? ' &middot; ' + esc(p.route_name) : '') + '</div><div class="s2">' + esc(postPark(p)) + (isFinite(p.sta) ? ' &middot; STA ' + fmtSta(p.sta) : '') + '</div></div></div>' +
        '<div class="pinrow"><div class="pin"><b>Pin ID:</b> ' + esc(p.postId) + '　<b>Description:</b> ' + esc(desc) + '</div>' +
        '<img class="imap" src="' + mapURL + '"></div>' +
        '<div class="condrow">' + cond('Overall Condition', p.overallCondition) + cond('Retro Condition', p.retroCondition) + '</div>' +
        '<div class="loc grid5">' + kv('MP', p.mp) + kv('STA', isFinite(p.sta) ? fmtSta(p.sta) : '') + kv('SIDE', p.side) + kv('OFFSET', p.offset ? p.offset + ' ft' : '') + kv('LAT/LNG', p.lat.toFixed(6) + ', ' + p.lng.toFixed(6)) + '</div>' +
        postBox + panels + '<div class="phsec"><div class="bh">PHOTOS (' + p.photoIds.length + ')</div><div class="phs">' + photos + '</div></div>' +
        '<div class="ft"><b>AECOM</b><span>' + esc(p.postId) + ' &mdash; PAGE ' + (pi + 1) + ' OF ' + posts.length + '</span></div></section>';
    }).join('');
    var css = 'body{font:12px "Segoe UI",Arial,sans-serif;color:#1A1D22;margin:0}' +
      '.page{padding:26px 30px;page-break-after:always;position:relative;min-height:980px}' +
      '.hd{border-bottom:3px solid #1A1D22;padding-bottom:6px;margin-bottom:12px}.hd .t{font:800 22px "Segoe UI";letter-spacing:.3px}.hd .s{font:600 14px "Consolas",monospace;color:#333}.hd .s2{font:12px "Consolas",monospace;color:#666}' +
      '.pinrow{display:flex;gap:14px;align-items:flex-start;margin-bottom:6px}.pin{flex:1 1 auto;font-size:14px}.imap{width:260px;height:180px;object-fit:cover;border:1px solid #ccc;border-radius:4px}' +
      '.condrow{display:flex;gap:34px;font:600 14px "Consolas",monospace;margin:4px 0 10px}.condrow .kv{display:flex;gap:8px}.condrow .k{color:#1A1D22}' +
      '.loc{margin-bottom:12px}.grid5{display:grid;grid-template-columns:repeat(5,1fr);gap:6px}.grid5 .k{display:block;font:700 9px "Consolas",monospace;color:#888;letter-spacing:.05em}.grid5 .v{display:block;font-size:12px}' +
      '.box{border:1px solid #bbb;border-radius:5px;padding:8px 10px;margin-bottom:10px}.bh{font:700 11px "Consolas",monospace;letter-spacing:.06em;border-bottom:1px solid #ddd;padding-bottom:4px;margin-bottom:6px}' +
      '.grid{display:grid;grid-template-columns:1fr 1fr;gap:3px 22px}.grid .kv{display:flex;gap:10px}.grid .k{flex:0 0 120px;font:700 9.5px "Consolas",monospace;color:#888;letter-spacing:.04em;align-self:center}.grid .v{font-size:12px}' +
      '.phsec{margin-top:4px}.phs{display:flex;flex-wrap:wrap;gap:8px}.ph{position:relative}.ph img{height:200px;border:1px solid #ccc;border-radius:3px;display:block}.ph .cap{position:absolute;left:0;bottom:0;background:rgba(0,0,0,.55);color:#fff;font:500 8px "Consolas",monospace;padding:2px 4px}' +
      '.ft{position:absolute;left:30px;right:30px;bottom:14px;border-top:1px solid #1A1D22;padding-top:6px;display:flex;justify-content:space-between;font:600 11px "Consolas",monospace;color:#333}' +
      '@media print{.page{min-height:0}}';
    var html = '<!doctype html><meta charset="utf-8"><title>' + esc(scopeName()) + ' — Sign Inventory Report</title><style>' + css + '</style>' + pages +
      '<script>onload=function(){setTimeout(print,900)}<\/script>';
    var w = window.open('', '_blank'); if (w) { w.document.write(html); w.document.close(); }
  }

  // ---- downloads: CSV + KMZ -------------------------------------------------
  function download(name, blob) {
    var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(function () { URL.revokeObjectURL(a.href); }, 8000);
  }
  function csvCell(v) { v = (v == null ? '' : String(v)); return /[",\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }
  function buildCSV() {                       // one row per SIGN (a sign may have several photos)
    assignIds();
    var cols = ['Sign ID', 'Post ID', 'Park', 'Route', 'Route Name', 'Lot', 'Station', 'Latitude', 'Longitude', 'Bearing', 'Description', 'Photo Count', 'Photos', 'Timestamp', 'Confirmed'];
    var rows = [cols.join(',')];
    visiblePosts().slice().sort(function (a, b) { return String(a.postId).localeCompare(String(b.postId)); }).forEach(function (p) {
      (p.signs || []).forEach(function (sg) {
        var cover = photoById(sg.photoIds[0]) || {};
        var names = sg.photoIds.map(function (id) { return (photoById(id) || {})._name || id; }).join('; ');
        rows.push([sg.sid, p.postId, postPark(p), p.route || '', p.route_name || '', p.lot || '',
          isFinite(p.sta) ? fmtSta(p.sta) : '', (p.lat != null ? p.lat.toFixed(7) : ''), (p.lng != null ? p.lng.toFixed(7) : ''),
          (cover.bearing != null ? cover.bearing : ''), cover.description || '', sg.photoIds.length, names, cover.ts || '', p.confirmed ? 'Y' : 'N'
        ].map(csvCell).join(','));
      });
    });
    return rows.join('\r\n');
  }
  function exportCSV() { if (!visiblePosts().length) { alert('No posts in ' + scopeName() + ' — create posts first (Review signs, then click a sign dot).'); return; } download(scopeFile() + '_sign_inventory.csv', new Blob([buildCSV()], { type: 'text/csv' })); }
  function buildKMZ() {
    assignIds();
    if (typeof JSZip === 'undefined') { alert('JSZip not loaded.'); return Promise.resolve(null); }
    var zip = new JSZip(), files = zip.folder('files'), pm = [];
    visiblePosts().forEach(function (p) {
      if (!isFinite(p.lat) || !isFinite(p.lng)) return;
      var imgs = '';
      (p.signs || []).forEach(function (sg) {
        var simgs = '';
        sg.photoIds.forEach(function (pid, k) {
          var ph = photoById(pid); if (!ph || !ph.dataUrl) return;
          var m = /^data:([^;]+);base64,(.*)$/.exec(ph.dataUrl); if (!m) return;
          var ext = (m[1].split('/')[1] || 'jpg').replace('svg+xml', 'svg').replace('jpeg', 'jpg');
          var fn = sg.sid + (k ? '_' + (k + 1) : '') + '.' + ext;
          files.file(fn, m[2], { base64: true });
          simgs += '<img src="files/' + fn + '" width="300"/> ';
        });
        var cover = photoById(sg.photoIds[0]) || {};
        imgs += '<p><b>' + sg.sid + '</b> &mdash; ' + (cover.description || '') + ' (' + sg.photoIds.length + ' photo' + (sg.photoIds.length > 1 ? 's' : '') + ')<br/>' + simgs + '</p>';
      });
      var head = (p.route ? 'Route ' + p.route : (p.lot ? 'Lot ' + p.lot : '')) + (isFinite(p.sta) ? '  STA ' + fmtSta(p.sta) : '');
      var desc = '<![CDATA[<b>' + head + '</b><br/>' + p.photoIds.length + ' sign image(s)' + (p.confirmed ? '' : ' (unconfirmed)') + (p.label ? '<br/>' + p.label : '') + '<br/>' + imgs + ']]>';
      pm.push('<Placemark><name>' + esc(p.postId) + '</name><description>' + desc + '</description>' +
        '<Point><coordinates>' + p.lng.toFixed(7) + ',' + p.lat.toFixed(7) + ',0</coordinates></Point></Placemark>');
    });
    var kml = '<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>' +
      esc(scopeName()) + ' Sign Inventory</name>' + pm.join('') + '</Document></kml>';
    zip.file('doc.kml', kml);
    return zip.generateAsync({ type: 'blob', mimeType: 'application/vnd.google-earth.kmz' });
  }
  function exportKMZ() { if (!visiblePosts().length) { alert('No posts in ' + scopeName() + ' — create posts first (Review signs, then click a sign dot).'); return; } buildKMZ().then(function (b) { if (b) download(scopeFile() + '_signs.kmz', b); }); }

  // ---- import a reviewed sign list (CSV: filename + class/is_sign [+ sign_group]) --------
  function parseCSV(text) {
    var rows = [], row = [], cur = '', q = false, i, c;
    text = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    for (i = 0; i < text.length; i++) {
      c = text[i];
      if (q) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
      else if (c === '"') q = true;
      else if (c === ',') { row.push(cur); cur = ''; }
      else if (c === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
      else cur += c;
    }
    if (cur.length || row.length) { row.push(cur); rows.push(row); }
    return rows;
  }
  function baseName(s) { return String(s == null ? '' : s).split(/[\\/]/).pop().toLowerCase().trim(); }
  function importSignList(file) {
    var rd = new FileReader();
    rd.onload = function () {
      var rows = parseCSV(rd.result).filter(function (r) { return r.length && r.join('').trim(); });
      if (rows.length < 2) { alert('Empty CSV.'); return; }
      var hdr = rows[0].map(function (h) { return String(h).trim().toLowerCase(); });
      var fi = hdr.indexOf('filename'); if (fi < 0) fi = hdr.indexOf('name'); if (fi < 0) fi = hdr.indexOf('photo');
      var ci = hdr.indexOf('class'), si = hdr.indexOf('is_sign'); if (si < 0) si = hdr.indexOf('sign');
      var gi = hdr.indexOf('sign_group'); if (gi < 0) gi = hdr.indexOf('group');
      var li = hdr.indexOf('legend');
      if (fi < 0) { alert('CSV needs a "filename" column.'); return; }
      var want = {}, groups = {}, legends = {};
      rows.slice(1).forEach(function (r) {
        var fn = baseName(r[fi]); if (!fn) return;
        var isSign;
        if (ci >= 0) { var cl = String(r[ci] || '').trim().toLowerCase(); isSign = (cl === 'sign' || cl === 'mile_marker' || cl === 'gate'); }
        else if (si >= 0) { var v = String(r[si] || '').trim().toLowerCase(); isSign = (v === 'y' || v === 'yes' || v === '1' || v === 'true' || v === 'sign'); }
        else isSign = true;
        if (isSign) { want[fn] = 1; if (gi >= 0 && r[gi]) groups[fn] = String(r[gi]).trim(); if (li >= 0 && r[li]) legends[fn] = String(r[li]).trim(); }
      });
      var n = 0;
      S.allPhotos.forEach(function (p) {
        var key = baseName(p._name || p.id);
        if (want[key]) { p._signImport = true; p._signGroup = groups[key] || null; p._signLegend = legends[key] || ''; n++; } else { p._signImport = false; }
      });
      S.photoType = 'signlist';
      refreshTypeSel(); refreshParkSel(S.scope); selectScope(S.scope);
      $('sg-hint').textContent = 'Imported sign list — matched ' + n + ' of ' + (rows.length - 1) + ' row(s) to loaded photos. Showing sign photos only; click a sign dot to build a post.';
    };
    rd.readAsText(file);
  }

  // ---- sign review (fast per-photo confirm, seeded by the AI vision CSV) -----
  // Walk every photo in a park in time order; AI-flagged signs come pre-checked.
  // Click to toggle, shift-click to toggle a run, then download PARK_signs_review_manual.csv.
  function openReview() {
    if (S.scope === '*') { alert('Pick a single park first (use the chips), then Review.'); return; }
    var photos = S.pool.filter(function (p) { return parkOf(p) === S.scope; })
      .slice().sort(function (a, b) { return (parseTs(a.ts) - parseTs(b.ts)) || String(a.id).localeCompare(String(b.id)); });
    if (!photos.length) { alert('No loaded photos for ' + S.scope + '. Load its photos in the main app (Photos Module) first.'); return; }
    var R = { park: S.scope, photos: photos, checked: {}, ai: {}, legend: {}, group: {}, filter: 'all', lastIdx: null };
    photos.forEach(function (p) {                       // seed from a prior Import signs (if any)
      if (p._signImport) { R.checked[p.id] = 1; R.ai[p.id] = 1; if (p._signLegend) R.legend[p.id] = p._signLegend; if (p._signGroup) R.group[p.id] = p._signGroup; }
    });
    S.review = R;
    $('sr-title').textContent = 'Sign review — ' + R.park;
    $('sg-review-modal').style.display = 'flex';
    srSetFilter('all');
  }
  function closeReview() { if (S.review && S.review._io) { S.review._io.disconnect(); } $('sg-review-modal').style.display = 'none'; S.review = null; }
  function srVisible() {                                 // photos passing the current filter
    var R = S.review, f = R.filter;
    return R.photos.filter(function (p) {
      var on = !!R.checked[p.id], ai = !!R.ai[p.id];
      if (f === 'sign') return on;
      if (f === 'non') return !on;
      if (f === 'ai') return ai;
      if (f === 'changed') return on !== ai;             // added (on,!ai) or removed (ai,!on)
      return true;
    });
  }
  function srSetFilter(f) {
    S.review.filter = f;
    Array.prototype.forEach.call($('sr-filters').querySelectorAll('button'), function (b) { b.classList.toggle('on', b.getAttribute('data-f') === f); });
    srRender();
  }
  function srRender() {
    var R = S.review, grid = $('sr-grid');
    if (R._io) { R._io.disconnect(); }
    var total = R.photos.length, signs = 0, ai = 0, added = 0, removed = 0;
    R.photos.forEach(function (p) {
      var on = !!R.checked[p.id], a = !!R.ai[p.id];
      if (on) signs++; if (a) ai++; if (on && !a) added++; if (!on && a) removed++;
    });
    $('sr-count').innerHTML = signs + ' of ' + total + ' marked sign &nbsp;·&nbsp; AI caught ' + ai + ' &nbsp;·&nbsp; you added ' + added + ', removed ' + removed;
    var vis = srVisible();
    if (!vis.length) { grid.innerHTML = '<div class="sr-empty">No photos match this filter.</div>'; return; }
    var html = vis.map(function (p) {
      var on = !!R.checked[p.id], leg = R.legend[p.id] || '';
      var tclock = fmtClock(p.ts);
      var brg = isFinite(p.bearing) ? ' · ' + Math.round(p.bearing) + '°' : '';
      return '<div class="sr-cell ' + (on ? 'on' : 'off') + '" data-id="' + esc(p.id) + '">' +
        '<span class="sr-badge">✓</span>' + (R.ai[p.id] ? '<span class="sr-ai">AI</span>' : '') +
        '<img data-src="' + p.dataUrl + '" alt="">' +
        '<div class="sr-meta"><div class="sr-fn">' + esc(baseName(p._name || p.id)) + '</div>' +
        '<div>' + esc(tclock) + esc(brg) + '</div>' + (leg ? '<div class="sr-leg">' + esc(leg) + '</div>' : '') + '</div></div>';
    }).join('');
    grid.innerHTML = html;
    // lazy-load thumbnails so a 2000+ photo park stays responsive
    var io = new IntersectionObserver(function (ents) {
      ents.forEach(function (e) { if (e.isIntersecting) { var im = e.target.querySelector('img'); if (im && im.dataset.src) { im.src = im.dataset.src; im.removeAttribute('data-src'); } io.unobserve(e.target); } });
    }, { root: grid, rootMargin: '300px' });
    R._io = io;
    Array.prototype.forEach.call(grid.querySelectorAll('.sr-cell'), function (cell) {
      io.observe(cell);
      cell.addEventListener('click', function (ev) { srClick(cell.getAttribute('data-id'), ev.shiftKey); });
    });
  }
  function srClick(id, shift) {
    var R = S.review, idx = R.photos.findIndex(function (p) { return p.id === id; });
    if (idx < 0) return;
    var target = R.checked[id] ? 0 : 1;                  // new state of the clicked cell
    if (shift && R.lastIdx != null) {                    // apply target across the run between last and this
      var a = Math.min(R.lastIdx, idx), b = Math.max(R.lastIdx, idx);
      for (var i = a; i <= b; i++) { var pid = R.photos[i].id; if (target) R.checked[pid] = 1; else delete R.checked[pid]; }
    } else {
      if (target) R.checked[id] = 1; else delete R.checked[id];
    }
    R.lastIdx = idx;
    srRender();
  }
  function srSetVisible(state) {
    var R = S.review;
    srVisible().forEach(function (p) { if (state) R.checked[p.id] = 1; else delete R.checked[p.id]; });
    srRender();
  }
  function srLoadCSV(file) {
    var rd = new FileReader();
    rd.onload = function () {
      var rows = parseCSV(rd.result).filter(function (r) { return r.length && r.join('').trim(); });
      if (rows.length < 2) { alert('Empty CSV.'); return; }
      var hdr = rows[0].map(function (h) { return String(h).trim().toLowerCase(); });
      var fi = hdr.indexOf('filename'); if (fi < 0) fi = hdr.indexOf('name'); if (fi < 0) fi = hdr.indexOf('photo');
      var ci = hdr.indexOf('class'), si = hdr.indexOf('is_sign'); if (si < 0) si = hdr.indexOf('sign');
      var gi = hdr.indexOf('sign_group'); if (gi < 0) gi = hdr.indexOf('group');
      var li = hdr.indexOf('legend');
      if (fi < 0) { alert('CSV needs a "filename" column.'); return; }
      var want = {}, groups = {}, legends = {};
      rows.slice(1).forEach(function (r) {
        var fn = baseName(r[fi]); if (!fn) return;
        var isSign;
        if (ci >= 0) { var cl = String(r[ci] || '').trim().toLowerCase(); isSign = (cl === 'sign' || cl === 'mile_marker' || cl === 'gate'); }
        else if (si >= 0) { var v = String(r[si] || '').trim().toLowerCase(); isSign = (v === 'y' || v === 'yes' || v === '1' || v === 'true' || v === 'sign'); }
        else isSign = true;
        if (isSign) { want[fn] = 1; if (gi >= 0 && r[gi]) groups[fn] = String(r[gi]).trim(); if (li >= 0 && r[li]) legends[fn] = String(r[li]).trim(); }
      });
      var R = S.review, n = 0;
      R.photos.forEach(function (p) {
        var k = baseName(p._name || p.id);
        if (want[k]) { R.checked[p.id] = 1; R.ai[p.id] = 1; if (groups[k]) R.group[p.id] = groups[k]; if (legends[k]) R.legend[p.id] = legends[k]; n++; }
      });
      srRender();
      $('sr-hint').innerHTML = 'Seeded ' + n + ' sign(s) from the review CSV. Click to correct; green = sign. Shift-click toggles a run.';
    };
    rd.readAsText(file);
  }
  function srDownload() {
    var R = S.review;
    var cols = ['filename', 'park', 'ts', 'lat', 'lng', 'bearing', 'is_sign', 'sign_group', 'legend', 'source'];
    var lines = [cols.join(',')];
    R.photos.forEach(function (p) {
      var on = !!R.checked[p.id], ai = !!R.ai[p.id];
      var src = on ? (ai ? 'ai' : 'manual') : (ai ? 'removed' : '');
      lines.push([csvCell(baseName(p._name || p.id)), csvCell(R.park), csvCell(p.ts || ''),
        csvCell(isFinite(p.lat) ? p.lat : ''), csvCell(isFinite(p.lng) ? p.lng : ''),
        csvCell(isFinite(p.bearing) ? Math.round(p.bearing) : ''),
        on ? '1' : '0', csvCell(on ? (R.group[p.id] || '') : ''), csvCell(on ? (R.legend[p.id] || '') : ''), src].join(','));
    });
    download(R.park + '_signs_review_manual.csv', new Blob([lines.join('\r\n')], { type: 'text/csv' }));
    $('sr-hint').textContent = 'Downloaded ' + R.park + '_signs_review_manual.csv (' + R.photos.filter(function (p) { return R.checked[p.id]; }).length + ' signs).';
  }
  function srApply() {
    var R = S.review, n = 0;
    R.photos.forEach(function (p) {
      p._signImport = !!R.checked[p.id];
      p._signGroup = R.checked[p.id] ? (R.group[p.id] || null) : null;
      p._signLegend = R.checked[p.id] ? (R.legend[p.id] || '') : '';
      if (p._signImport) n++;
    });
    S.photoType = 'signlist';
    closeReview();
    refreshTypeSel(); refreshParkSel(R.park); selectScope(R.park);
    $('sg-hint').textContent = 'Applied ' + n + ' confirmed sign(s) in ' + R.park + '. Click a sign dot to build a post.';
  }

  // ---- merge (multi-select via Ctrl/Cmd-click) ------------------------------
  function mergeSelected() {
    var ids = Object.keys(S.multi).filter(function (id) { return S.multi[id]; });
    if (ids.length < 2) { alert('Ctrl/Cmd-click two or more posts in the list, then Merge.'); return; }
    var group = S.posts.filter(function (p) { return ids.indexOf(p.id) >= 0; }).sort(function (a, b) { return (a.sta || 0) - (b.sta || 0); });
    var base = group[0];
    group.slice(1).forEach(function (p) { p.photoIds.forEach(function (x) { if (base.photoIds.indexOf(x) < 0) base.photoIds.push(x); }); });
    S.posts = S.posts.filter(function (p) { return p === base || ids.indexOf(p.id) < 0; });
    recalcPost(base); S.multi = {}; renumber(); persist(); selectPost(base);
  }
  // ---- sign grouping within a post (combine wide/mid/close of one sign) ------
  function groupSigns() {
    if (!S.sel) return;
    var ids = Object.keys(S.selPhotos).filter(function (id) { return S.selPhotos[id] && S.sel.photoIds.indexOf(id) >= 0; });
    if (ids.length < 2) { alert('Click 2+ photos (in this post) to select them, then Group into one sign.'); return; }
    ids.sort(function (a, b) { return parseTs((photoById(a) || {}).ts) - parseTs((photoById(b) || {}).ts); });
    S.sel.signs.forEach(function (s) { s.photoIds = s.photoIds.filter(function (id) { return ids.indexOf(id) < 0; }); });
    S.sel.signs = S.sel.signs.filter(function (s) { return s.photoIds.length; });
    S.sel.signs.push({ photoIds: ids });
    syncPhotoIds(S.sel); S.selPhotos = {}; persist(); renderAll(); renderDetail();
  }
  function ungroupSigns() {
    if (!S.sel) return;
    var touched = S.sel.signs.filter(function (s) { return s.photoIds.length > 1 && s.photoIds.some(function (id) { return S.selPhotos[id]; }); });
    if (!touched.length) { alert('Select a photo inside a grouped sign, then Ungroup to split it.'); return; }
    var keep = S.sel.signs.filter(function (s) { return touched.indexOf(s) < 0; });
    touched.forEach(function (s) { s.photoIds.forEach(function (id) { keep.push({ photoIds: [id] }); }); });
    S.sel.signs = keep; syncPhotoIds(S.sel); S.selPhotos = {}; persist(); renderAll(); renderDetail();
  }
  function snapAction() {
    if (!parksWithLinework().length) { alert('No route geometry loaded. Open a park in RoadWalk2 (main app) so its routes load, then return here.'); return; }
    var n = 0, list = S.sel ? [S.sel] : visiblePosts();
    list.forEach(function (p) { if (snapPost(p, true)) n++; });
    renumber(); persist(); renderAll(); renderDetail();
    $('sg-hint').textContent = 'Snapped ' + n + ' post(s) to the nearest route centerline.';
  }

  // ---- sign/post/panel attribute editor (RoadWalk-1 model) ------------------
  var VOCAB = {
    condition: ['', 'Good', 'Fair', 'Poor', 'New', 'N/A'],
    sheeting: ['', 'Engineer Grade', 'High Intensity', 'Diamond Grade'],
    postType: ['', 'WOOD_4X4', 'WOOD_6X6', 'U-CHANNEL', 'SQUARE_TUBE', 'STEEL_I', 'OTHER'],
    foundation: ['', 'Direct bury', 'Concrete', 'Base plate', 'Other'],
    yesno: ['', 'yes', 'no'], side: ['', 'L', 'R', 'C'],
    mounting: ['', 'carriage_bolts', 'bolts', 'bands', 'rivets', 'other'],
    panelType: ['', 'Aluminum', 'Plywood', 'Composite', 'Other']
  };
  var POST_FIELDS = [
    ['Overall Condition', 'overallCondition', 'sel', 'condition'], ['Retro Condition', 'retroCondition', 'sel', 'condition'],
    ['Side', 'side', 'sel', 'side'], ['Offset (ft)', 'offset', 'text'],
    ['Post Type', 'postType', 'sel', 'postType'], ['Count', 'count', 'num'], ['Height (ft)', 'heightFt', 'num'],
    ['Foundation', 'foundation', 'sel', 'foundation'], ['Finish', 'finish', 'text'], ['Breakaway', 'breakaway', 'sel', 'yesno'],
    ['Post Condition', 'postCondition', 'sel', 'condition'], ['Post Damage', 'postDamage', 'text'], ['Post Notes', 'postNotes', 'text']
  ];
  var PANEL_FIELDS = [
    ['Azimuth', 'azimuth', 'text'], ['Sign Code', 'signCode', 'text'], ['Legend / Description', 'description', 'text'],
    ['Sheeting Type', 'sheetingType', 'sel', 'sheeting'], ['Panel Condition', 'panelCondition', 'sel', 'condition'],
    ['Sheet Condition', 'sheetCondition', 'sel', 'condition'], ['Retro Day', 'retroDay', 'sel', 'condition'], ['Retro Night', 'retroNight', 'sel', 'condition'],
    ['Damage', 'damage', 'text'], ['Panel Size', 'panelSize', 'text'], ['Mounting', 'mounting', 'sel', 'mounting'],
    ['Panel Type', 'panelType', 'sel', 'panelType'], ['Back Panel', 'backPanel', 'text'], ['Install Date', 'installDate', 'text'], ['Notes', 'notes', 'text']
  ];
  function fieldHTML(obj, f, scope, idx) {
    var val = obj[f[1]] == null ? '' : obj[f[1]], key = scope + '|' + idx + '|' + f[1];
    var inp;
    if (f[2] === 'sel') inp = '<select data-k="' + key + '">' + VOCAB[f[3]].map(function (o) { return '<option' + (o === val ? ' selected' : '') + '>' + esc(o) + '</option>'; }).join('') + '</select>';
    else inp = '<input data-k="' + key + '" type="' + (f[2] === 'num' ? 'number' : 'text') + '" value="' + esc(val) + '">';
    return '<label class="sg-f"><span>' + f[0] + '</span>' + inp + '</label>';
  }
  function openEditor(post) {
    if (!post) return;
    assignIds(); S._editPost = post;
    var body = $('sg-ed-body'); $('sg-ed-title').textContent = post.postId + '   ' + (post.route || post.lot || '') + (isFinite(post.sta) ? '  STA ' + fmtSta(post.sta) : '');
    var html = '<div class="sg-ed-sec"><h4>POST / PIN</h4><div class="sg-grid">' + POST_FIELDS.map(function (f) { return fieldHTML(post, f, 'post', 0); }).join('') + '</div></div>';
    (post.signs || []).forEach(function (sg, i) {
      html += '<div class="sg-ed-sec"><h4>PANEL ' + (i + 1) + ' &middot; ' + esc(sg.sid || '') + (sg.signCode ? ' &middot; ' + esc(sg.signCode) : '') + '</h4><div class="sg-grid">' +
        PANEL_FIELDS.map(function (f) { return fieldHTML(sg, f, 'sign', i); }).join('') + '</div></div>';
    });
    body.innerHTML = html;
    Array.prototype.forEach.call(body.querySelectorAll('[data-k]'), function (el) {
      el.addEventListener('change', function () {
        var k = el.getAttribute('data-k').split('|'), scope = k[0], idx = +k[1], key = k[2];
        var obj = scope === 'post' ? post : post.signs[idx]; if (!obj) return;
        obj[key] = (el.type === 'number') ? (el.value === '' ? null : +el.value) : el.value;
      });
    });
    $('sg-editor').style.display = 'flex';
  }
  function closeEditor() { $('sg-editor').style.display = 'none'; persist(); renderAll(); renderDetail(); }

  // ---- init -----------------------------------------------------------------
  function init() {
    initMap();
    $('sg-review').addEventListener('click', openReview);
    $('sg-clear').addEventListener('click', function () { S.posts = S.posts.filter(function (p) { return p.confirmed || (S.scope !== '*' && postPark(p) !== S.scope); }); renumber(); persist(); S.sel = null; renderAll(); renderDetail(); });
    $('sg-clearall').addEventListener('click', function () {
      var inScope = S.posts.filter(function (p) { return S.scope === '*' || postPark(p) === S.scope; });
      if (!inScope.length) { alert('No posts to clear in ' + scopeName() + '.'); return; }
      var conf = inScope.filter(function (p) { return p.confirmed; }).length;
      if (!confirm('Delete ALL ' + inScope.length + ' post(s) in ' + scopeName() + ' (' + conf + ' confirmed)? This cannot be undone.')) return;
      S.posts = S.posts.filter(function (p) { return !(S.scope === '*' || postPark(p) === S.scope); });
      renumber(); persist(); S.sel = null; renderAll(); renderDetail();
      $('sg-hint').textContent = 'Cleared ' + inScope.length + ' post(s) from ' + scopeName() + '.';
    });
    $('sg-confirm').addEventListener('click', function () { if (S.sel) { S.sel.confirmed = !S.sel.confirmed; if (S.sel.confirmed) S.sel = null; persist(); renderAll(); renderDetail(); } });
    $('sg-delete').addEventListener('click', function () { if (S.sel) { S.posts = S.posts.filter(function (p) { return p !== S.sel; }); S.sel = null; renumber(); persist(); renderAll(); renderDetail(); } });
    $('sg-label').addEventListener('input', function () { if (S.sel) { S.sel.label = this.value; } });
    $('sg-label').addEventListener('blur', function () { persist(); renderList(); });
    $('sg-newpost').addEventListener('click', function () { var c = S.map.getCenter(), n = S.posts.reduce(function (m, p) { return Math.max(m, p.n); }, 0) + 1;
      var post = { id: 'sp' + Date.now(), n: n, photoIds: [], confirmed: false, label: '', lat: c.lat, lng: c.lng, route: '', lot: '', sta: null };
      S.posts.push(post); persist(); selectPost(post); });
    // Street View post capture
    var svb = $('sg-svpost'); if (svb) svb.addEventListener('click', function () { if (S.svArming) disarmSvCapture(); else armSvCapture(); });
    var svc = $('sg-sv-cancel'); if (svc) svc.addEventListener('click', closeSvModal);
    // Mapillary guidance
    var mf = $('sg-mly-fetch'); if (mf) mf.addEventListener('click', mlyFetch);
    var mt = $('sg-mly-token'); if (mt) mt.addEventListener('click', mlyPromptToken);
    var ms = $('sg-mly-show'); if (ms) { S.mlyShow = ms.checked; ms.addEventListener('change', function () { S.mlyShow = ms.checked; renderMlyLayer(); }); }
    var mm = $('sg-mly-missed'); if (mm) { S.mlyMissed = mm.checked; mm.addEventListener('change', function () { S.mlyMissed = mm.checked; renderMlyLayer(); }); }
    var mb = $('sg-mly-buf'); if (mb) { S.mlyBuf = +mb.value || 25; mb.addEventListener('input', function () { S.mlyBuf = Math.max(5, +mb.value || 25); renderMlyLayer(); if (S.mly.length) mlyReport(); }); }
    var svp = $('sg-sv-place'); if (svp) svp.addEventListener('click', function () { S.svArmedPlace = !S.svArmedPlace; syncSvPlaceBtn(); svStatus(S.svArmedPlace ? 'Place mode ON — click the base of the sign/post.' : 'Place mode OFF — drag to look around / click arrows to move.', true); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && $('sg-sv') && $('sg-sv').style.display === 'flex') closeSvModal(); });
    $('sg-report').addEventListener('change', function () { var v = this.value; this.value = ''; if (v === 'basic') report(); else if (v === 'advanced') reportAdvanced(); });
    $('sg-csv').addEventListener('click', exportCSV);
    $('sg-kmz').addEventListener('click', exportKMZ);
    $('sg-importsigns').addEventListener('click', function () { $('sg-importsigns-file').click(); });
    $('sg-importsigns-file').addEventListener('change', function () { if (this.files && this.files[0]) importSignList(this.files[0]); this.value = ''; });
    // sign-review modal
    $('sr-close').addEventListener('click', closeReview);
    $('sr-download').addEventListener('click', srDownload);
    $('sr-apply').addEventListener('click', srApply);
    $('sr-checkvis').addEventListener('click', function () { srSetVisible(true); });
    $('sr-uncheckvis').addEventListener('click', function () { srSetVisible(false); });
    $('sr-loadcsv').addEventListener('click', function () { $('sr-csv-file').click(); });
    $('sr-csv-file').addEventListener('change', function () { if (this.files && this.files[0]) srLoadCSV(this.files[0]); this.value = ''; });
    Array.prototype.forEach.call($('sr-filters').querySelectorAll('button'), function (b) { b.addEventListener('click', function () { srSetFilter(b.getAttribute('data-f')); }); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && S.review) closeReview(); });
    $('sg-merge').addEventListener('click', mergeSelected);
    $('sg-group').addEventListener('click', groupSigns);
    $('sg-ungroup').addEventListener('click', ungroupSigns);
    $('sg-snap').addEventListener('click', snapAction);
    $('sg-edit').addEventListener('click', function () { openEditor(S.sel); });
    $('sg-ed-close').addEventListener('click', closeEditor);
    window.__signsReloadBundle = function () {
      return Promise.all([readAll(PHOTO_DB, PHOTO_STORE), readBundle(), readLibrary()]).then(function (r) {
        S.allPhotos = r[0] || []; S.bundle = r[1]; S.libParks = r[2] || {};
        _byId = {}; S.allPhotos.forEach(function (p) { _byId[p.id] = p; });
        S.pool = S.allPhotos.filter(function (p) { return isFinite(p.lat) && isFinite(p.lng) && p.dataUrl; });
        refreshTypeSel(); refreshParkSel(S.scope); selectScope(S.scope);
      });
    };
    $('sg-reload').addEventListener('click', function () { window.__signsReloadBundle(); $('sg-hint').textContent = 'Reloaded photos + linework from the app.'; });
    var nr = $('sg-near'); if (nr) nr.addEventListener('change', function () { S.nearM = Math.max(5, +nr.value || 45); });
    initHSplit();
    // load everything: all geophotos, the active bundle, every park's linework, and all saved posts
    Promise.all([readAll(PHOTO_DB, PHOTO_STORE), readBundle(), readLibrary(), loadAllPosts()]).then(function (r) {
      S.allPhotos = r[0] || []; S.bundle = r[1]; S.libParks = r[2] || {}; S.posts = r[3] || [];
      _byId = {}; S.allPhotos.forEach(function (p) { _byId[p.id] = p; });
      S.pool = S.allPhotos.filter(function (p) { return isFinite(p.lat) && isFinite(p.lng) && p.dataUrl; });
      S.posts.forEach(function (p) { if (p._park) S._knownParks[p._park] = 1; ensureSigns(p); syncPhotoIds(p); });
      refreshTypeSel();
      refreshParkSel('*');
      selectScope('*');
    });
  }
  function initHSplit() {
    var sp = $('sg-hsplit'), det = $('sg-detail'); if (!sp) return;
    sp.addEventListener('mousedown', function (e) {
      e.preventDefault(); var sy = e.clientY, h0 = det.offsetHeight;
      function mv(ev) { det.style.flex = '0 0 ' + Math.max(90, Math.min(520, h0 + (sy - ev.clientY))) + 'px'; if (S.map) S.map.invalidateSize(); }
      function up() { document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up); }
      document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
