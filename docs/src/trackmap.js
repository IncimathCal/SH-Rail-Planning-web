(function () {
  'use strict';

  const V = window.VIEWER_CORE;
  const C = window.ConstructionCore;
  const $ = (id) => document.getElementById(id);

  const S = {
    map: null,
    styleReady: false,
    mode: 'evolution', // 'evolution' | 'construction'
    basemap: 'white',
    dispCoord: (lon, lat) => [lon, lat],
    // Raw WGS84 datasets
    tracksRaw: null,
    platformsRaw: null,
    labelsRaw: null,
    timeline: null,
    conData: null,
    conGeom: null,
    provincesRaw: null,
    districtsRaw: null,
    // State
    focusLineId: null,
    searchQuery: '',
    toggles: {
      pdf: true,
      plat: true,
      fallback: true,
      rail: true,
      ugDash: true,
      conStations: true,
      conIntervals: true,
      labels: true,
    },
    evo: {
      year: 2025.99,
      playing: false,
      speed: 1,
      showBuild: true,
      rafId: 0,
      lastMs: 0,
    },
    con: {
      days: 2523,
      minDays: 730,
      maxDays: 2523,
      playing: false,
      speed: 1,
      showDiff: false,
      events: [],
      rafId: 0,
      lastMs: 0,
      lastGeo: null,
    },
    ofm: { status: 'idle', baseIds: [], labelIds: [] },
    lineIndex: [],
    lineBbox: new Map(),
    labelPool: [],
  };

  const SPEEDS = [1, 2, 4];
  const BM_LABEL = {
    white: '白板',
    gaode: '高德',
    'gaode-plain': '高德无字',
    'gaode-sat': '高德卫星',
    'ofm-labeled': '纯净矢量',
    'ofm-plain': '纯净无字',
    osm: 'OSM',
  };
  const EMPTY_FC = { type: 'FeatureCollection', features: [] };

  function isGaode(bm) {
    return bm === 'gaode' || bm === 'gaode-plain' || bm === 'gaode-sat';
  }

  async function fetchFirstJson(urls) {
    for (const u of urls) {
      try {
        const r = await fetch(u, { cache: 'no-cache' });
        if (r.ok) return await r.json();
      } catch (e) { /* next */ }
    }
    return null;
  }

  function projectCoords(coords, dc) {
    if (!Array.isArray(coords)) return coords;
    if (typeof coords[0] === 'number') return dc(coords[0], coords[1]);
    return coords.map((c) => projectCoords(c, dc));
  }

  function projectFC(fc, dc) {
    if (!fc || !Array.isArray(fc.features)) return EMPTY_FC;
    return {
      type: 'FeatureCollection',
      features: fc.features.map((f) => ({
        type: 'Feature',
        properties: f.properties,
        geometry: {
          type: f.geometry.type,
          coordinates: projectCoords(f.geometry.coordinates, dc),
        },
      })),
    };
  }

  function extendBbox(bb, c) {
    if (!c || !Number.isFinite(c[0]) || !Number.isFinite(c[1])) return bb;
    if (!bb) return [c[0], c[1], c[0], c[1]];
    if (c[0] < bb[0]) bb[0] = c[0];
    if (c[1] < bb[1]) bb[1] = c[1];
    if (c[0] > bb[2]) bb[2] = c[0];
    if (c[1] > bb[3]) bb[3] = c[1];
    return bb;
  }

  const MAIN_OF_BRANCH = {
    l0024: 'l0025',
    l0027: 'l0026',
    l0012: 'l0011',
    l0066: 'l0065',
    l0068: 'l0067',
    l0069: 'l0067',
  };

  function buildLineDirectory() {
    const map = new Map();
    const bboxMap = new Map();
    const tlLines = (S.timeline && S.timeline.lines) || {};

    for (const f of (S.tracksRaw && S.tracksRaw.features) || []) {
      const p = f.properties || {};
      const rawLid = p.lid;
      if (!rawLid || rawLid === 'national_rail') continue;
      const lid = MAIN_OF_BRANCH[rawLid] || rawLid;
      p.mainLid = lid;
      let rec = map.get(lid);
      if (!rec) {
        const tl = tlLines[lid] || {};
        rec = {
          lid,
          name: tl.name || p.name || lid,
          color: p.color || '#64748b',
          kind: p.kind || 'metro',
          hasPdf: false,
          hasFallback: false,
          pdfCount: 0,
          fbCount: 0,
          minOpen: Infinity,
          stage: p.st || 'opened',
          officialKm: Number.isFinite(tl.officialKm) ? tl.officialKm : (lid === 'pujiang' ? 6.7 : null),
          firstOpen: tl.firstOpen || p.od || '',
          summary: tl.summary || '',
          kmNote: tl.kmNote || '',
        };
        map.set(lid, rec);
      }
      if (p.src === 'pdf') { rec.hasPdf = true; rec.pdfCount++; }
      else { rec.hasFallback = true; rec.fbCount++; }
      if (Number.isFinite(p.ot) && p.ot < rec.minOpen) rec.minOpen = p.ot;
      if (p.st === 'opened') rec.stage = 'opened';

      let bb = bboxMap.get(lid) || null;
      for (const c of f.geometry.coordinates || []) bb = extendBbox(bb, c);
      if (bb) bboxMap.set(lid, bb);
    }

    const sortRank = (r) => {
      const m = r.name.match(/^(\d+)/);
      if (m) return [r.stage === 'opened' ? 0 : 1, parseInt(m[1], 10), r.name];
      if (r.stage === 'opened') return [0, 90, r.name];
      return [1, 90, r.name];
    };
    S.lineIndex = Array.from(map.values()).sort((a, b) => {
      const ra = sortRank(a), rb = sortRank(b);
      return ra[0] - rb[0] || ra[1] - rb[1] || ra[2].localeCompare(rb[2], 'zh');
    });
    S.lineBbox = bboxMap;
  }

  function authoritativeKmAt(year) {
    if (!S.timeline || !S.timeline.lines) return 0;
    let km = 0;
    for (const [lid, entry] of Object.entries(S.timeline.lines)) {
      if (lid === 'l0078' || lid === 'l0077' || lid === 'l0079' || lid === 'l0081' || lid === 'l0082') continue;
      for (const sg of entry.segments || []) {
        if (!Number.isFinite(sg.netKm) || sg.netKm <= 0) continue;
        if (sg.stage === 'future' || sg.stage === 'corridor') continue;
        if (sg.time <= year + 0.03) km += sg.netKm;
      }
    }
    return km;
  }

  function ensureOfmVector() {
    if (S.ofm.status !== 'idle' || !S.map) return;
    S.ofm.status = 'loading';
    fetch('https://tiles.openfreemap.org/styles/bright')
      .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then((styleJson) => {
        const map = S.map;
        if (!map || !styleJson || !Array.isArray(styleJson.layers)) { S.ofm.status = 'idle'; return; }
        if (!map.getSource('bm-ofm')) {
          map.addSource('bm-ofm', { type: 'vector', url: 'https://tiles.openfreemap.org/planet' });
        }
        const before = map.getLayer('bm-veil') ? 'bm-veil' : undefined;
        const railRe = /rail|transit|subway|metro|train|ferry/i;
        const skipSym = /road_oneway|shield|airport/i;
        for (const raw of styleJson.layers) {
          if (!raw || !raw.id || raw.source !== 'openmaptiles') continue;
          if (railRe.test(raw.id) || raw['source-layer'] === 'poi') continue;
          const isSym = raw.type === 'symbol';
          if (isSym && skipSym.test(raw.id)) continue;
          const ly = JSON.parse(JSON.stringify(raw));
          ly.id = 'ofm-' + raw.id;
          ly.source = 'bm-ofm';
          ly.layout = ly.layout || {};
          ly.layout.visibility = 'none';
          if (isSym) {
            delete ly.layout['icon-image'];
            delete ly.layout['icon-size'];
            if (!ly.layout['text-field']) continue;
            ly.layout['text-field'] = ['coalesce', ['get', 'name:zh'], ['get', 'name:zh-Hans'], ['get', 'name']];
            ly.layout['text-font'] = ['Noto Sans Regular'];
          }
          try {
            if (!map.getLayer(ly.id)) {
              map.addLayer(ly, before);
              if (isSym) S.ofm.labelIds.push(ly.id);
              else S.ofm.baseIds.push(ly.id);
            }
          } catch (e) { /* skip */ }
        }
        S.ofm.status = 'ready';
        syncBasemapVisibility();
      })
      .catch(() => { S.ofm.status = 'idle'; });
  }

  function syncBasemapVisibility() {
    const map = S.map;
    if (!map || !S.styleReady) return;
    const vis = (id, on) => { if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none'); };
    vis('bm-gaode', S.basemap === 'gaode');
    vis('bm-gaode-plain', S.basemap === 'gaode-plain');
    vis('bm-gaode-sat', S.basemap === 'gaode-sat');
    vis('bm-osm', S.basemap === 'osm');
    const ofmBase = S.basemap === 'ofm-labeled' || S.basemap === 'ofm-plain';
    const ofmLbl = S.basemap === 'ofm-labeled';
    for (const id of S.ofm.baseIds) vis(id, ofmBase);
    for (const id of S.ofm.labelIds) vis(id, ofmLbl);
    const isWhite = S.basemap === 'white';
    const isSat = S.basemap === 'gaode-sat';
    vis('bg-provinces', isWhite);
    vis('bg-districts', isWhite);
    vis('bm-veil', !isWhite);
    if (map.getLayer('bm-gaode-sat')) {
      map.setPaintProperty('bm-gaode-sat', 'raster-brightness-max', isSat ? 0.68 : 1.0);
      map.setPaintProperty('bm-gaode-sat', 'raster-saturation', isSat ? -0.22 : 0);
      map.setPaintProperty('bm-gaode-sat', 'raster-contrast', isSat ? 0.08 : 0);
    }
    if (map.getLayer('bm-veil')) {
      map.setPaintProperty('bm-veil', 'background-color', isSat ? '#0b1220' : '#ffffff');
      map.setPaintProperty('bm-veil', 'background-opacity', isSat ? 0.26 : 0.48);
    }
    if (map.getLayer('rt-platforms-outline')) {
      map.setPaintProperty('rt-platforms-outline', 'line-color', isSat ? '#ffffff' : 'rgba(15,23,42,0.28)');
      map.setPaintProperty('rt-platforms-outline', 'line-width', isSat ? 1.4 : 0.8);
    }
    if (map.getLayer('rt-rail')) {
      map.setPaintProperty('rt-rail', 'line-color', isSat ? '#cbd5e1' : '#475569');
    }
    const lblHost = $('labelLayer');
    if (lblHost) lblHost.classList.toggle('is-sat', isSat);
    if (S.mode === 'evolution') applyEvolutionFilters();
  }

  function setBasemap(bm) {
    S.basemap = bm;
    $('btnBasemap').textContent = '底图：' + (BM_LABEL[bm] || bm);
    document.querySelectorAll('#basemapMenu button').forEach((b) => {
      b.classList.toggle('active', b.dataset.bm === bm);
    });
    if (bm === 'ofm-labeled' || bm === 'ofm-plain') ensureOfmVector();
    const prevGaode = isGaode(S.basemap === bm ? '' : '');
    S.dispCoord = isGaode(bm)
      ? (lon, lat) => V.wgs84ToGcj02(lon, lat)
      : (lon, lat) => [lon, lat];
    if (S.styleReady) {
      syncBasemapVisibility();
      refreshAllSources();
    }
  }

  function refreshAllSources() {
    const map = S.map;
    if (!map || !S.styleReady) return;
    const dc = S.dispCoord;
    if (map.getSource('real-tracks') && S.tracksRaw) {
      map.getSource('real-tracks').setData(projectFC(S.tracksRaw, dc));
    }
    if (map.getSource('real-platforms') && S.platformsRaw) {
      map.getSource('real-platforms').setData(projectFC(S.platformsRaw, dc));
    }
    if (map.getSource('bg-provinces') && S.provincesRaw) {
      map.getSource('bg-provinces').setData(projectFC(S.provincesRaw, dc));
    }
    if (map.getSource('bg-districts') && S.districtsRaw) {
      map.getSource('bg-districts').setData(projectFC(S.districtsRaw, dc));
    }
    if (S.mode === 'construction') renderConstructionFrame();
    else applyEvolutionFilters();
    renderLabels();
  }

  function buildMap() {
    const map = new maplibregl.Map({
      container: 'map',
      center: [121.4737, 31.2200],
      zoom: 10.6,
      minZoom: 8.5,
      maxZoom: 18.2,
      attributionControl: false,
      style: {
        version: 8,
        glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
        sources: {
          'bm-gaode': {
            type: 'raster', tileSize: 256,
            tiles: ['1', '2', '3', '4'].map((n) => `https://webrd0${n}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}`),
          },
          'bm-gaode-plain': {
            type: 'raster', tileSize: 256,
            tiles: ['1', '2', '3', '4'].map((n) => `https://wprd0${n}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scl=2&style=7&x={x}&y={y}&z={z}`),
          },
          'bm-gaode-sat': {
            type: 'raster', tileSize: 256,
            tiles: ['1', '2', '3', '4'].map((n) => `https://webst0${n}.is.autonavi.com/appmaptile?style=6&x={x}&y={y}&z={z}`),
          },
          'bm-osm': {
            type: 'raster', tileSize: 256,
            tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
          },
          'bg-provinces': { type: 'geojson', data: EMPTY_FC },
          'bg-districts': { type: 'geojson', data: EMPTY_FC },
          'real-tracks': { type: 'geojson', data: EMPTY_FC },
          'real-platforms': { type: 'geojson', data: EMPTY_FC },
          'con-intervals': { type: 'geojson', data: EMPTY_FC },
          'con-stations-poly': { type: 'geojson', data: EMPTY_FC },
          'con-stations': { type: 'geojson', data: EMPTY_FC },
          'con-tbm': { type: 'geojson', data: EMPTY_FC },
          'con-depots': { type: 'geojson', data: EMPTY_FC },
        },
        layers: [
          { id: 'bg-fill', type: 'background', paint: { 'background-color': '#f8fafc' } },
          { id: 'bm-gaode', type: 'raster', source: 'bm-gaode', layout: { visibility: 'none' } },
          { id: 'bm-gaode-plain', type: 'raster', source: 'bm-gaode-plain', layout: { visibility: 'none' } },
          { id: 'bm-gaode-sat', type: 'raster', source: 'bm-gaode-sat', layout: { visibility: 'none' } },
          { id: 'bm-osm', type: 'raster', source: 'bm-osm', layout: { visibility: 'none' } },
          { id: 'bm-veil', type: 'background', layout: { visibility: 'none' }, paint: { 'background-color': '#ffffff', 'background-opacity': 0.45 } },
          { id: 'bg-provinces', type: 'line', source: 'bg-provinces', paint: { 'line-color': '#cbd5e1', 'line-width': 1.2 } },
          { id: 'bg-districts', type: 'line', source: 'bg-districts', paint: { 'line-color': '#e2e8f0', 'line-width': 0.8, 'line-dasharray': [3, 3] } },
          // 1. 国铁干线（真实配线）
          {
            id: 'rt-rail', type: 'line', source: 'real-tracks',
            filter: ['all', ['==', ['get', 'lid'], 'national_rail']],
            layout: { 'line-cap': 'round', 'line-join': 'round' },
            paint: {
              'line-color': '#475569',
              'line-opacity': 0.55,
              'line-width': ['interpolate', ['linear'], ['zoom'], 9, 0.55, 13, 1.15, 16, 1.9],
            },
          },
          // 2. 演化态在建虚线
          {
            id: 'rt-build', type: 'line', source: 'real-tracks',
            filter: ['==', ['get', 'lid'], '__none__'],
            layout: { 'line-cap': 'round', 'line-join': 'round' },
            paint: {
              'line-color': ['get', 'color'],
              'line-dasharray': [2.2, 1.8],
              'line-opacity': 0.52,
              'line-width': ['interpolate', ['linear'], ['zoom'], 9, 1.4, 13, 2.2, 16, 2.8],
            },
          },
          // 2b. 车辆段/停车场检修库轮廓（置于股道之下、半透明浅色，彻底避免实心色块糊盖梅陇等基地内部股道）
          {
            id: 'rt-depot-sheds', type: 'fill', source: 'real-platforms',
            filter: ['==', ['get', 'kind'], 'depot_shed'],
            paint: {
              'fill-color': ['get', 'color'],
              'fill-opacity': 0.14,
            },
          },
          {
            id: 'rt-depot-sheds-outline', type: 'line', source: 'real-platforms',
            filter: ['==', ['get', 'kind'], 'depot_shed'],
            paint: {
              'line-color': ['get', 'color'],
              'line-opacity': 0.48,
              'line-width': ['interpolate', ['linear'], ['zoom'], 11, 0.7, 15, 1.2],
            },
          },
          // 3. 规划/近期新线示意段（卫星底图态自动开启白色外描边以增强辨识度）
          {
            id: 'rt-fb-casing', type: 'line', source: 'real-tracks',
            filter: ['all', ['==', ['get', 'src'], 'fallback']],
            layout: { 'line-cap': 'round', 'line-join': 'round', visibility: 'none' },
            paint: {
              'line-color': '#ffffff',
              'line-opacity': 0.85,
              'line-width': ['interpolate', ['linear'], ['zoom'], 9, 3.6, 13, 4.8, 16, 5.4],
            },
          },
          {
            id: 'rt-fb', type: 'line', source: 'real-tracks',
            filter: ['all', ['==', ['get', 'src'], 'fallback']],
            layout: { 'line-cap': 'round', 'line-join': 'round' },
            paint: {
              'line-color': ['get', 'color'],
              'line-opacity': 0.88,
              'line-width': ['interpolate', ['linear'], ['zoom'], 9, 2.0, 13, 3.0, 16, 3.4],
            },
          },
          // 4. 真实地下轨道（默认虚线区分地下隧道；卫星模式启用白色外描边）
          {
            id: 'rt-pdf-ug-casing', type: 'line', source: 'real-tracks',
            filter: ['all', ['==', ['get', 'src'], 'pdf'], ['!=', ['get', 'lid'], 'national_rail'], ['==', ['get', 'ug'], 1]],
            layout: { 'line-cap': 'round', 'line-join': 'round', visibility: 'none' },
            paint: {
              'line-color': '#ffffff',
              'line-opacity': 0.86,
              'line-width': ['interpolate', ['linear'], ['zoom'], 9, 2.5, 12, 3.1, 15, 3.4, 17, 3.8],
            },
          },
          {
            id: 'rt-pdf-ug', type: 'line', source: 'real-tracks',
            filter: ['all', ['==', ['get', 'src'], 'pdf'], ['!=', ['get', 'lid'], 'national_rail'], ['==', ['get', 'ug'], 1]],
            layout: { 'line-cap': 'round', 'line-join': 'round' },
            paint: {
              'line-color': ['get', 'color'],
              'line-dasharray': [3.0, 1.6],
              'line-opacity': 0.94,
              'line-width': ['interpolate', ['linear'], ['zoom'], 9, 1.1, 12, 1.4, 15, 1.55, 17, 1.95, 18, 2.15],
            },
          },
          // 5. 真实地面/高架双轨、道岔与车辆段股道（高倍率收细线宽，确保基地密排股道根根分明）
          {
            id: 'rt-pdf-surf-casing', type: 'line', source: 'real-tracks',
            filter: ['all', ['==', ['get', 'src'], 'pdf'], ['!=', ['get', 'lid'], 'national_rail'], ['==', ['get', 'ug'], 0]],
            layout: { 'line-cap': 'round', 'line-join': 'round', visibility: 'none' },
            paint: {
              'line-color': '#ffffff',
              'line-opacity': 0.88,
              'line-width': ['interpolate', ['linear'], ['zoom'], 9, 2.6, 12, 3.2, 15, 3.5, 17, 3.9],
            },
          },
          {
            id: 'rt-pdf-surf', type: 'line', source: 'real-tracks',
            filter: ['all', ['==', ['get', 'src'], 'pdf'], ['!=', ['get', 'lid'], 'national_rail'], ['==', ['get', 'ug'], 0]],
            layout: { 'line-cap': 'round', 'line-join': 'round' },
            paint: {
              'line-color': ['get', 'color'],
              'line-opacity': 0.98,
              'line-width': ['interpolate', ['linear'], ['zoom'], 9, 1.15, 12, 1.45, 15, 1.6, 17, 2.0, 18, 2.2],
            },
          },
          // 6a. 暂缓开通站台（已建成但尚未开通，以灰色标识）
          {
            id: 'rt-platforms-def', type: 'fill', source: 'real-platforms',
            filter: ['==', ['get', 'lid'], '__none__'],
            paint: {
              'fill-color': '#94a3b8',
              'fill-opacity': 0.72,
            },
          },
          // 6b. 真实尺寸车站站台多边形（含补全规划站台，排除大面积车辆段库房）
          {
            id: 'rt-platforms', type: 'fill', source: 'real-platforms',
            filter: ['!=', ['get', 'kind'], 'depot_shed'],
            paint: {
              'fill-color': ['get', 'color'],
              'fill-opacity': 0.88,
            },
          },
          {
            id: 'rt-platforms-outline', type: 'line', source: 'real-platforms',
            filter: ['!=', ['get', 'kind'], 'depot_shed'],
            paint: {
              'line-color': 'rgba(15,23,42,0.28)',
              'line-opacity': 0.88,
              'line-width': 0.8,
            },
          },
          // 7. 施工进度演进叠加层（仅 construction 模式可见，线路/区间/真尺寸车站完全分离）
          {
            id: 'con-depots', type: 'fill', source: 'con-depots',
            layout: { visibility: 'none' },
            paint: {
              'fill-color': ['get', 'fillColor'],
              'fill-opacity': 0.80,
              'fill-outline-color': '#1e293b',
            },
          },
          // 7a. 线路色柔光底带（标识在建线路归属，聚焦时高亮）
          {
            id: 'con-iv-halo', type: 'line', source: 'con-intervals',
            filter: ['==', ['get', 'isGuide'], 0],
            layout: { visibility: 'none', 'line-cap': 'butt', 'line-join': 'round' },
            paint: {
              'line-color': ['coalesce', ['get', 'lineColor'], '#475569'],
              'line-opacity': ['case', ['==', ['get', 'dimmed'], 1], 0.06, 0.24],
              'line-width': ['interpolate', ['linear'], ['zoom'], 9, 5.8, 13, 8.2, 16, 10.5],
              'line-offset': ['interpolate', ['linear'], ['zoom'],
                9.5, ['*', ['get', 'offSign'], 1.8],
                12.5, ['*', ['get', 'offSign'], 1.3],
                14.5, 0,
              ],
            },
          },
          // 7a2. 本期变化高亮玫红外光（仅高亮变化开启且该区间较上期推进时点亮）
          {
            id: 'con-iv-diff', type: 'line', source: 'con-intervals',
            filter: ['all', ['==', ['get', 'changed'], 1], ['==', ['get', 'isGuide'], 0]],
            layout: { visibility: 'none', 'line-cap': 'round', 'line-join': 'round' },
            paint: {
              'line-color': '#e11d48',
              'line-opacity': 0.68,
              'line-width': ['interpolate', ['linear'], ['zoom'], 9, 8.6, 13, 12.5, 16, 15.5],
              'line-offset': ['interpolate', ['linear'], ['zoom'],
                9.5, ['*', ['get', 'offSign'], 1.8],
                12.5, ['*', ['get', 'offSign'], 1.3],
                14.5, 0,
              ],
            },
          },
          // 7b. 区间双轨/单洞外框（高倍缩放时物理轨距自动分离，低倍缩放自动像素错开）
          {
            id: 'con-iv-casing', type: 'line', source: 'con-intervals',
            layout: { visibility: 'none', 'line-cap': 'butt', 'line-join': 'round' },
            paint: {
              'line-color': ['coalesce', ['get', 'casingColor'], '#0f172a'],
              'line-opacity': ['case', ['==', ['get', 'dimmed'], 1], 0.14, 0.94],
              'line-width': ['interpolate', ['linear'], ['zoom'], 9, 3.4, 13, 4.6, 15.5, 5.4, 17, 6.4],
              'line-offset': ['interpolate', ['linear'], ['zoom'],
                9.5, ['*', ['get', 'offSign'], 1.8],
                12.5, ['*', ['get', 'offSign'], 1.3],
                14.5, 0,
              ],
            },
          },
          // 7c. 区间施工进度着色核心线（上行/下行独立按日进度着色）
          {
            id: 'con-iv-main', type: 'line', source: 'con-intervals',
            layout: { visibility: 'none', 'line-cap': 'butt', 'line-join': 'round' },
            paint: {
              'line-color': ['coalesce', ['get', 'stageColor'], '#ffffff'],
              'line-opacity': ['case', ['==', ['get', 'dimmed'], 1], 0.16, 0.98],
              'line-width': ['interpolate', ['linear'], ['zoom'], 9, 1.9, 13, 2.8, 15.5, 3.4, 17, 4.2],
              'line-offset': ['interpolate', ['linear'], ['zoom'],
                9.5, ['*', ['get', 'offSign'], 1.8],
                12.5, ['*', ['get', 'offSign'], 1.3],
                14.5, 0,
              ],
            },
          },
          // 7d. 真尺寸在建车站多边形（1:1 PDF 站台或按切线生成的 180m/220m 真实站体）
          {
            id: 'con-stations-poly', type: 'fill', source: 'con-stations-poly',
            layout: { visibility: 'none' },
            paint: {
              'fill-color': ['coalesce', ['get', 'stageColor'], '#ffffff'],
              'fill-opacity': ['case', ['==', ['get', 'dimmed'], 1], 0.16, 0.94],
            },
          },
          {
            id: 'con-stations-border', type: 'line', source: 'con-stations-poly',
            layout: { visibility: 'none', 'line-join': 'miter' },
            paint: {
              'line-color': ['case', ['==', ['get', 'changed'], 1], '#e11d48', ['coalesce', ['get', 'strokeColor'], '#0f172a']],
              'line-opacity': ['case', ['==', ['get', 'dimmed'], 1], 0.18, 0.98],
              'line-width': ['interpolate', ['linear'], ['zoom'],
                10, ['case', ['==', ['get', 'changed'], 1], 2.2, 1.1],
                14, ['case', ['==', ['get', 'changed'], 1], 2.6, 1.6],
                16.5, ['case', ['==', ['get', 'changed'], 1], 3.0, 2.2],
              ],
            },
          },
          // 7e. 远景缩略锚点（仅在 z < 12.8 全网俯瞰时淡显，放大进入真实尺寸车站视图自动隐去）
          {
            id: 'con-stations', type: 'circle', source: 'con-stations',
            layout: { visibility: 'none' },
            paint: {
              'circle-color': ['coalesce', ['get', 'stageColor'], '#ffffff'],
              'circle-radius': ['interpolate', ['linear'], ['zoom'], 9, 2.8, 11.8, 4.0, 12.8, 2.2],
              'circle-opacity': ['interpolate', ['linear'], ['zoom'], 9, 0.92, 12.1, 0.82, 12.9, 0],
              'circle-stroke-color': ['case', ['==', ['get', 'changed'], 1], '#e11d48', ['coalesce', ['get', 'strokeColor'], '#0f172a']],
              'circle-stroke-width': ['case', ['==', ['get', 'changed'], 1], 2.0, 1.2],
              'circle-stroke-opacity': ['interpolate', ['linear'], ['zoom'], 9, 0.95, 12.1, 0.85, 12.9, 0],
            },
          },
          // 7f. 实时盾构刀盘点位
          {
            id: 'con-tbm', type: 'circle', source: 'con-tbm',
            layout: { visibility: 'none' },
            paint: {
              'circle-color': ['coalesce', ['get', 'color'], '#f59e0b'],
              'circle-radius': ['interpolate', ['linear'], ['zoom'], 10, 2.6, 14, 4.2, 16.5, 5.2],
              'circle-stroke-color': '#ffffff',
              'circle-stroke-width': 1.4,
              'circle-opacity': ['case', ['==', ['get', 'dimmed'], 1], 0.12, 0.96],
            },
          },
        ],
      },
    });
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right');
    S.map = map;

    map.on('load', () => {
      S.styleReady = true;
      syncBasemapVisibility();
      refreshAllSources();
      bindMapClicks();
      if (S.tracksRaw) $('loadingBanner').hidden = true;
    });
    map.on('move', () => renderLabels());
    map.on('zoom', () => renderLabels());
  }

  function applyEvolutionFilters() {
    const map = S.map;
    if (!map || !S.styleReady) return;
    const isEvo = S.mode === 'evolution';
    const y = S.evo.year;
    const focus = S.focusLineId;
    const vis = (id, on) => { if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none'); };

    const isSat = S.basemap === 'gaode-sat';
    vis('rt-rail', S.toggles.rail);
    vis('rt-pdf-surf', S.toggles.pdf);
    vis('rt-pdf-ug', S.toggles.pdf);
    vis('rt-pdf-surf-casing', S.toggles.pdf && isSat);
    vis('rt-pdf-ug-casing', S.toggles.pdf && isSat);
    vis('rt-depot-sheds', S.toggles.plat);
    vis('rt-depot-sheds-outline', S.toggles.plat);
    vis('rt-platforms', S.toggles.plat);
    vis('rt-platforms-outline', S.toggles.plat);
    vis('rt-platforms-def', S.toggles.plat && isEvo);
    vis('rt-fb', S.toggles.fallback && isEvo);
    vis('rt-fb-casing', S.toggles.fallback && isEvo && isSat);
    vis('rt-build', isEvo && S.evo.showBuild);
    vis('con-depots', !isEvo);
    for (const cid of ['con-iv-halo', 'con-iv-diff', 'con-iv-casing', 'con-iv-main', 'con-tbm']) {
      vis(cid, !isEvo && S.toggles.conIntervals);
    }
    for (const cid of ['con-stations-poly', 'con-stations-border', 'con-stations']) {
      vis(cid, !isEvo && S.toggles.conStations);
    }

    if (map.getLayer('rt-pdf-ug')) {
      map.setPaintProperty('rt-pdf-ug', 'line-dasharray', S.toggles.ugDash ? [3.0, 1.6] : [1, 0]);
    }

    const focusOp = (base) => {
      if (!isEvo) return 0.36; // 施工进度模式下，既有真实路轨以清晰淡底呈现
      if (!focus) return base;
      return ['case', ['==', ['coalesce', ['get', 'mainLid'], ['get', 'lid']], focus], 1.0, 0.16];
    };

    if (isEvo) {
      // 严格按 index.html 的精确逐站/逐段时刻 ot <= y 点亮，确保线路/车站/区间出现顺序完全一致
      const eps = 0.0005;
      const surfF = ['all', ['==', ['get', 'src'], 'pdf'], ['!=', ['get', 'lid'], 'national_rail'], ['==', ['get', 'ug'], 0], ['<=', ['get', 'ot'], y + eps]];
      const ugF = ['all', ['==', ['get', 'src'], 'pdf'], ['!=', ['get', 'lid'], 'national_rail'], ['==', ['get', 'ug'], 1], ['<=', ['get', 'ot'], y + eps]];
      const fbF = ['all', ['==', ['get', 'src'], 'fallback'], ['<=', ['get', 'ot'], y + eps]];
      const platF = ['all', ['!=', ['get', 'kind'], 'depot_shed'], ['<=', ['get', 'ot'], y + eps]];
      const shedF = ['all', ['==', ['get', 'kind'], 'depot_shed'], ['<=', ['get', 'ot'], y + eps]];
      map.setFilter('rt-pdf-surf', surfF);
      map.setFilter('rt-pdf-surf-casing', surfF);
      map.setFilter('rt-pdf-ug', ugF);
      map.setFilter('rt-pdf-ug-casing', ugF);
      map.setFilter('rt-fb', fbF);
      map.setFilter('rt-fb-casing', fbF);
      map.setFilter('rt-platforms', platF);
      map.setFilter('rt-platforms-outline', platF);
      map.setFilter('rt-depot-sheds', shedF);
      map.setFilter('rt-depot-sheds-outline', shedF);
      map.setFilter('rt-platforms-def', ['all', ['!=', ['get', 'kind'], 'depot_shed'], ['==', ['get', 'def'], 1], ['<=', ['get', 'bt'], y + eps], ['>', ['get', 'ot'], y + eps]]);
      map.setFilter('rt-build', ['all',
        ['!=', ['get', 'lid'], 'national_rail'],
        ['>', ['get', 'ot'], y + eps],
        ['any',
          ['all', ['has', 'bt'], ['<=', ['get', 'bt'], y + eps]],
          ['all', ['has', 'at'], ['<=', ['get', 'at'], y + eps]],
        ],
      ]);
      map.setPaintProperty('rt-pdf-surf', 'line-opacity', focusOp(0.98));
      map.setPaintProperty('rt-pdf-ug', 'line-opacity', focusOp(0.94));
      map.setPaintProperty('rt-fb', 'line-opacity', focusOp(0.88));
      map.setPaintProperty('rt-platforms', 'fill-opacity', focus ? ['case', ['==', ['get', 'lid'], focus], 0.95, 0.15] : 0.88);
      map.setPaintProperty('rt-depot-sheds', 'fill-opacity', focus ? ['case', ['==', ['get', 'lid'], focus], 0.22, 0.04] : 0.14);
      map.setPaintProperty('rt-rail', 'line-opacity', focus ? 0.22 : (isSat ? 0.65 : 0.55));
      updateEvolutionHud();
    } else {
      // 施工进度模式：底网按当前演进日期仅展示已投运真实路轨（排除尚未开通的在建线路，彻底避免与施工层叠画）
      const ymd = C ? C.daysToYmd(S.con.days) : '2026-11-28';
      const yp = ymd.split('-').map(Number);
      const conYear = Math.min(2026.5, (yp[0] || 2026) + ((yp[1] || 11) - 1) / 12 + ((yp[2] || 15) / 365.25));
      const surfF = ['all', ['==', ['get', 'src'], 'pdf'], ['!=', ['get', 'lid'], 'national_rail'], ['==', ['get', 'ug'], 0], ['<=', ['get', 'ot'], conYear]];
      const ugF = ['all', ['==', ['get', 'src'], 'pdf'], ['!=', ['get', 'lid'], 'national_rail'], ['==', ['get', 'ug'], 1], ['<=', ['get', 'ot'], conYear]];
      const platF = ['all', ['!=', ['get', 'kind'], 'depot_shed'], ['<=', ['get', 'ot'], conYear]];
      const shedF = ['all', ['==', ['get', 'kind'], 'depot_shed'], ['<=', ['get', 'ot'], conYear]];
      map.setFilter('rt-pdf-surf', surfF);
      map.setFilter('rt-pdf-surf-casing', surfF);
      map.setFilter('rt-pdf-ug', ugF);
      map.setFilter('rt-pdf-ug-casing', ugF);
      map.setFilter('rt-platforms', platF);
      map.setFilter('rt-platforms-outline', platF);
      map.setFilter('rt-depot-sheds', shedF);
      map.setFilter('rt-depot-sheds-outline', shedF);
      map.setPaintProperty('rt-pdf-surf', 'line-opacity', 0.42);
      map.setPaintProperty('rt-pdf-ug', 'line-opacity', 0.36);
      map.setPaintProperty('rt-platforms', 'fill-opacity', 0.42);
      map.setPaintProperty('rt-depot-sheds', 'fill-opacity', 0.08);
      map.setPaintProperty('rt-rail', 'line-opacity', 0.26);
    }
  }

  function updateEvolutionHud() {
    const y = S.evo.year;
    const isNearTerm = y >= 2033.25;
    $('evoDate').textContent = isNearTerm ? '近期规划' : V.formatDecimalYear(y);
    const badge = $('evoStage');
    if (isNearTerm) {
      badge.textContent = '近期规划';
      badge.className = 'dk-badge st-near_term';
    } else if (y > 2026.5) {
      badge.textContent = '在建/获批';
      badge.className = 'dk-badge st-approved';
    } else {
      badge.textContent = '已开通';
      badge.className = 'dk-badge';
    }
    const km = authoritativeKmAt(y);
    $('evoKm').textContent = V.formatKm(km);

    let pdfActive = 0;
    const linesSet = new Set();
    for (const f of (S.tracksRaw && S.tracksRaw.features) || []) {
      const p = f.properties;
      if (p.lid === 'national_rail') continue;
      if (p.ot <= y + 0.03) {
        linesSet.add(p.lid);
        if (p.src === 'pdf') pdfActive++;
      }
    }
    $('evoLines').textContent = String(linesSet.size);
    $('evoTracks').textContent = String(pdfActive);

    const msEl = $('evoMilestone');
    const batches = (S.labelsRaw && S.labelsRaw.timelineBatches) || [];
    let activeBatch = null;
    for (let i = 0; i < batches.length; i++) {
      const b = batches[i];
      if (y >= b.slotStart - 0.0005 && y <= b.dwellEndTime + 0.001) { activeBatch = b; break; }
    }
    if (activeBatch && msEl) {
      msEl.textContent = '';
      const b = document.createElement('b');
      b.textContent = (activeBatch.openText || V.formatDecimalYear(activeBatch.openTime)) + ' 开通：';
      msEl.append(b, document.createTextNode(activeBatch.lineName + (activeBatch.label ? ' ' + activeBatch.label : '')));
    } else {
      const ms = V.timelineMilestoneAt(S.timeline, y);
      if (ms && msEl) {
        msEl.textContent = '';
        const b = document.createElement('b');
        b.textContent = ms.date + ' ' + ms.title + '：';
        msEl.append(b, document.createTextNode(ms.detail || ''));
      }
    }

    const sl = $('evoSlider');
    if (sl && document.activeElement !== sl) sl.value = y.toFixed(2);
    document.querySelectorAll('#evoEras .era-btn').forEach((btn) => {
      const t = parseFloat(btn.dataset.t);
      btn.classList.toggle('active', Math.abs(t - y) < 0.35);
    });
  }

  function buildAlignedConstructionFCs(days, diff) {
    const dc = S.dispCoord;
    const focus = S.focusLineId;
    const cgSt = (S.conGeom && S.conGeom.stations) || {};
    const cgIv = (S.conGeom && S.conGeom.intervals) || {};
    const ivFeatures = [];
    const stPolyFeatures = [];
    const stPointFeatures = [];
    const tbmFeatures = [];
    const depotFeatures = [];
    const visibleLineIds = new Set();

    let stTotal = 0, stCapped = 0, trackTotal = 0, trackDone = 0, trackBoring = 0;

    for (const ln of S.conData.lines || []) {
      if (!C.isLineStartedAtDays(ln, S.conData, days)) continue;
      visibleLineIds.add(ln.id);
      const isOpened = C.isLineOpenedAtDays(ln, S.conData, days);
      const baseDimmed = focus && focus !== ln.id ? 1 : 0;
      const diffActive = !!(S.con.showDiff && diff && diff.prevSnapId);

      // 1. 区间双轨/单洞（采用真实对齐双轨，与车站严格分离）
      for (const iv of ln.intervals || []) {
        const ivDiff = diff && diff.intervalTracks ? diff.intervalTracks.get(iv.id) : null;
        const gIv = cgIv[iv.id] || null;
        const upCoords = (gIv && gIv.up && gIv.up.length >= 2) ? gIv.up : iv.coords;
        const dnCoords = (gIv && gIv.down && gIv.down.length >= 2) ? gIv.down : iv.coords;
        const geomSrc = (gIv && gIv.src) || 'schematic';

        const pushTrack = (trackSide, rawCoords, trState, reverseDir, changedFlag, offSign) => {
          if (!rawCoords || rawCoords.length < 2) return;
          const trMeta = C.getIntervalStage(trState.status);
          const effDim = baseDimmed || (diffActive && !changedFlag ? 1 : 0);
          const casingColor = changedFlag
            ? '#e11d48'
            : (iv.boreType === 'elevated' ? '#1d4ed8' : (iv.boreType === 'open_cut' ? '#92400e' : '#0f172a'));
          const baseProps = {
            id: iv.id,
            lineId: ln.id,
            lineName: ln.shortName || ln.name,
            lineColor: ln.color || '#334155',
            name: iv.name,
            from: iv.from,
            to: iv.to,
            boreType: iv.boreType,
            track: trackSide,
            trackLabel: trackSide === 'up' ? '上行 / 左线' : (trackSide === 'down' ? '下行 / 右线' : '单洞 / 合并线'),
            status: trState.status,
            statusLabel: trMeta.label,
            stageColor: trMeta.color,
            casingColor,
            offSign,
            dimmed: effDim,
            changed: changedFlag,
            progressPct: Math.round((trState.progress || 0) * 100),
            tbmName: trState.tbmName || '',
            geomSrc,
          };

          if (trState.status === 'boring' && trState.progress > 0 && trState.progress < 1) {
            const sliced = C.slicePolylineByFrac(rawCoords, trState.progress, reverseDir);
            if (sliced.remCoords && sliced.remCoords.length >= 2) {
              ivFeatures.push({
                type: 'Feature',
                properties: Object.assign({}, baseProps, { stageColor: '#F1F5F9', isGuide: 1 }),
                geometry: { type: 'LineString', coordinates: projectCoords(sliced.remCoords, dc) },
              });
            }
            if (sliced.doneCoords && sliced.doneCoords.length >= 2) {
              ivFeatures.push({
                type: 'Feature',
                properties: Object.assign({}, baseProps, { stageColor: '#FACC15', isGuide: 0 }),
                geometry: { type: 'LineString', coordinates: projectCoords(sliced.doneCoords, dc) },
              });
            }
            if (sliced.headCoord) {
              tbmFeatures.push({
                type: 'Feature',
                properties: {
                  id: iv.id + ':' + trackSide,
                  lineName: ln.shortName || ln.name,
                  ivName: iv.name,
                  tbmName: trState.tbmName || '',
                  progressPct: Math.round(trState.progress * 100),
                  color: '#F59E0B',
                  dimmed: effDim,
                },
                geometry: { type: 'Point', coordinates: dc(sliced.headCoord[0], sliced.headCoord[1]) },
              });
            }
          } else {
            ivFeatures.push({
              type: 'Feature',
              properties: Object.assign({}, baseProps, { isGuide: 0 }),
              geometry: { type: 'LineString', coordinates: projectCoords(rawCoords, dc) },
            });
          }
        };

        if (iv.boreType === 'twin') {
          const upS = C.evaluateTrackAtDays(iv, 'up', S.conData, days);
          const dnS = C.evaluateTrackAtDays(iv, 'down', S.conData, days);
          if (!isOpened) {
            for (const s of [upS, dnS]) {
              trackTotal++;
              const r = C.getIntervalStage(s.status).rank;
              if (r >= 3) trackDone++;
              else if (r === 2) trackBoring++;
            }
          }
          pushTrack('up', upCoords, upS, false, S.con.showDiff && ivDiff && ivDiff.upChanged ? 1 : 0, -1);
          pushTrack('down', dnCoords, dnS, true, S.con.showDiff && ivDiff && ivDiff.downChanged ? 1 : 0, 1);
        } else {
          const stS = C.evaluateTrackAtDays(iv, 'up', S.conData, days);
          if (!isOpened) {
            trackTotal++;
            const r = C.getIntervalStage(stS.status).rank;
            if (r >= 3) trackDone++;
            else if (r === 2) trackBoring++;
          }
          pushTrack('single', upCoords, stS, false, S.con.showDiff && ivDiff && (ivDiff.upChanged || ivDiff.downChanged) ? 1 : 0, 0);
        }
      }

      // 2. 在建车站真尺寸多边形 + 远景锚点
      for (const st of ln.stations || []) {
        const code = C.evaluateStationAtDays(st, S.conData, days);
        const meta = C.getStationStageForType ? C.getStationStageForType(code, st.stationType) : C.getStationStage(code);
        if (!isOpened && code !== 'operating') {
          stTotal++;
          if (meta.rank >= C.STATION_STAGES.capped.rank) stCapped++;
        }
        const gSt = cgSt[st.id] || null;
        const coord = (gSt && gSt.coord) || st.coord;
        const isElevated = st.stationType === 'elevated';
        const strokeColor = isElevated ? '#1D4ED8' : (st.stationType === 'reserved' ? '#9333EA' : (meta.stroke || '#0f172a'));
        const changed = S.con.showDiff && diff && diff.stations.has(st.id) ? 1 : 0;
        const stDim = baseDimmed || (diffActive && !changed ? 1 : 0);
        const stProps = {
          id: st.id,
          lineId: ln.id,
          lineName: ln.shortName || ln.name,
          lineColor: ln.color || '#334155',
          name: st.name,
          stationType: st.stationType || 'underground',
          status: code,
          statusLabel: meta.label,
          stageColor: meta.color,
          strokeColor,
          changed,
          dimmed: stDim,
          geomSrc: (gSt && gSt.src) || 'synth',
          halfLenM: (gSt && gSt.halfLenM) || 90,
        };
        if (coord) {
          stPointFeatures.push({
            type: 'Feature',
            properties: stProps,
            geometry: { type: 'Point', coordinates: dc(coord[0], coord[1]) },
          });
        }
        const polys = (gSt && Array.isArray(gSt.polygons) && gSt.polygons.length) ? gSt.polygons : null;
        if (polys) {
          for (const ring of polys) {
            stPolyFeatures.push({
              type: 'Feature',
              properties: stProps,
              geometry: { type: 'Polygon', coordinates: [projectCoords(ring, dc)] },
            });
          }
        }
      }
    }

    // 3. 在建车辆段/基地
    for (const dp of S.conData.depots || []) {
      if (!visibleLineIds.has(dp.lineId) || !dp.polygon) continue;
      const code = C.evaluateStationAtDays(dp, S.conData, days);
      const meta = C.getStationStage(code);
      depotFeatures.push({
        type: 'Feature',
        properties: {
          id: dp.id,
          lineId: dp.lineId,
          name: dp.name,
          status: code,
          statusLabel: meta.label,
          fillColor: meta.color,
        },
        geometry: { type: 'Polygon', coordinates: [projectCoords(dp.polygon, dc)] },
      });
    }

    return {
      ivFC: { type: 'FeatureCollection', features: ivFeatures },
      stPolyFC: { type: 'FeatureCollection', features: stPolyFeatures },
      stPointFC: { type: 'FeatureCollection', features: stPointFeatures },
      tbmFC: { type: 'FeatureCollection', features: tbmFeatures },
      depotFC: { type: 'FeatureCollection', features: depotFeatures },
      kpi: { stTotal, stCapped, trackTotal, trackDone, trackBoring },
    };
  }

  function renderConstructionFrame() {
    const map = S.map;
    if (!map || !S.styleReady || !S.conData || !C) return;
    applyEvolutionFilters();
    const days = S.con.days;
    const snapId = C.snapIdForDays(S.conData, days);
    const prevSnap = C.getPrevSnapshotId(S.conData, snapId);
    const diff = (S.con.showDiff && prevSnap) ? C.computeSnapshotDiff(S.conData, prevSnap, snapId) : null;
    const built = buildAlignedConstructionFCs(days, diff);
    S.con.lastGeo = built;

    map.getSource('con-intervals').setData(built.ivFC);
    map.getSource('con-stations-poly').setData(built.stPolyFC);
    map.getSource('con-stations').setData(built.stPointFC);
    map.getSource('con-tbm').setData(built.tbmFC);
    map.getSource('con-depots').setData(built.depotFC);

    // 更新施工进度 HUD（底部 + 顶端市内/市外里程与盾构掘进条数）
    $('conDate').textContent = C.daysToDisplay(days);
    const sl = $('conSlider');
    if (sl && document.activeElement !== sl) sl.value = String(days);
    const kpi = built.kpi || {};
    $('conCapped').textContent = String(kpi.stCapped || 0);
    $('conDone').textContent = String(kpi.trackDone || 0);
    $('conBoring').textContent = String(kpi.trackBoring || 0);
    if ($('conTopHud') && typeof C.computeTopHudAtDays === 'function') {
      const hudOpts = S.focusLineId ? { selectedLineIds: new Set([S.focusLineId]) } : {};
      const hud = C.computeTopHudAtDays(S.conData, days, hudOpts);
      $('conHudTotalKm').textContent = hud.totalKm.toFixed(1);
      $('conHudShKm').textContent = hud.shanghaiKm.toFixed(1);
      $('conHudShPill').classList.toggle('is-zero', hud.shanghaiKm <= 0);
      $('conHudShPill').title = `上海市内在建 ${hud.shanghaiKm.toFixed(1)}km（市区地铁 ${hud.byCat['市区地铁'].toFixed(1)}km + 市域铁路 ${hud.byCat['市域铁路'].toFixed(1)}km）`;
      $('conHudOutKm').textContent = hud.outsideKm.toFixed(1);
      $('conHudOutPill').classList.toggle('is-zero', hud.outsideKm <= 0);
      $('conHudOutPill').title = `上海市外在建 ${hud.outsideKm.toFixed(1)}km（环沪城际 ${hud.byCat['环沪城际'].toFixed(1)}km）`;
      $('conHudTbmCount').textContent = String(hud.shieldBoring);
      $('conHudTbmPill').classList.toggle('is-zero', hud.shieldBoring <= 0);
      $('conHudTbmPill').title = `正在掘进盾构 ${hud.shieldBoring} 条（单洞单线 ${hud.shieldBoringTwin} 条、大盾构 ${hud.shieldBoringSingleBore} 条；市内 ${hud.shieldBoringShanghai} 条、市外 ${hud.shieldBoringOutside} 条）`;
    }
    const evs = S.con.events;
    let latest = null;
    for (let i = evs.length - 1; i >= 0; i--) {
      if (evs[i].days <= days) { latest = evs[i]; break; }
    }
    const tk = $('conTicker');
    if (tk) {
      tk.textContent = '';
      if (S.con.showDiff && diff && diff.prevSnapId) {
        const b = document.createElement('b');
        b.style.color = '#be123c';
        b.textContent = `本期变化高亮（${diff.prevSnapId} → ${snapId}）：`;
        tk.append(b, document.createTextNode(`已突出 ${diff.stations.size} 座车站、${diff.intervals.size} 处区间，其余工点已淡化`));
      } else if (latest) {
        const b = document.createElement('b');
        b.textContent = latest.date + ' [' + latest.lineName + ' / ' + latest.badge + '] ';
        tk.append(b, document.createTextNode(latest.title));
      } else {
        tk.textContent = '叠加 2021–2026 在建施工进度至真实轨道地图';
      }
    }
    renderLabels();
  }

  function resolveLabelName(lb, year) {
    if (!lb || !Array.isArray(lb.renames) || !lb.renames.length) return lb ? lb.name : '';
    let cur = lb.renames[0].n;
    for (let i = 0; i < lb.renames.length; i++) {
      if (year + 0.001 >= lb.renames[i].t) cur = lb.renames[i].n;
    }
    return cur || lb.name;
  }

  function currentActiveYear() {
    if (S.mode === 'evolution') return S.evo.year;
    if (C && S.conData) {
      const ymd = C.daysToYmd(S.con.days);
      const yp = ymd.split('-').map(Number);
      return Math.min(2026.5, (yp[0] || 2026) + ((yp[1] || 11) - 1) / 12 + ((yp[2] || 15) / 365.25));
    }
    return 2026.5;
  }

  function renderLabels() {
    const host = $('labelLayer');
    const map = S.map;
    if (!host || !map || !S.styleReady) return;
    host.textContent = '';
    if (!S.toggles.labels) return;
    const z = map.getZoom();
    if (z < 11.4) return;
    const w = map.getContainer().clientWidth;
    const h = map.getContainer().clientHeight;
    const isMob = w <= 768;
    const dc = S.dispCoord;
    const activeY = currentActiveYear();
    const placed = [];

    const tryPlace = (name, lon, lat, cls) => {
      const pt = map.project(dc(lon, lat));
      if (pt.x < 10 || pt.x > w - 10 || pt.y < 10 || pt.y > h - 10) return;
      const bw = Math.max(38, name.length * (isMob ? 13 : 11) + (isMob ? 12 : 8));
      const bh = isMob ? 21 : 17;
      for (let i = 0; i < placed.length; i++) {
        const o = placed[i];
        if (Math.abs(pt.x - o[0]) < (bw + o[2]) * (isMob ? 0.56 : 0.52) && Math.abs(pt.y - o[1]) < bh) return;
      }
      placed.push([pt.x, pt.y, bw]);
      const el = document.createElement('div');
      el.className = 'tm-label ' + cls;
      el.textContent = name;
      el.style.left = pt.x.toFixed(1) + 'px';
      el.style.top = pt.y.toFixed(1) + 'px';
      host.appendChild(el);
    };

    if (S.mode === 'construction' && S.con.lastGeo && S.con.lastGeo.stPointFC) {
      const conNamesPlaced = new Set();
      for (const f of S.con.lastGeo.stPointFC.features) {
        const p = f.properties;
        const c = f.geometry && f.geometry.coordinates;
        if (!c || !p || !p.name || p.dimmed) continue;
        if (z < 12.2 && !p.changed && !S.focusLineId) continue;
        // stPointFC 坐标已通过 dc 投影，直接 project 避免双重 GCJ-02 偏移
        const pt = map.project(c);
        if (pt.x < 10 || pt.x > w - 10 || pt.y < 10 || pt.y > h - 10) continue;
        const bw = Math.max(36, p.name.length * 11 + 10);
        const bh = 18;
        let hit = false;
        for (let i = 0; i < placed.length; i++) {
          const o = placed[i];
          if (Math.abs(pt.x - o[0]) < (bw + o[2]) * 0.52 && Math.abs(pt.y - o[1]) < bh) { hit = true; break; }
        }
        if (hit) continue;
        placed.push([pt.x, pt.y, bw]);
        conNamesPlaced.add(p.name);
        const el = document.createElement('div');
        el.className = 'tm-label is-con' + (p.changed ? ' is-changed' : '');
        el.textContent = p.name;
        el.style.left = pt.x.toFixed(1) + 'px';
        el.style.top = pt.y.toFixed(1) + 'px';
        host.appendChild(el);
      }
      if (z >= 12.2 && S.labelsRaw && Array.isArray(S.labelsRaw.labels)) {
        for (const lb of S.labelsRaw.labels) {
          if (lb.kind === 'rail' && !S.toggles.rail) continue;
          if (lb.kind !== 'rail' && Number.isFinite(lb.ot) && lb.ot > activeY + 0.001) continue;
          const nm = resolveLabelName(lb, activeY);
          if (conNamesPlaced.has(nm) || conNamesPlaced.has(lb.name)) continue;
          tryPlace(nm, lb.lon, lb.lat, lb.kind === 'rail' ? 'is-rail' : '');
        }
      }
      return;
    }
    if (z >= 12.0 && S.labelsRaw && Array.isArray(S.labelsRaw.labels)) {
      for (const lb of S.labelsRaw.labels) {
        if (lb.kind === 'rail' && !S.toggles.rail) continue;
        if (lb.kind !== 'rail' && Number.isFinite(lb.ot) && lb.ot > activeY + 0.001) continue;
        tryPlace(resolveLabelName(lb, activeY), lb.lon, lb.lat, lb.kind === 'rail' ? 'is-rail' : '');
      }
    }
  }

  function renderSideList() {
    const host = $('sideList');
    if (!host) return;
    host.textContent = '';
    const q = S.searchQuery.trim().toLowerCase();

    if (S.mode === 'evolution') {
      const opened = S.lineIndex.filter((r) => r.stage === 'opened' && (!q || r.name.toLowerCase().includes(q)));
      const planned = S.lineIndex.filter((r) => r.stage !== 'opened' && (!q || r.name.toLowerCase().includes(q)));

      const renderGroup = (title, rows) => {
        if (!rows.length) return;
        const cap = document.createElement('div');
        cap.className = 'sec-cap';
        cap.innerHTML = `<span>${title}</span><span>${rows.length} 条</span>`;
        host.appendChild(cap);
        for (const r of rows) {
          const el = document.createElement('div');
          el.className = 'line-row' + (S.focusLineId === r.lid ? ' focused' : '');
          el.dataset.lid = r.lid;
          const sw = document.createElement('span');
          sw.className = 'lr-sw';
          sw.style.background = r.color;
          const nm = document.createElement('span');
          nm.className = 'lr-name';
          nm.textContent = r.name;
          const bg = document.createElement('span');
          bg.className = 'lr-badge ' + (r.hasPdf ? 'is-pdf' : 'is-fb');
          bg.textContent = r.hasPdf ? '真实配线' : '规划示意';
          const meta = document.createElement('span');
          meta.className = 'lr-meta';
          meta.textContent = Number.isFinite(r.officialKm) ? (V.formatKm(r.officialKm) + 'km') : (r.firstOpen || '');
          el.append(sw, nm, bg, meta);
          el.addEventListener('click', () => toggleFocusLine(r));
          host.appendChild(el);
        }
      };
      renderGroup('已开通运营线路', opened);
      renderGroup('在建与近期规划线路', planned);

      // 站名搜索快捷定位
      if (q && S.labelsRaw && Array.isArray(S.labelsRaw.labels)) {
        const hits = S.labelsRaw.labels.filter((l) => l.name.toLowerCase().includes(q)).slice(0, 16);
        if (hits.length) {
          const cap = document.createElement('div');
          cap.className = 'sec-cap';
          cap.innerHTML = `<span>车站与枢纽定位</span><span>${hits.length} 处</span>`;
          host.appendChild(cap);
          for (const lb of hits) {
            const el = document.createElement('div');
            el.className = 'line-row';
            el.innerHTML = `<span class="lr-badge">${lb.kind === 'rail' ? '国铁' : '车站'}</span><span class="lr-name">${lb.name}</span>`;
            el.addEventListener('click', () => {
              S.map.flyTo({ center: S.dispCoord(lb.lon, lb.lat), zoom: 15.2, duration: 750, essential: true });
            });
            host.appendChild(el);
          }
        }
      }
    } else if (S.conData && C) {
      const snapId = C.snapIdForDays(S.conData, S.con.days);
      const conSortKey = (ln) => {
        const catRank = ln.category === '市区地铁' ? 0 : (ln.category === '市域铁路' ? 1 : 2);
        const m = (ln.name || '').match(/^(\d+)/);
        return [catRank, m ? parseInt(m[1], 10) : 99, ln.name || ''];
      };
      const lines = (S.conData.lines || [])
        .filter((ln) => !q || (ln.name + ' ' + (ln.shortName || '')).toLowerCase().includes(q))
        .slice()
        .sort((a, b) => {
          const ka = conSortKey(a), kb = conSortKey(b);
          return ka[0] - kb[0] || ka[1] - kb[1] || ka[2].localeCompare(kb[2], 'zh');
        });
      const cap = document.createElement('div');
      cap.className = 'sec-cap';
      cap.innerHTML = `<span>在建与近期开通线路</span><span>${lines.length} 条</span>`;
      host.appendChild(cap);
      for (const ln of lines) {
        const st = C.computeLineStats(ln, snapId);
        const card = document.createElement('div');
        card.className = 'con-card' + (S.focusLineId === ln.id ? ' focused' : '');
        card.innerHTML = `
          <div class="cc-top">
            <span class="cc-bar" style="background:${ln.color || '#334155'}"></span>
            <span class="cc-title">${ln.name}</span>
            <span class="cc-open">${ln.plannedOpen || ''}</span>
          </div>
          <div class="cc-stat">
            <span>车站封顶 <b>${st.stCapped}/${st.stTotal}</b></span>
            <span>单线贯通 <b>${st.trackDone}/${st.trackTotal}</b></span>
          </div>
        `;
        card.addEventListener('click', () => {
          S.focusLineId = S.focusLineId === ln.id ? null : ln.id;
          renderSideList();
          renderConstructionFrame();
          if (S.focusLineId) {
            const bb = C.computeLineBounds(ln);
            if (bb) {
              const p0 = S.dispCoord(bb[0][0], bb[0][1]);
              const p1 = S.dispCoord(bb[1][0], bb[1][1]);
              S.map.fitBounds([p0, p1], { padding: getTrackmapFitPadding(), maxZoom: 13.5, duration: 750 });
            }
            showDetailCard(ln.name, [
              ['类别', ln.category || '—'],
              ['计划/实际开通', ln.plannedOpen || '—'],
              ['车站封顶', `${st.stCapped} / ${st.stTotal}`],
              ['区间单线贯通', `${st.trackDone} / ${st.trackTotal}`],
              ['进度摘要', ln.summary || '—'],
            ]);
          } else {
            $('detailCard').hidden = true;
          }
        });
        host.appendChild(card);
      }
    }
  }

  function getTrackmapFitPadding() {
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const isNarrow = vw <= 900;
    let left = 36, right = 36, top = 44, bottom = 48;
    const panel = $('panel');
    if (panel && !panel.classList.contains('collapsed')) {
      const r = panel.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        if (!isNarrow) left = Math.max(left, Math.round(r.right + 28));
        else top = Math.max(top, Math.round(r.bottom + 14));
      }
    }
    const hud = $('conTopHud');
    if (hud && !hud.hidden) {
      const r = hud.getBoundingClientRect();
      if (r.height > 0) top = Math.max(top, Math.round(r.bottom + 24));
    }
    const leg = $('legendCard');
    if (leg && !leg.hidden && getComputedStyle(leg).display !== 'none') {
      const r = leg.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && !isNarrow) right = Math.max(right, Math.round((vw - r.left) + 28));
    }
    const dock = S.mode === 'construction' ? $('conDock') : $('evoDock');
    if (dock && !dock.hidden) {
      const r = dock.getBoundingClientRect();
      if (r.height > 0) bottom = Math.max(bottom, Math.round((vh - r.top) + 26));
    }
    const maxH = Math.round(vw * 0.72);
    if (left + right > maxH) {
      const s = maxH / (left + right);
      left = Math.round(left * s);
      right = Math.round(right * s);
    }
    const maxV = Math.round(vh * 0.72);
    if (top + bottom > maxV) {
      const s = maxV / (top + bottom);
      top = Math.round(top * s);
      bottom = Math.round(bottom * s);
    }
    return { top, right, bottom, left };
  }

  function toggleFocusLine(rec) {
    if (S.focusLineId === rec.lid) {
      S.focusLineId = null;
      $('detailCard').hidden = true;
    } else {
      S.focusLineId = rec.lid;
      const bb = S.lineBbox.get(rec.lid);
      if (bb && S.map) {
        const p0 = S.dispCoord(bb[0], bb[1]);
        const p1 = S.dispCoord(bb[2], bb[3]);
        S.map.fitBounds([p0, p1], { padding: getTrackmapFitPadding(), maxZoom: 14.2, duration: 750 });
      }
      const rows = [
        ['轨道底图', rec.hasPdf ? `真实配线（${rec.pdfCount} 段）` + (rec.hasFallback ? `，另含规划示意 ${rec.fbCount} 段` : '') : `规划示意走向（${rec.fbCount} 段）`],
        ['线路里程', Number.isFinite(rec.officialKm) ? V.formatKm(rec.officialKm) + ' km' : '—'],
        ['首通 / 计划时间', rec.firstOpen || '—'],
      ];
      if (rec.kmNote) rows.push(['里程口径', rec.kmNote]);
      if (rec.summary) rows.push(['线路简介', rec.summary]);
      showDetailCard(rec.name, rows);
    }
    renderSideList();
    applyEvolutionFilters();
  }

  function showDetailCard(title, kvRows) {
    const el = $('detailCard');
    if (!el) return;
    el.hidden = false;
    el.textContent = '';
    const head = document.createElement('div');
    head.className = 'dc-head';
    const t = document.createElement('div');
    t.className = 'dc-title';
    t.textContent = title;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'dc-close';
    btn.textContent = '关闭 ✕';
    btn.addEventListener('click', () => {
      el.hidden = true;
      S.focusLineId = null;
      renderSideList();
      if (S.mode === 'evolution') applyEvolutionFilters();
      else renderConstructionFrame();
    });
    head.append(t, btn);
    el.appendChild(head);
    for (const [k, v] of kvRows) {
      const r = document.createElement('div');
      r.className = 'dc-kv';
      const ke = document.createElement('span'); ke.className = 'dc-k'; ke.textContent = k;
      const ve = document.createElement('span'); ve.className = 'dc-v'; ve.textContent = v;
      r.append(ke, ve);
      el.appendChild(r);
    }
  }

  function bindMapClicks() {
    const map = S.map;
    if (!map) return;
    map.on('click', (e) => {
      const layers = S.mode === 'construction'
        ? ['con-stations-poly', 'con-stations', 'con-iv-main', 'con-depots', 'rt-pdf-surf', 'rt-pdf-ug']
        : ['rt-pdf-surf', 'rt-pdf-ug', 'rt-fb'];
      const hits = map.queryRenderedFeatures(e.point, { layers: layers.filter((l) => map.getLayer(l)) });
      if (!hits.length) return;
      const f = hits[0];
      const p = f.properties || {};
      if (f.layer.id === 'con-stations-poly' || f.layer.id === 'con-stations') {
        const stg = C.getStationStageForType ? C.getStationStageForType(p.status, p.stationType) : C.getStationStage(p.status);
        const typeLbl = p.stationType === 'elevated' ? '高架站' : (p.stationType === 'shaft' ? '区间风井 / 工作井' : '地下车站');
        showDetailCard((p.lineName || '') + ' ' + (p.name || ''), [
          ['车站阶段', stg.label],
          ['车站类型', typeLbl],
          ['站台尺寸', p.geomSrc === 'pdf' ? `实测站台轮廓（长约 ${Math.round((p.halfLenM || 80) * 2)} 米）` : `按标准站体比例绘制（长约 ${Math.round((p.halfLenM || 90) * 2)} 米）`],
        ]);
      } else if (f.layer.id === 'con-iv-main') {
        const stg = C.getIntervalStage(p.status);
        const srcMap = {
          pdf_twin: '按真实双轨配线对齐',
          pdf_graph_twin: '按真实双轨配线衔接',
          pdf_single: '按真实单洞/高架轨道对齐',
          pdf_single_offset: '按真实轨道对齐并分离双线',
          pdf_graph_single: '按真实轨道配线衔接',
          pdf_graph_offset: '按真实轨道衔接并分离双线',
          aligned_fallback_twin: '按规划线位对齐并分离双线',
          aligned_fallback_single: '按规划线位对齐车站端点',
        };
        const rows = [
          ['线别 / 线位', p.trackLabel || '—'],
          ['区间阶段', stg.label + (p.status === 'boring' ? ` (${p.progressPct || 0}%)` : '')],
          ['隧道制式', (C.getBoreMeta(p.boreType) || {}).label || '—'],
          ['轨道绘制', srcMap[p.geomSrc] || '按真实轨道对齐'],
        ];
        if (p.tbmName) rows.push(['盾构机', p.tbmName]);
        showDetailCard((p.lineName || '') + ' ' + (p.name || ''), rows);
      } else if (f.layer.id === 'con-depots') {
        showDetailCard(p.name || '车辆基地', [
          ['当前阶段', p.statusLabel || '—'],
        ]);
      } else if (p.lid && p.lid !== 'national_rail') {
        const rec = S.lineIndex.find((x) => x.lid === (p.mainLid || p.lid));
        if (rec) toggleFocusLine(rec);
      }
    });
  }

  function setMode(mode) {
    stopAllPlayback();
    S.mode = mode;
    S.focusLineId = null;
    $('detailCard').hidden = true;
    $('btnModeEvo').classList.toggle('active', mode === 'evolution');
    $('btnModeCon').classList.toggle('active', mode === 'construction');
    $('evoDock').hidden = mode !== 'evolution';
    $('conDock').hidden = mode !== 'construction';
    if ($('conTopHud')) $('conTopHud').hidden = mode !== 'construction';
    if ($('detailCard')) $('detailCard').classList.toggle('below-hud', mode === 'construction');
    $('conLegendGrid').hidden = mode !== 'construction';
    if ($('togConStations')) $('togConStations').hidden = mode !== 'construction';
    if ($('togConIntervals')) $('togConIntervals').hidden = mode !== 'construction';
    if ($('togFallback')) $('togFallback').hidden = mode === 'construction';
    renderSideList();
    if (mode === 'evolution') applyEvolutionFilters();
    else renderConstructionFrame();
    renderLabels();
  }

  function stopAllPlayback() {
    if (S.evo.rafId) { cancelAnimationFrame(S.evo.rafId); S.evo.rafId = 0; }
    S.evo.playing = false;
    $('evoPlay').textContent = '▶ 播放';
    if (S.con.rafId) { cancelAnimationFrame(S.con.rafId); S.con.rafId = 0; }
    S.con.playing = false;
    $('conPlay').textContent = '▶ 播放演进';
  }

  function stepEvo(now) {
    if (!S.evo.playing) return;
    if (!S.evo.lastMs) S.evo.lastMs = now;
    const dt = Math.min(0.08, (now - S.evo.lastMs) / 1000);
    S.evo.lastMs = now;
    // 与 index.html 一致的恒定物理里程绘制速率：在开通批次内按 0.55 + km/5.2 秒匀速铺轨，空档年份平稳快进
    const batches = (S.labelsRaw && S.labelsRaw.timelineBatches) || [];
    let rate = 2.6;
    const y = S.evo.year;
    for (let i = 0; i < batches.length; i++) {
      const b = batches[i];
      if (y >= b.slotStart - 0.0005 && y < b.drawEndTime) {
        const targetSec = Math.max(1.2, Math.min(12.0, 0.55 + (b.totalKm || 5) / 5.2));
        rate = Math.max(0.001, (b.drawEndTime - b.slotStart) / targetSec);
        break;
      }
      if (y >= b.drawEndTime && y < b.dwellEndTime) {
        rate = Math.max(0.001, (b.dwellEndTime - b.drawEndTime) / 0.45);
        break;
      }
    }
    S.evo.year += dt * rate * S.evo.speed;
    if (S.evo.year >= 2033.6) {
      S.evo.year = 2033.6;
      applyEvolutionFilters();
      stopAllPlayback();
      return;
    }
    applyEvolutionFilters();
    renderLabels();
    S.evo.rafId = requestAnimationFrame(stepEvo);
  }

  function stepCon(now) {
    if (!S.con.playing) return;
    if (!S.con.lastMs) S.con.lastMs = now;
    const dt = Math.min(0.08, (now - S.con.lastMs) / 1000);
    S.con.lastMs = now;
    S.con.days = Math.min(S.con.maxDays, Math.round(S.con.days + dt * 55 * S.con.speed));
    renderConstructionFrame();
    if (S.con.days >= S.con.maxDays) {
      stopAllPlayback();
      return;
    }
    S.con.rafId = requestAnimationFrame(stepCon);
  }

  function wireUI() {
    $('btnModeEvo').addEventListener('click', () => setMode('evolution'));
    $('btnModeCon').addEventListener('click', () => setMode('construction'));

    $('searchInput').addEventListener('input', (e) => {
      S.searchQuery = e.target.value || '';
      renderSideList();
    });

    document.querySelectorAll('.hub-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        const parts = btn.dataset.hub.split(',').map(Number);
        if (parts.length === 3 && S.map) {
          S.map.flyTo({ center: S.dispCoord(parts[0], parts[1]), zoom: parts[2], duration: 850, essential: true });
        }
      });
    });

    const wireToggle = (id, key) => {
      $(id).addEventListener('click', () => {
        S.toggles[key] = !S.toggles[key];
        $(id).classList.toggle('on', S.toggles[key]);
        applyEvolutionFilters();
        renderLabels();
      });
    };
    wireToggle('togPdf', 'pdf');
    wireToggle('togPlat', 'plat');
    wireToggle('togFallback', 'fallback');
    wireToggle('togRail', 'rail');
    wireToggle('togUgDash', 'ugDash');
    if ($('togConStations')) wireToggle('togConStations', 'conStations');
    if ($('togConIntervals')) wireToggle('togConIntervals', 'conIntervals');
    wireToggle('togLabels', 'labels');

    // 底图菜单
    const bmBtn = $('btnBasemap');
    const bmMenu = $('basemapMenu');
    bmBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      bmMenu.classList.toggle('open');
    });
    document.addEventListener('click', () => bmMenu.classList.remove('open'));
    bmMenu.querySelectorAll('button').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        setBasemap(b.dataset.bm);
        bmMenu.classList.remove('open');
      });
    });

    $('btnReset').addEventListener('click', () => {
      S.focusLineId = null;
      $('detailCard').hidden = true;
      renderSideList();
      if (S.mode === 'evolution') applyEvolutionFilters();
      else renderConstructionFrame();
      S.map.flyTo({ center: S.dispCoord(121.4737, 31.2200), zoom: 10.6, duration: 750, essential: true });
    });

    $('panelToggle').addEventListener('click', () => {
      const collapsed = $('panel').classList.toggle('collapsed');
      $('panelToggle').classList.toggle('stowed', collapsed);
      $('panelToggle').textContent = collapsed ? '›' : '‹';
      $('evoDock').classList.toggle('panel-stowed', collapsed);
      $('conDock').classList.toggle('panel-stowed', collapsed);
      if ($('conTopHud')) $('conTopHud').classList.toggle('panel-stowed', collapsed);
    });

    $('legendToggle').addEventListener('click', () => {
      const c = $('legendCard').classList.toggle('collapsed');
      $('legendArrow').textContent = c ? '▸' : '▾';
    });

    // Evolution controls
    $('evoPlay').addEventListener('click', () => {
      if (S.evo.playing) {
        stopAllPlayback();
      } else {
        if (S.evo.year >= 2033.5) S.evo.year = 1990.0;
        S.evo.playing = true;
        S.evo.lastMs = 0;
        $('evoPlay').textContent = '⏸ 暂停';
        S.evo.rafId = requestAnimationFrame(stepEvo);
      }
    });
    $('evoReplay').addEventListener('click', () => {
      stopAllPlayback();
      S.evo.year = 1990.0;
      S.evo.playing = true;
      S.evo.lastMs = 0;
      $('evoPlay').textContent = '⏸ 暂停';
      applyEvolutionFilters();
      S.evo.rafId = requestAnimationFrame(stepEvo);
    });
    $('evoSlider').addEventListener('input', (e) => {
      stopAllPlayback();
      S.evo.year = parseFloat(e.target.value);
      applyEvolutionFilters();
      renderLabels();
    });
    $('evoSpeed').addEventListener('click', () => {
      const idx = (SPEEDS.indexOf(S.evo.speed) + 1) % SPEEDS.length;
      S.evo.speed = SPEEDS[idx];
      $('evoSpeed').textContent = S.evo.speed + '×';
    });
    $('evoShowBuild').addEventListener('click', () => {
      S.evo.showBuild = !S.evo.showBuild;
      $('evoShowBuild').classList.toggle('on', S.evo.showBuild);
      applyEvolutionFilters();
    });
    document.querySelectorAll('#evoEras .era-btn').forEach((b) => {
      b.addEventListener('click', () => {
        stopAllPlayback();
        S.evo.year = parseFloat(b.dataset.t);
        applyEvolutionFilters();
        renderLabels();
      });
    });

    // Construction controls
    $('conPlay').addEventListener('click', () => {
      if (S.con.playing) {
        stopAllPlayback();
      } else {
        if (S.con.days >= S.con.maxDays) S.con.days = S.con.minDays;
        S.con.playing = true;
        S.con.lastMs = 0;
        $('conPlay').textContent = '⏸ 暂停';
        S.con.rafId = requestAnimationFrame(stepCon);
      }
    });
    $('conSlider').addEventListener('input', (e) => {
      stopAllPlayback();
      S.con.days = parseInt(e.target.value, 10);
      renderConstructionFrame();
    });
    $('conSpeed').addEventListener('click', () => {
      const idx = (SPEEDS.indexOf(S.con.speed) + 1) % SPEEDS.length;
      S.con.speed = SPEEDS[idx];
      $('conSpeed').textContent = S.con.speed + '×';
    });
    $('conDiff').addEventListener('click', () => {
      S.con.showDiff = !S.con.showDiff;
      $('conDiff').classList.toggle('on', S.con.showDiff);
      renderConstructionFrame();
    });
    $('conPrev').addEventListener('click', () => {
      stopAllPlayback();
      const evs = S.con.events;
      for (let i = evs.length - 1; i >= 0; i--) {
        if (evs[i].days < S.con.days) {
          S.con.days = evs[i].days;
          renderConstructionFrame();
          if (evs[i].coord) S.map.easeTo({ center: S.dispCoord(evs[i].coord[0], evs[i].coord[1]), zoom: Math.max(S.map.getZoom(), 12.2), duration: 550 });
          return;
        }
      }
    });
    $('conNext').addEventListener('click', () => {
      stopAllPlayback();
      const evs = S.con.events;
      for (let i = 0; i < evs.length; i++) {
        if (evs[i].days > S.con.days) {
          S.con.days = evs[i].days;
          renderConstructionFrame();
          if (evs[i].coord) S.map.easeTo({ center: S.dispCoord(evs[i].coord[0], evs[i].coord[1]), zoom: Math.max(S.map.getZoom(), 12.2), duration: 550 });
          return;
        }
      }
    });
    // 移动端默认收起侧边栏与图例，优先展示清晰地图
    if (window.innerWidth <= 767) {
      $('panel').classList.add('collapsed');
      $('panelToggle').classList.add('stowed');
      $('panelToggle').textContent = '›';
      $('evoDock').classList.add('panel-stowed');
      $('conDock').classList.add('panel-stowed');
      if ($('conTopHud')) $('conTopHud').classList.add('panel-stowed');
      $('legendCard').classList.add('collapsed');
      $('legendArrow').textContent = '▸';
    }
  }

  async function init() {
    wireUI();
    buildMap();
    const [tracks, platforms, labels, tl, con, conGeom, prov, dist] = await Promise.all([
      fetchFirstJson(['net/real_tracks.geojson', 'docs/net/real_tracks.geojson', 'data/real_tracks.geojson']),
      fetchFirstJson(['net/real_platforms.geojson', 'docs/net/real_platforms.geojson', 'data/real_platforms.geojson']),
      fetchFirstJson(['net/real_labels.json', 'docs/net/real_labels.json', 'data/real_labels.json']),
      fetchFirstJson(['net/timeline.json', 'docs/net/timeline.json', 'data/timeline.json']),
      fetchFirstJson(['net/construction_progress.json', 'docs/net/construction_progress.json', 'data/construction_progress.json']),
      fetchFirstJson(['net/real_construction_geom.json', 'docs/net/real_construction_geom.json', 'data/real_construction_geom.json']),
      fetchFirstJson(['basemap/provinces-light.json', 'docs/basemap/provinces-light.json']),
      fetchFirstJson(['basemap/districts-wgs84.json', 'docs/basemap/districts-wgs84.json']),
    ]);
    S.tracksRaw = tracks;
    S.platformsRaw = platforms;
    S.labelsRaw = labels;
    S.timeline = tl;
    S.conData = con;
    S.conGeom = conGeom;
    S.provincesRaw = prov;
    S.districtsRaw = dist;

    if (labels && labels.calibration) {
      const cb = labels.calibration;
      $('calibSubtitle').textContent = `已加载 ${labels.counts.pdfTracks} 段真实轨道（定位精度约 ${cb.medianErrorM} 米）`;
    }
    if (con && C) {
      S.con.events = C.buildGlobalEventStream(con, 'all', null);
      if (S.con.events.length) {
        S.con.minDays = S.con.events[0].days;
        S.con.maxDays = Math.max(2523, S.con.events[S.con.events.length - 1].days);
        S.con.days = S.con.maxDays;
        $('conSlider').min = String(S.con.minDays);
        $('conSlider').max = String(S.con.maxDays);
        $('conSlider').value = String(S.con.days);
      }
    }
    buildLineDirectory();
    renderSideList();
    if (S.styleReady) {
      refreshAllSources();
      $('loadingBanner').hidden = true;
    }
  }

  init();
})();
