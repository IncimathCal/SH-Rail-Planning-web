/**
 * construction.js — 上海轨道交通在建与改造进度图 MapLibre GL 交互查看器
 */
(function () {
  'use strict';

  const C = window.ConstructionCore;
  if (!C) {
    console.error('ConstructionCore missing');
    return;
  }

  const $ = (id) => document.getElementById(id);

  // ---- 状态 ----
  const S = {
    data: null,
    existingLinesFC: null,
    districtsFC: null,
    provincesFC: null,
    snapId: '2026-11',
    curDays: C.parseDateToDays('2026-11-28', false),
    minDays: C.parseDateToDays('2022-01-01', false),
    maxDays: C.parseDateToDays('2026-11-28', false),
    diff: null,
    highlightDiff: false,
    playTimer: null,
    playRaf: 0,
    playLastTs: 0,
    playSpeedIdx: 2, // 默认：慢速 7天/秒（可切换按天推进 1天/秒、3天/秒 等）
    lastSmoothSpeedIdx: 2,
    lastListMonth: '',
    eventStream: [],
    eventStreamKey: '',
    activeTab: 'lines',
    categoryFilter: 'all',
    searchQuery: '',
    focusLineId: null,
    focusDepotId: null,
    selectedLineIds: new Set(),
    chartLineId: null,
    chartSnapId: null,
    chartDiff: false,
    basemapIdx: 0,
    layers: {
      intervals: true,
      stations: true,
      depots: true,
      renovations: true,
      existing: true,
    },
    map: null,
    mapReady: false,
    geo: null,
    labelNodes: [],
    labelByKey: new Map(),
    labelSig: '',
    labelRaf: 0,
    diffCache: new Map(),
    geoCache: new Map(),
    weiboArchive: null,
    weiboArchivePromise: null,
  };

  // ---- 新浪微博标准 7 位分块 base62 mid 编码（无需等归档加载即可直连 weibo.com） ----
  const WB_B62 = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  function b62Enc(num) {
    if (num === 0) return '0';
    let out = '';
    let n = num;
    while (n > 0) {
      out = WB_B62[n % 62] + out;
      n = Math.floor(n / 62);
    }
    return out;
  }
  function weiboIdToUrl(idstr, midHint) {
    const mid = midHint || (() => {
      const s = String(idstr || '').trim();
      if (!/^\d+$/.test(s)) return s;
      const parts = [];
      for (let i = s.length; i > 0; i -= 7) {
        const start = Math.max(0, i - 7);
        let enc = b62Enc(parseInt(s.slice(start, i), 10));
        if (start > 0) enc = enc.padStart(4, '0');
        parts.unshift(enc);
      }
      return parts.join('');
    })();
    return `https://weibo.com/7312394339/${mid}`;
  }

  async function loadWeiboArchive() {
    if (S.weiboArchive) return S.weiboArchive;
    if (!S.weiboArchivePromise) {
      S.weiboArchivePromise = fetchFirst([
        'net/jcy_weibo_archive.json',
        'data/jcy_weibo_archive.json',
        'docs/net/jcy_weibo_archive.json',
      ]).then((arch) => {
        S.weiboArchive = arch;
        return arch;
      }).catch((err) => {
        S.weiboArchivePromise = null;
        throw err;
      });
    }
    return S.weiboArchivePromise;
  }

  const BASEMAPS = [
    { id: 'blank', label: '白板区界', tiles: null, veil: 0 },
    { id: 'gaode-plain', label: '高德无字', tiles: ['https://webrd01.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&ltype=1&x={x}&y={y}&z={z}'], veil: 0.56 },
    { id: 'gaode', label: '高德标准', tiles: ['https://webrd01.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}'], veil: 0.52 },
    { id: 'gaode-sat', label: '高德卫星', tiles: ['https://webst01.is.autonavi.com/appmaptile?style=6&x={x}&y={y}&z={z}'], veil: 0.30 },
    { id: 'osm', label: 'OSM底图', tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'], veil: 0.55 },
  ];

  // ---- 数据加载（支持 docs/net 与 build/net / data 回退） ----
  async function fetchFirst(urls) {
    let lastErr;
    for (const u of urls) {
      try {
        const r = await fetch(u, { cache: 'no-cache' });
        if (r.ok) return await r.json();
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr || new Error('Failed to load ' + urls.join(', '));
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // ---- 地图初始化 ----
  function initMap() {
    const map = new maplibregl.Map({
      container: 'map',
      style: {
        version: 8,
        sources: {},
        layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#f4f6f9' } }],
      },
      center: [121.47, 31.20],
      zoom: 10.1,
      minZoom: 7.4,
      maxZoom: 16.5,
      fadeDuration: 0,
      attributionControl: false,
    });
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right');
    S.map = map;

    map.on('load', () => {
      S.mapReady = true;
      setupMapLayers();
      refreshAll();
    });

    map.on('movestart', () => { document.body.classList.add('is-moving'); });
    map.on('moveend', () => {
      document.body.classList.remove('is-moving');
      scheduleUpdateLabels();
    });
    map.on('move', scheduleUpdateLabels);
  }

  function scheduleUpdateLabels() {
    if (S.labelRaf) return;
    S.labelRaf = requestAnimationFrame(() => {
      S.labelRaf = 0;
      updateLabels();
    });
  }

  function setupMapLayers() {
    const map = S.map;

    // 1. 栅格底图遮罩层（具体栅格源在用户切换底图时按需懒加载，默认白板零额外瓦片源开销）
    map.addLayer({
      id: 'bm-veil',
      type: 'background',
      paint: { 'background-color': '#ffffff', 'background-opacity': 0 },
    });

    // 2. 省界 & 上海行政区划底图（提高 tolerance & 限 maxzoom 降低切片计算耗时）
    if (S.provincesFC) {
      map.addSource('provinces', { type: 'geojson', data: S.provincesFC, maxzoom: 13, tolerance: 0.75, buffer: 32 });
      map.addLayer({
        id: 'provinces-line',
        type: 'line',
        source: 'provinces',
        paint: { 'line-color': '#cbd5e1', 'line-width': 1.2 },
      });
    }
    if (S.districtsFC) {
      map.addSource('districts', { type: 'geojson', data: S.districtsFC, maxzoom: 14, tolerance: 0.6, buffer: 32 });
      map.addLayer({
        id: 'districts-fill',
        type: 'fill',
        source: 'districts',
        paint: { 'fill-color': '#ffffff', 'fill-opacity': 0.55 },
      });
      map.addLayer({
        id: 'districts-line',
        type: 'line',
        source: 'districts',
        paint: { 'line-color': '#cbd5e1', 'line-width': 1, 'line-dasharray': [3, 2] },
      });
    }

    // 3. 既有运营线灰底参考网络
    if (S.existingLinesFC) {
      map.addSource('existing-net', { type: 'geojson', data: S.existingLinesFC, maxzoom: 15, tolerance: 0.6, buffer: 64 });
      map.addLayer({
        id: 'existing-net-line',
        type: 'line',
        source: 'existing-net',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': '#cbd5e1',
          'line-width': ['interpolate', ['linear'], ['zoom'], 9, 1.2, 12, 2.6, 15, 4],
          'line-opacity': 0.85,
        },
      });
    }

    // 4. 空 GeoJSON 数据源（后续由 refreshAll 填充，限 maxzoom=15 避免高倍缩放过度切片）
    const emptyFC = { type: 'FeatureCollection', features: [] };
    ['iv-twin', 'iv-single', 'stations', 'depots', 'lead-tracks', 'reno-corridors', 'reno-points', 'tbm-heads'].forEach((id) => {
      map.addSource(id, { type: 'geojson', data: emptyFC, maxzoom: 15, tolerance: 0.5, buffer: 64 });
    });

    // 5. 既有线改造高亮廊道层
    map.addLayer({
      id: 'reno-corridor-glow',
      type: 'line',
      source: 'reno-corridors',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-width': ['interpolate', ['linear'], ['zoom'], 9, 4.5, 13, 8],
        'line-opacity': 0.25,
      },
    });
    map.addLayer({
      id: 'reno-corridor-dash',
      type: 'line',
      source: 'reno-corridors',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-width': ['interpolate', ['linear'], ['zoom'], 9, 1.8, 13, 3.2],
        'line-dasharray': [2.5, 2],
        'line-opacity': 0.85,
      },
    });

    // 6. 车辆基地出入线（虚线接轨）
    map.addLayer({
      id: 'depot-lead-casing',
      type: 'line',
      source: 'lead-tracks',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#0f172a',
        'line-width': ['interpolate', ['linear'], ['zoom'], 9, 3, 13, 5.5],
        'line-opacity': ['case', ['==', ['get', 'dimmed'], 1], 0.14, 0.8],
      },
    });
    map.addLayer({
      id: 'depot-lead-fill',
      type: 'line',
      source: 'lead-tracks',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-width': ['interpolate', ['linear'], ['zoom'], 9, 1.6, 13, 3.2],
        'line-dasharray': [2, 1.5],
        'line-opacity': ['case', ['==', ['get', 'dimmed'], 1], 0.14, 0.95],
      },
    });

    // 7. 单洞双线 / 高架 / 明挖区间层（居中宽轨 + 分类边线颜色）
    map.addLayer({
      id: 'iv-single-diff',
      type: 'line',
      source: 'iv-single',
      filter: ['==', ['get', 'changed'], 1],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#e11d48',
        'line-width': ['interpolate', ['linear'], ['zoom'], 9, 13, 13, 22],
        'line-opacity': ['case', ['==', ['get', 'dimmed'], 1], 0.06, 0.68],
      },
    });
    map.addLayer({
      id: 'iv-single-casing',
      type: 'line',
      source: 'iv-single',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': [
          'match', ['get', 'boreType'],
          'elevated', '#1D4ED8',
          'open_cut', '#92400E',
          '#0F172A',
        ],
        'line-width': ['interpolate', ['linear'], ['zoom'], 9, 6.2, 12, 10.5, 15, 14.5],
        'line-opacity': ['case', ['==', ['get', 'dimmed'], 1], 0.14, 0.96],
      },
    });
    map.addLayer({
      id: 'iv-single-fill',
      type: 'line',
      source: 'iv-single',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-width': ['interpolate', ['linear'], ['zoom'], 9, 3.4, 12, 6.4, 15, 9.6],
        'line-opacity': ['case', ['==', ['get', 'dimmed'], 1], 0.14, 1],
      },
    });
    // 单洞双线大盾构专属白色虚线中轴，一眼区分单洞双线与单洞单线！
    map.addLayer({
      id: 'iv-single-sbd-center',
      type: 'line',
      source: 'iv-single',
      filter: ['==', ['get', 'boreType'], 'single_bore_double'],
      layout: { 'line-cap': 'butt', 'line-join': 'round' },
      paint: {
        'line-color': '#ffffff',
        'line-width': ['interpolate', ['linear'], ['zoom'], 9, 1, 13, 1.8],
        'line-dasharray': [3, 3],
        'line-opacity': ['case', ['==', ['get', 'dimmed'], 1], 0.1, 0.95],
      },
    });

    // 8. 单洞单线（双隧道：上行/左线 offset -d，下行/右线 offset +d，独立进度着色！）
    const upOffset = ['interpolate', ['linear'], ['zoom'], 9, -1.8, 11, -2.7, 13, -3.8, 15, -5.2];
    const dnOffset = ['interpolate', ['linear'], ['zoom'], 9, 1.8, 11, 2.7, 13, 3.8, 15, 5.2];
    const twinCaseW = ['interpolate', ['linear'], ['zoom'], 9, 3.0, 11, 4.4, 13, 6.2, 15, 8.2];
    const twinFillW = ['interpolate', ['linear'], ['zoom'], 9, 1.6, 11, 2.5, 13, 3.8, 15, 5.4];

    // 变化高亮光晕（上行/下行独立高亮，聚焦时非聚焦线自动压暗！）
    map.addLayer({
      id: 'iv-twin-up-diff',
      type: 'line',
      source: 'iv-twin',
      filter: ['all', ['==', ['get', 'track'], 'up'], ['==', ['get', 'changed'], 1]],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#e11d48', 'line-width': ['interpolate', ['linear'], ['zoom'], 9, 8.2, 13, 13.5], 'line-offset': upOffset, 'line-opacity': ['case', ['==', ['get', 'dimmed'], 1], 0.05, 0.68] },
    });
    map.addLayer({
      id: 'iv-twin-down-diff',
      type: 'line',
      source: 'iv-twin',
      filter: ['all', ['==', ['get', 'track'], 'down'], ['==', ['get', 'changed'], 1]],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#e11d48', 'line-width': ['interpolate', ['linear'], ['zoom'], 9, 8.2, 13, 13.5], 'line-offset': dnOffset, 'line-opacity': ['case', ['==', ['get', 'dimmed'], 1], 0.05, 0.68] },
    });

    // 上行线（深色边 + 进度填色）
    map.addLayer({
      id: 'iv-twin-up-casing',
      type: 'line',
      source: 'iv-twin',
      filter: ['==', ['get', 'track'], 'up'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#0f172a',
        'line-width': twinCaseW,
        'line-offset': upOffset,
        'line-opacity': ['case', ['==', ['get', 'dimmed'], 1], 0.14, 0.92],
      },
    });
    map.addLayer({
      id: 'iv-twin-up-fill',
      type: 'line',
      source: 'iv-twin',
      filter: ['==', ['get', 'track'], 'up'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-width': twinFillW,
        'line-offset': upOffset,
        'line-opacity': ['case', ['==', ['get', 'dimmed'], 1], 0.14, 1],
      },
    });

    // 下行线（深色边 + 进度填色）
    map.addLayer({
      id: 'iv-twin-down-casing',
      type: 'line',
      source: 'iv-twin',
      filter: ['==', ['get', 'track'], 'down'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#0f172a',
        'line-width': twinCaseW,
        'line-offset': dnOffset,
        'line-opacity': ['case', ['==', ['get', 'dimmed'], 1], 0.14, 0.92],
      },
    });
    map.addLayer({
      id: 'iv-twin-down-fill',
      type: 'line',
      source: 'iv-twin',
      filter: ['==', ['get', 'track'], 'down'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-width': twinFillW,
        'line-offset': dnOffset,
        'line-opacity': ['case', ['==', ['get', 'dimmed'], 1], 0.14, 1],
      },
    });

    // 9. 车站 / 风井点位
    map.addLayer({
      id: 'stations-diff',
      type: 'circle',
      source: 'stations',
      filter: ['==', ['get', 'changed'], 1],
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 9, 9.5, 13, 15.5],
        'circle-color': '#e11d48',
        'circle-opacity': ['case', ['==', ['get', 'dimmed'], 1], 0.05, 0.56],
      },
    });
    map.addLayer({
      id: 'stations-circle',
      type: 'circle',
      source: 'stations',
      paint: {
        'circle-radius': [
          'interpolate', ['linear'], ['zoom'],
          9, ['case', ['==', ['get', 'isShaft'], 1], 2.5, 3.8],
          12, ['case', ['==', ['get', 'isShaft'], 1], 4.2, 6.2],
          15, ['case', ['==', ['get', 'isShaft'], 1], 6, 8.8],
        ],
        'circle-color': ['get', 'color'],
        'circle-stroke-color': ['get', 'stroke'],
        'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 9, 1.3, 13, 2.2],
        'circle-opacity': ['case', ['==', ['get', 'dimmed'], 1], 0.18, 1],
        'circle-stroke-opacity': ['case', ['==', ['get', 'dimmed'], 1], 0.18, 1],
      },
    });

    // 10. 车辆基地点位（大尺寸圆角方块风格：外圈深色+内填阶段色）
    map.addLayer({
      id: 'depots-diff',
      type: 'circle',
      source: 'depots',
      filter: ['==', ['get', 'changed'], 1],
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 9, 12, 13, 19],
        'circle-color': '#e11d48',
        'circle-opacity': ['case', ['==', ['get', 'dimmed'], 1], 0.05, 0.56],
      },
    });
    map.addLayer({
      id: 'depots-outer',
      type: 'circle',
      source: 'depots',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 9, 6.2, 12, 9.2, 15, 12],
        'circle-color': '#0f172a',
        'circle-stroke-color': '#ffffff',
        'circle-stroke-width': 1.8,
        'circle-opacity': ['case', ['==', ['get', 'dimmed'], 1], 0.18, 0.96],
      },
    });
    map.addLayer({
      id: 'depots-inner',
      type: 'circle',
      source: 'depots',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 9, 3.8, 12, 6.0, 15, 8.2],
        'circle-color': ['get', 'color'],
        'circle-opacity': ['case', ['==', ['get', 'dimmed'], 1], 0.18, 1],
      },
    });

    // 11. 既有线改造核心点位
    map.addLayer({
      id: 'reno-points-circle',
      type: 'circle',
      source: 'reno-points',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 9, 5, 13, 8],
        'circle-color': ['get', 'color'],
        'circle-stroke-color': '#ffffff',
        'circle-stroke-width': 2,
      },
    });

    // 12. 实时掘进中盾构机专属方向图标（盾构机身 + 齿状刀盘 + 掘进箭头，与圆形车站/基地彻底区分）
    function createTbmIconImage(mode) {
      const sz = 64;
      const cv = document.createElement('canvas');
      cv.width = sz;
      cv.height = sz;
      const ctx = cv.getContext('2d');
      const cx = sz / 2;
      const isShaft = mode === 'shaft_ready';

      // 1) 外圈高对比白色描边底影，保证在深色隧道边线和白底上同样清晰夺目
      ctx.save();
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(cx - 14, 18);
      ctx.quadraticCurveTo(cx, 3, cx + 14, 18);
      ctx.lineTo(cx + 14, 51);
      ctx.quadraticCurveTo(cx + 14, 57, cx + 8, 57);
      ctx.lineTo(cx - 8, 57);
      ctx.quadraticCurveTo(cx - 14, 57, cx - 14, 51);
      ctx.closePath();
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 7.5;
      ctx.stroke();

      // 2) 盾构圆柱主体渐变
      const bodyGrad = ctx.createLinearGradient(cx - 14, 18, cx + 14, 56);
      if (isShaft) {
        bodyGrad.addColorStop(0, '#1D4ED8');
        bodyGrad.addColorStop(0.5, '#3B82F6');
        bodyGrad.addColorStop(1, '#1E40AF');
      } else {
        bodyGrad.addColorStop(0, '#EA580C');
        bodyGrad.addColorStop(0.45, '#F59E0B');
        bodyGrad.addColorStop(1, '#D97706');
      }
      ctx.fillStyle = bodyGrad;
      ctx.fill();
      ctx.strokeStyle = '#0F172A';
      ctx.lineWidth = 3.2;
      ctx.stroke();

      // 3) 顶部深金属刀盘圆弧罩 + 锯齿状切削刀齿
      ctx.beginPath();
      ctx.moveTo(cx - 14, 21);
      ctx.quadraticCurveTo(cx, 5, cx + 14, 21);
      ctx.closePath();
      ctx.fillStyle = isShaft ? '#0F172A' : '#1E293B';
      ctx.fill();
      ctx.strokeStyle = '#0F172A';
      ctx.lineWidth = 2.4;
      ctx.stroke();

      // 刀盘前沿亮色滚刀齿（5颗）
      const toothAngles = [-0.88, -0.44, 0, 0.44, 0.88];
      for (const ang of toothAngles) {
        const tx = cx + Math.sin(ang) * 13.5;
        const ty = 20 - Math.cos(ang) * 12.2;
        ctx.beginPath();
        ctx.arc(tx, ty, 2.3, 0, Math.PI * 2);
        ctx.fillStyle = isShaft ? '#93C5FD' : '#FEF08A';
        ctx.fill();
        ctx.strokeStyle = '#0F172A';
        ctx.lineWidth = 1.1;
        ctx.stroke();
      }

      // 4) 尾部盾壳管片加强环
      ctx.strokeStyle = 'rgba(15,23,42,0.45)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(cx - 12, 47);
      ctx.lineTo(cx + 12, 47);
      ctx.moveTo(cx - 12, 52);
      ctx.lineTo(cx + 12, 52);
      ctx.stroke();

      // 5) 机身正中标识：掘进中绘制醒目白色方向双箭头，下井待始发绘制白色吊装十字/星标
      ctx.strokeStyle = '#FFFFFF';
      ctx.fillStyle = '#FFFFFF';
      ctx.lineWidth = 3.2;
      if (isShaft) {
        ctx.beginPath();
        ctx.moveTo(cx, 27); ctx.lineTo(cx, 41);
        ctx.moveTo(cx - 7, 34); ctx.lineTo(cx + 7, 34);
        ctx.stroke();
      } else {
        ctx.beginPath();
        ctx.moveTo(cx - 7.5, 33);
        ctx.lineTo(cx, 25.5);
        ctx.lineTo(cx + 7.5, 33);
        ctx.moveTo(cx - 7.5, 41.5);
        ctx.lineTo(cx, 34);
        ctx.lineTo(cx + 7.5, 41.5);
        ctx.stroke();
      }
      ctx.restore();
      return ctx.getImageData(0, 0, sz, sz);
    }

    if (!map.hasImage('tbm-icon-boring')) {
      map.addImage('tbm-icon-boring', createTbmIconImage('boring'), { pixelRatio: 2 });
    }
    if (!map.hasImage('tbm-icon-shaft')) {
      map.addImage('tbm-icon-shaft', createTbmIconImage('shaft_ready'), { pixelRatio: 2 });
    }

    map.addLayer({
      id: 'tbm-head-halo',
      type: 'circle',
      source: 'tbm-heads',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 9, 10, 13, 17],
        'circle-color': ['case', ['==', ['get', 'mode'], 'shaft_ready'], '#3B82F6', '#F97316'],
        'circle-opacity': ['case', ['==', ['get', 'dimmed'], 1], 0.06, 0.24],
      },
    });
    map.addLayer({
      id: 'tbm-head-icon',
      type: 'symbol',
      source: 'tbm-heads',
      layout: {
        'icon-image': ['case', ['==', ['get', 'mode'], 'shaft_ready'], 'tbm-icon-shaft', 'tbm-icon-boring'],
        'icon-size': ['interpolate', ['linear'], ['zoom'], 8.5, 0.58, 11, 0.80, 13.5, 1.06],
        'icon-rotate': ['coalesce', ['get', 'bearing'], 0],
        'icon-rotation-alignment': 'map',
        'icon-pitch-alignment': 'map',
        'icon-allow-overlap': true,
        'icon-ignore-placement': true,
      },
      paint: {
        'icon-opacity': ['case', ['==', ['get', 'dimmed'], 1], 0.16, 1],
      },
    });

    // ---- 地图点击与悬停交互 ----
    const interactiveLayers = [
      'tbm-head-icon', 'depots-outer', 'stations-circle', 'reno-points-circle',
      'iv-twin-up-fill', 'iv-twin-down-fill', 'iv-single-fill', 'reno-corridor-dash',
    ];
    for (const lid of interactiveLayers) {
      map.on('mouseenter', lid, () => { map.getCanvas().style.cursor = 'pointer'; });
      map.on('mouseleave', lid, () => { map.getCanvas().style.cursor = ''; });
    }

    map.on('click', (e) => {
      const feats = map.queryRenderedFeatures(e.point, { layers: interactiveLayers });
      if (!feats.length) {
        $('detailCard').hidden = true;
        if (S.focusDepotId) {
          S.focusDepotId = null;
          refreshAll();
        }
        return;
      }
      const p = feats[0].properties;
      if (p.kind === 'tbm_head') showIntervalDetail(p.lineId, p.ivId);
      else if (p.kind === 'station') showStationDetail(p.lineId, p.id);
      else if (p.kind === 'interval') showIntervalDetail(p.lineId, p.id);
      else if (p.kind === 'depot') focusDepot(p.id, false);
      else if (p.kind === 'renovation') showRenovationDetail(p.id);
    });

    applyBasemap();
    applyLayerVisibility();
  }

  function applyBasemap() {
    if (!S.mapReady) return;
    const map = S.map;
    const bm = BASEMAPS[S.basemapIdx];
    if (bm.tiles && !map.getSource('bm-' + bm.id)) {
      map.addSource('bm-' + bm.id, { type: 'raster', tiles: bm.tiles, tileSize: 256, maxzoom: 18 });
      map.addLayer({ id: 'bm-layer-' + bm.id, type: 'raster', source: 'bm-' + bm.id, layout: { visibility: 'visible' } }, 'bm-veil');
    }
    for (const item of BASEMAPS) {
      if (!item.tiles) continue;
      if (map.getLayer('bm-layer-' + item.id)) {
        map.setLayoutProperty('bm-layer-' + item.id, 'visibility', item.id === bm.id ? 'visible' : 'none');
      }
    }
    map.setPaintProperty('bm-veil', 'background-opacity', bm.veil);
    if (map.getLayer('districts-fill')) {
      map.setPaintProperty('districts-fill', 'fill-opacity', bm.id === 'blank' ? 0.55 : 0.0);
    }
    $('btnBasemap').textContent = '底图：' + bm.label;
  }

  function applyLayerVisibility() {
    if (!S.mapReady) return;
    const map = S.map;
    const vis = (b) => (b ? 'visible' : 'none');
    const setV = (ids, b) => ids.forEach((id) => { if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', vis(b)); });

    const showDiff = !!S.highlightDiff;
    setV(['iv-twin-up-casing', 'iv-twin-up-fill', 'iv-twin-down-casing', 'iv-twin-down-fill',
          'iv-single-casing', 'iv-single-fill', 'iv-single-sbd-center', 'tbm-head-halo', 'tbm-head-icon'], S.layers.intervals);
    setV(['iv-twin-up-diff', 'iv-twin-down-diff', 'iv-single-diff'], S.layers.intervals && showDiff);
    setV(['stations-circle'], S.layers.stations);
    setV(['stations-diff'], S.layers.stations && showDiff);
    setV(['depots-outer', 'depots-inner', 'depot-lead-casing', 'depot-lead-fill'], S.layers.depots);
    setV(['depots-diff'], S.layers.depots && showDiff);
    setV(['reno-corridor-glow', 'reno-corridor-dash', 'reno-points-circle'], S.layers.renovations);
    setV(['existing-net-line'], S.layers.existing);
    updateLabels();
  }

  // ---- HTML 标签层（DOM 节点复用 + 视口经纬度裁剪 + 脏检查，避免切快照重建与无谓样式写入） ----
  function rebuildLabels() {
    if (!S.geo) return;
    const layer = $('labelLayer');
    const tbmCount = (S.geo.tbmHeadsFC && S.geo.tbmHeadsFC.features.length) || 0;
    const sig = `${S.categoryFilter}|${S.focusLineId || ''}|${getSelectedKey()}|${S.geo.stationsFC.features.length}|${S.geo.depotsFC.features.length}|${tbmCount}`;
    const reuse = (sig === S.labelSig && S.labelNodes.length > 0 && tbmCount === 0);

    if (!reuse) {
      const frag = document.createDocumentFragment();
      layer.textContent = '';
      S.labelNodes = [];
      S.labelByKey.clear();

      const addNode = (key, coord, text, cls, minZoom, kind) => {
        const el = document.createElement('div');
        el.className = 'c-label ' + cls;
        el.textContent = text;
        el.style.display = 'none';
        frag.appendChild(el);
        const item = { key, el, lon: coord[0], lat: coord[1], coord, minZoom, kind, cls, vis: false, tx: -99999, ty: -99999 };
        S.labelNodes.push(item);
        S.labelByKey.set(key, item);
      };

      for (const f of S.geo.depotsFC.features) {
        const p = f.properties;
        addNode('dp:' + p.id, f.geometry.coordinates, p.name.replace(/（.*?）/g, ''),
          'is-depot' + (p.dimmed ? ' is-dim' : '') + (p.changed ? ' is-changed' : ''),
          9.4, 'depot');
      }
      for (const f of S.geo.renoPointsFC.features) {
        const p = f.properties;
        addNode('rn:' + p.id, f.geometry.coordinates, p.shortLabel,
          'is-reno' + (p.changed ? ' is-changed' : ''),
          10.2, 'reno');
      }
      for (const f of S.geo.stationsFC.features) {
        const p = f.properties;
        const isHi = (S.focusLineId && S.focusLineId === p.lineId) || S.selectedLineIds.has(p.lineId);
        const minZ = isHi ? (p.isShaft ? 11.2 : 9.2) : (p.isShaft ? 12.6 : 11.2);
        addNode('st:' + p.id, f.geometry.coordinates, p.name.replace(/（.*?）/g, ''),
          (p.isShaft ? 'is-shaft' : '') + (p.dimmed ? ' is-dim' : '') + (p.changed ? ' is-changed' : ''),
          minZ, 'station');
      }
      for (const f of (S.geo.tbmHeadsFC && S.geo.tbmHeadsFC.features) || []) {
        const p = f.properties;
        const isHi = (S.focusLineId && S.focusLineId === p.lineId) || S.selectedLineIds.has(p.lineId);
        const minZ = isHi ? 9.2 : (p.tbmName ? 10.6 : 12.2);
        addNode('tbm:' + p.id, f.geometry.coordinates, p.label,
          'is-tbm' + (p.mode === 'shaft_ready' ? ' is-ready' : '') + (p.dimmed ? ' is-dim' : ''),
          minZ, 'tbm');
      }
      layer.appendChild(frag);
      S.labelSig = sig;
    } else {
      // 快照/高亮切换时直接原地更新 className，零 DOM 重建！
      const syncCls = (key, cls) => {
        const it = S.labelByKey.get(key);
        if (it && it.cls !== cls) {
          it.cls = cls;
          it.el.className = 'c-label ' + cls;
        }
      };
      for (const f of S.geo.depotsFC.features) {
        const p = f.properties;
        syncCls('dp:' + p.id, 'is-depot' + (p.dimmed ? ' is-dim' : '') + (p.changed ? ' is-changed' : ''));
      }
      for (const f of S.geo.renoPointsFC.features) {
        const p = f.properties;
        syncCls('rn:' + p.id, 'is-reno' + (p.changed ? ' is-changed' : ''));
      }
      for (const f of S.geo.stationsFC.features) {
        const p = f.properties;
        syncCls('st:' + p.id, (p.isShaft ? 'is-shaft' : '') + (p.dimmed ? ' is-dim' : '') + (p.changed ? ' is-changed' : ''));
      }
    }
    updateLabels();
  }

  function updateLabels() {
    if (!S.mapReady || !S.labelNodes.length) return;
    const map = S.map;
    const z = map.getZoom();
    const b = map.getBounds();
    const west = b.getWest() - 0.03;
    const east = b.getEast() + 0.03;
    const south = b.getSouth() - 0.02;
    const north = b.getNorth() + 0.02;
    const w = map.getContainer().clientWidth;
    const h = map.getContainer().clientHeight;
    const isMob = w <= 768;
    const padX = isMob ? 6 : 4;
    const padY = isMob ? 5 : 3;
    const showDepot = S.layers.depots;
    const showReno = S.layers.renovations;
    const showSt = S.layers.stations;

    const cands = [];
    for (let i = 0; i < S.labelNodes.length; i++) {
      const item = S.labelNodes[i];
      let allow = z >= item.minZoom;
      if (allow) {
        if (item.kind === 'depot') allow = showDepot;
        else if (item.kind === 'reno') allow = showReno;
        else if (item.kind === 'tbm') allow = S.layers.intervals;
        else allow = showSt;
      }
      if (allow && (item.lon < west || item.lon > east || item.lat < south || item.lat > north)) {
        allow = false;
      }
      if (!allow) {
        if (item.vis) {
          item.el.style.display = 'none';
          item.vis = false;
        }
        continue;
      }
      const pt = map.project(item.coord);
      if (pt.x < -80 || pt.x > w + 80 || pt.y < -40 || pt.y > h + 40) {
        if (item.vis) {
          item.el.style.display = 'none';
          item.vis = false;
        }
        continue;
      }
      const isDim = item.el.classList.contains('is-dimmed');
      const isChanged = item.el.classList.contains('is-changed');
      let prio = item.kind === 'tbm' ? 1000 : (item.kind === 'depot' ? 850 : (item.kind === 'reno' ? 650 : 400));
      if (isChanged) prio += 180;
      if (isDim) prio -= 500;
      cands.push({ item, pt, prio, idx: i });
    }
    cands.sort((a, b) => (b.prio - a.prio) || (a.idx - b.idx));

    const placed = [];
    for (let ci = 0; ci < cands.length; ci++) {
      const { item, pt } = cands[ci];
      const txt = item.el.textContent || '';
      const fs = item.kind === 'tbm' ? 10.5 : (item.kind === 'depot' ? 11.5 : 11);
      let units = 0;
      for (let k = 0; k < txt.length; k++) units += txt.charCodeAt(k) > 255 ? 1.05 : 0.62;
      const bw = Math.max(30, units * fs + 12);
      const bh = item.kind === 'tbm' ? 17 : 19;
      const dy = item.kind === 'depot' ? -14 : (item.kind === 'reno' ? -13 : -9);
      const nx = Math.round(pt.x);
      const ny = Math.round(pt.y + dy);
      const x0 = nx - bw * 0.5 - padX;
      const x1 = nx + bw * 0.5 + padX;
      const y1 = ny + padY;
      const y0 = ny - bh - padY;

      let hit = false;
      for (let pi = 0; pi < placed.length; pi++) {
        const b = placed[pi];
        if (x0 < b[2] && x1 > b[0] && y0 < b[3] && y1 > b[1]) { hit = true; break; }
      }
      if (hit) {
        if (item.vis) {
          item.el.style.display = 'none';
          item.vis = false;
        }
        continue;
      }
      placed.push([x0, y0, x1, y1]);
      if (!item.vis) {
        item.el.style.display = '';
        item.vis = true;
      }
      if (nx !== item.tx || ny !== item.ty) {
        item.tx = nx;
        item.ty = ny;
        item.el.style.transform = `translate3d(${nx}px,${ny}px,0) translate(-50%,-100%)`;
      }
    }
  }

  // ---- 刷新全页数据与渲染（连续日期事件时间线 + 多线勾选分线演进 + 顶端里程与节点看板） ----
  function getSelectedKey() {
    return S.selectedLineIds.size ? Array.from(S.selectedLineIds).sort().join(',') : '';
  }

  function ensureEventStream() {
    const key = `${S.categoryFilter}|${S.focusLineId || ''}|${getSelectedKey()}`;
    if (S.eventStreamKey !== key) {
      S.eventStream = C.buildGlobalEventStream(S.data, S.categoryFilter, S.focusLineId, S.selectedLineIds);
      S.eventStreamKey = key;
    }
  }

  function refreshAll(lightFrame) {
    if (!S.data) return;
    S.curDays = Math.max(S.minDays, Math.min(S.maxDays, Math.round(S.curDays)));
    S.snapId = C.snapIdForDays(S.data, S.curDays);
    ensureEventStream();

    const prevSnap = C.getPrevSnapshotId(S.data, S.snapId);
    const diffKey = `${prevSnap || ''}|${S.snapId}`;
    let diff = S.diffCache.get(diffKey);
    if (!diff) {
      diff = C.computeSnapshotDiff(S.data, prevSnap, S.snapId);
      S.diffCache.set(diffKey, diff);
    }
    S.diff = diff;

    const geo = C.buildMapGeoJSONAtDate(S.data, S.curDays, {
      focusLineId: S.focusLineId,
      focusDepotId: S.focusDepotId,
      categoryFilter: S.categoryFilter,
      selectedLineIds: S.selectedLineIds,
      diff: S.diff,
      highlightDiff: S.highlightDiff,
    });
    S.geo = geo;

    if (S.mapReady) {
      S.map.getSource('iv-twin').setData(S.geo.twinFC);
      S.map.getSource('iv-single').setData(S.geo.singleFC);
      S.map.getSource('stations').setData(S.geo.stationsFC);
      S.map.getSource('depots').setData(S.geo.depotsFC);
      S.map.getSource('lead-tracks').setData(S.geo.leadTracksFC);
      S.map.getSource('reno-corridors').setData(S.geo.renoCorridorsFC);
      S.map.getSource('reno-points').setData(S.geo.renoPointsFC);
      S.map.getSource('tbm-heads').setData(S.geo.tbmHeadsFC);
      applyLayerVisibility();
      rebuildLabels();
    }

    renderTopHud();
    renderSelBar();
    renderSnapDock();
    const curMonth = geo.dateYmd.slice(0, 7);
    if (!lightFrame || curMonth !== S.lastListMonth) {
      S.lastListMonth = curMonth;
      renderTabContent();
    }
    if (S.focusLineId) renderStripDrawer(S.focusLineId);
  }

  // ---- 顶端当前在建里程统计与线路关键节点看板 ----
  function renderTopHud() {
    if (!S.data || !$('topHud')) return;
    const hud = C.computeTopHudAtDays(S.data, S.curDays, {
      categoryFilter: S.categoryFilter,
      selectedLineIds: S.selectedLineIds,
      focusLineId: S.focusLineId,
    });
    const scopeEl = $('hudScope');
    scopeEl.textContent = hud.scopeLabel;
    scopeEl.classList.toggle('is-multi', S.selectedLineIds.size > 0);
    $('hudTotalKm').textContent = hud.totalKm.toFixed(1);

    if ($('hudShKm')) {
      $('hudShKm').textContent = hud.shanghaiKm.toFixed(1);
      $('hudShPill').classList.toggle('is-zero', hud.shanghaiKm <= 0);
      $('hudShPill').title = `上海市内在建 ${hud.shanghaiKm.toFixed(1)}km（市区地铁 ${hud.byCat['市区地铁'].toFixed(1)}km + 市域铁路 ${hud.byCat['市域铁路'].toFixed(1)}km）`;
    }
    if ($('hudOutKm')) {
      $('hudOutKm').textContent = hud.outsideKm.toFixed(1);
      $('hudOutPill').classList.toggle('is-zero', hud.outsideKm <= 0);
      $('hudOutPill').title = `上海市外在建 ${hud.outsideKm.toFixed(1)}km（环沪城际 ${hud.byCat['环沪城际'].toFixed(1)}km）`;
    }
    if ($('hudTbmCount')) {
      $('hudTbmCount').textContent = String(hud.shieldBoring);
      $('hudTbmPill').classList.toggle('is-zero', hud.shieldBoring <= 0);
      const extraNonShield = hud.nonShieldBoring > 0 ? `；另含高架架梁/明挖施工 ${hud.nonShieldBoring} 处` : '';
      $('hudTbmPill').title = `正在掘进的盾构区间 ${hud.shieldBoring} 条（单洞单线 ${hud.shieldBoringTwin} 条、单洞双线大盾构 ${hud.shieldBoringSingleBore} 条；上海市内 ${hud.shieldBoringShanghai} 条、市外 ${hud.shieldBoringOutside} 条${extraNonShield}）`;
    }

    const catPills = [];
    if (hud.byCat['市区地铁'] > 0) catPills.push(`<span class="hud-cat-pill">地铁 <b>${hud.byCat['市区地铁'].toFixed(1)}</b>km</span>`);
    if (hud.byCat['市域铁路'] > 0) catPills.push(`<span class="hud-cat-pill">市域 <b>${hud.byCat['市域铁路'].toFixed(1)}</b>km</span>`);
    if (hud.partialLines.length > 0) {
      const tip = hud.partialLines.map((p) => `${p.shortName} ${p.km}/${p.fullKm}km`).join('；');
      catPills.push(`<span class="hud-cat-pill is-partial" title="按已开工分段统计：${esc(tip)}">含 ${hud.partialLines.length} 条部分段开工</span>`);
    }
    if (hud.openedLineCount > 0) {
      catPills.push(`<span class="hud-cat-pill is-opened" title="已开通线路里程自动移出当前在建统计">已通车 ${hud.openedLineCount}条 (${hud.openedKm.toFixed(1)}km 已移出)</span>`);
    }
    $('hudCats').innerHTML = catPills.join('');

    const msBox = $('hudMilestones');
    if (hud.focusedMilestones.length > 0) {
      msBox.innerHTML = hud.focusedMilestones.map((lm) => {
        const kmTxt = lm.isOpened
          ? '已开通'
          : (!lm.started ? '未开工' : (lm.isPartial ? `${lm.km}/${lm.fullKm}km` : `${lm.km}km`));
        const pills = lm.items.map((it) => {
          const isOpenDone = it.k === 'open' && it.done;
          const cls = isOpenDone
            ? 'ms-pill is-open-done'
            : (it.isRecent ? 'ms-pill recent' : (it.done ? 'ms-pill done' : 'ms-pill'));
          const mark = it.done ? '✓' : '○';
          const dtTxt = it.done
            ? (it.date || '')
            : (it.eta ? it.eta : '');
          const tip = `${lm.shortName} ${it.label}${it.date ? ' ' + it.date : ''}${it.note ? ' ' + it.note : (it.eta ? ' ' + it.eta : '')}`;
          if (it.done && it.days != null) {
            return `<button type="button" class="${cls}" data-ms-line="${esc(lm.lineId)}" data-ms-days="${it.days}" title="${esc(tip)}">${mark} ${esc(it.label)}${dtTxt ? ` <span class="ms-dt">${esc(dtTxt)}</span>` : ''}</button>`;
          }
          return `<span class="${cls}" title="${esc(tip)}">${mark} ${esc(it.label)}${dtTxt ? ` <span class="ms-dt">${esc(dtTxt)}</span>` : ''}</span>`;
        }).join('');
        return `<div class="hud-ms-row">
          <button type="button" class="hud-ms-line" data-hud-focus="${esc(lm.lineId)}" title="点击聚焦 ${esc(lm.name)}">
            <span class="hud-ms-dot" style="background:${esc(lm.color)}"></span>
            <span>${esc(lm.shortName)}</span>
            <span class="hud-ms-km">${esc(kmTxt)}</span>
          </button>
          <div class="hud-ms-chain">${pills}</div>
        </div>`;
      }).join('');
    } else if (hud.recentMilestones.length > 0) {
      const chips = hud.recentMilestones.map((m) => {
        const tagCls = m.k === 'open' ? 'hud-recent-tag is-open' : (m.k === 'tender' ? 'hud-recent-tag is-tender' : 'hud-recent-tag');
        return `<button type="button" class="hud-recent-chip" data-ms-line="${esc(m.lineId)}" data-ms-days="${m.days}" title="${esc(m.date)} ${esc(m.shortName)} ${esc(m.note || m.label)}">
          <span class="hud-ms-dot" style="background:${esc(m.color)}"></span>
          <b>${esc(m.shortName)}</b>
          <span class="${tagCls}">${esc(m.label)}</span>
          <span class="ms-dt">${esc(m.date)}</span>
        </button>`;
      }).join('');
      msBox.innerHTML = `<div class="hud-recent-strip"><span class="hud-recent-lbl">近期关键节点</span>${chips}</div>`;
    } else {
      msBox.innerHTML = '<div class="hud-recent-strip"><span class="hud-recent-lbl">截至当前暂无已达成的线路关键节点</span></div>';
    }

    msBox.querySelectorAll('[data-ms-days]').forEach((btn) => {
      btn.addEventListener('click', () => {
        stopPlay();
        const lid = btn.dataset.msLine;
        const d = parseInt(btn.dataset.msDays, 10);
        if (!isNaN(d)) S.curDays = Math.max(S.minDays, Math.min(S.maxDays, d));
        if (lid && !S.selectedLineIds.size) focusLine(lid);
        else refreshAll(false);
        if (lid) showLineEventsDetail(lid);
      });
    });
    msBox.querySelectorAll('[data-hud-focus]').forEach((btn) => {
      btn.addEventListener('click', () => focusLine(btn.dataset.hudFocus));
    });
  }

  // ---- 左侧多线勾选分线演进控制 ----
  function renderSelBar() {
    const bar = $('selBar');
    if (!bar) return;
    const cnt = S.selectedLineIds.size;
    bar.hidden = cnt === 0;
    if (cnt > 0) {
      $('selCountText').textContent = `分线演进：已勾选 ${cnt} 条线路`;
    }
  }

  function toggleSelectLine(lineId) {
    if (!lineId) return;
    if (S.selectedLineIds.has(lineId)) {
      S.selectedLineIds.delete(lineId);
    } else {
      S.selectedLineIds.add(lineId);
    }
    if (S.focusLineId && S.selectedLineIds.size > 0 && !S.selectedLineIds.has(S.focusLineId)) {
      S.focusLineId = null;
      $('stripDrawer').hidden = true;
    }
    refreshAll(false);
    if (S.selectedLineIds.size > 0) fitSelectedLinesBounds();
  }

  // 动态测算四边可见面板占据区域，确保聚焦线路/基地的起终点绝不被左侧栏、顶栏、右图例或底部抽屉遮挡
  function getMapFitPadding() {
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const isNarrow = vw <= 900;
    let left = 36, right = 36, top = 40, bottom = 48;

    const panel = $('panel');
    if (panel && !panel.classList.contains('collapsed')) {
      const r = panel.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        if (!isNarrow) left = Math.max(left, Math.round(r.right + 28));
        else top = Math.max(top, Math.round(r.bottom + 16));
      }
    }
    const hud = $('topHud');
    if (hud && !hud.hidden) {
      const r = hud.getBoundingClientRect();
      if (r.height > 0 && r.bottom < vh * 0.55) top = Math.max(top, Math.round(r.bottom + 24));
    }
    const leg = $('legendCard');
    if (leg && !leg.hidden && getComputedStyle(leg).display !== 'none') {
      const r = leg.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        if (!isNarrow) right = Math.max(right, Math.round((vw - r.left) + 28));
      }
    }
    const strip = $('stripDrawer');
    if (strip && !strip.hidden) {
      const r = strip.getBoundingClientRect();
      if (r.height > 0) bottom = Math.max(bottom, Math.round((vh - r.top) + 26));
    }
    const dock = $('snapDock');
    if (dock && !dock.hidden) {
      const r = dock.getBoundingClientRect();
      if (r.height > 0) bottom = Math.max(bottom, Math.round((vh - r.top) + 26));
    }

    const maxH = Math.round(vw * 0.72);
    if (left + right > maxH) {
      const scale = maxH / (left + right);
      left = Math.round(left * scale);
      right = Math.round(right * scale);
    }
    const maxV = Math.round(vh * 0.72);
    if (top + bottom > maxV) {
      const scale = maxV / (top + bottom);
      top = Math.round(top * scale);
      bottom = Math.round(bottom * scale);
    }
    return { top, right, bottom, left };
  }

  function fitSelectedLinesBounds() {
    if (!S.mapReady || !S.selectedLineIds.size) return;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const ln of S.data.lines || []) {
      if (!S.selectedLineIds.has(ln.id)) continue;
      const b = C.computeLineBounds(ln, S.data.depots);
      if (!b) continue;
      if (b[0][0] < minX) minX = b[0][0];
      if (b[0][1] < minY) minY = b[0][1];
      if (b[1][0] > maxX) maxX = b[1][0];
      if (b[1][1] > maxY) maxY = b[1][1];
    }
    if (isFinite(minX)) {
      S.map.fitBounds([[minX, minY], [maxX, maxY]], {
        padding: getMapFitPadding(),
        maxZoom: 12.6,
        duration: 650,
      });
    }
  }

  function getSelectedStartDays() {
    if (!S.selectedLineIds.size) return S.minDays;
    ensureEventStream();
    if (S.eventStream && S.eventStream.length) {
      return Math.max(S.minDays, Math.min(S.maxDays - 30, S.eventStream[0].days - 7));
    }
    return S.minDays;
  }

  function playSelectedFromStart() {
    stopPlay();
    S.curDays = getSelectedStartDays();
    refreshAll(false);
    fitSelectedLinesBounds();
    togglePlay();
  }

  // ---- 底部连续事件时间线演进栏、KPI 与实时工程事件滚动条 ----
  const YEAR_TICKS = [
    { label: '2022', date: '2022-06-28' },
    { label: '2023', date: '2023-06-28' },
    { label: '2024', date: '2024-06-28' },
    { label: '2025', date: '2025-06-28' },
    { label: '2026', date: '2026-06-28' },
    { label: '最新', date: '2026-11-28' },
  ];

  function jumpToEvent(ev, fly) {
    if (!ev) return;
    stopPlay();
    S.curDays = Math.max(S.minDays, Math.min(S.maxDays, ev.days));
    refreshAll(false);
    if (fly && ev.coord && S.mapReady) {
      S.map.flyTo({ center: ev.coord, zoom: Math.max(S.map.getZoom(), 12.2), duration: 600 });
    }
    if (ev.kind === 'station') showStationDetail(ev.lineId, ev.featureId);
    else if (ev.kind === 'interval') showIntervalDetail(ev.lineId, ev.featureId);
    else if (ev.kind === 'line') showLineEventsDetail(ev.lineId);
  }

  function renderSnapDock() {
    const slider = $('timeSlider');
    if (slider) {
      slider.min = String(S.minDays);
      slider.max = String(S.maxDays);
      slider.value = String(S.curDays);
    }
    const badge = $('curDateBadge');
    if (badge) badge.textContent = C.daysToDisplay(S.curDays);

    const yrWrap = $('yearTicks');
    if (yrWrap && !yrWrap.dataset.inited) {
      yrWrap.dataset.inited = '1';
      yrWrap.innerHTML = YEAR_TICKS.map((t) =>
        `<button type="button" class="yr-tick" data-date="${esc(t.date)}">${esc(t.label)}</button>`
      ).join('');
      yrWrap.querySelectorAll('.yr-tick').forEach((btn) => {
        btn.addEventListener('click', () => {
          stopPlay();
          S.curDays = C.parseDateToDays(btn.dataset.date, false);
          refreshAll(false);
        });
      });
    }
    if (yrWrap) {
      const curY = C.daysToYmd(S.curDays).slice(0, 4);
      const isLatest = S.curDays >= S.maxDays - 2;
      yrWrap.querySelectorAll('.yr-tick').forEach((btn) => {
        const isBtnLatest = btn.textContent === '最新';
        btn.classList.toggle('active', isBtnLatest ? isLatest : (!isLatest && btn.textContent === curY));
      });
    }

    const kpi = (S.geo && S.geo.kpi) || C.computeNetworkKPIs(S.data, S.snapId, S.categoryFilter);
    $('kpiBar').innerHTML = `
      <span>在建 <b>${kpi.lineCount}</b>条${kpi.completedLineCount ? ` / 已通车 <b>${kpi.completedLineCount}</b>条` : ''}</span>
      <span>车站封顶 <b>${kpi.stCapped}/${kpi.stTotal}</b> (${kpi.stPct}%)</span>
      <span>单线贯通 <b>${kpi.trackDone}/${kpi.trackTotal}</b> (${kpi.trackPct}%)</span>
      <span>掘进中盾构 <b>${kpi.activeTbmCount || 0}</b>台</span>
      <span>车辆基地 <b>${kpi.depotDone}/${kpi.depotTotal}</b></span>
    `;

    // 实时工程事件滚动条：聚焦当前日期前后最贴近的 4 条精确事件
    const ticker = $('eventTicker');
    const stream = S.eventStream || [];
    if (ticker) {
      if (!stream.length) {
        ticker.innerHTML = '<span style="font-size:11px;color:#64748b">当前筛选范围暂无工程事件</span>';
      } else {
        // 找到 <= curDays 的最后一条索引
        let idx = 0;
        for (let i = 0; i < stream.length; i++) {
          if (stream[i].days <= S.curDays) idx = i;
          else break;
        }
        const start = Math.max(0, idx - 2);
        const end = Math.min(stream.length, start + 4);
        const slice = stream.slice(start, end);
        ticker.innerHTML = slice.map((ev, k) => {
          const near = Math.abs(ev.days - S.curDays) <= 21;
          return `<button type="button" class="tk-chip${near ? ' is-active' : ''}" data-ev-idx="${start + k}" title="${esc(ev.date)} ${esc(ev.lineName)} ${esc(ev.title)}">
            <span class="tk-dot" style="background:${esc(ev.lineColor)}"></span>
            <span class="tk-date">${esc(ev.date)}</span>
            <span class="tk-badge">${esc(ev.badge)}</span>
            <span>${esc(ev.lineName)} ${esc(ev.title)}</span>
          </button>`;
        }).join('');
        ticker.querySelectorAll('.tk-chip').forEach((chip) => {
          chip.addEventListener('click', () => {
            const ev = stream[parseInt(chip.dataset.evIdx, 10)];
            jumpToEvent(ev, true);
          });
        });
      }
    }

    const curSnap = (S.data.snapshots || []).find((s) => s.id === S.snapId);
    $('snapNoteText').textContent = `时间线事件流：共 ${stream.length} 条记录（拖动滑块或点击事件定位并查看 @J_C_Y114 微博）`;
    const diffEl = $('diffSummaryText');
    if (S.diff && S.diff.prevSnapId) {
      if (S.highlightDiff) {
        diffEl.textContent = `本期变化高亮 ${S.diff.prevSnapId} → ${S.snapId}：已突出 ${S.diff.stations.size} 座车站、${S.diff.intervals.size} 处区间，其余工点已淡化`;
        diffEl.classList.add('is-diff-on');
      } else {
        diffEl.textContent = `对照 ${S.diff.prevSnapId} → ${S.snapId}：车站进展 ${S.diff.stations.size} 座，区间进展 ${S.diff.intervals.size} 处`;
        diffEl.classList.remove('is-diff-on');
      }
    } else {
      diffEl.textContent = curSnap ? curSnap.note : '';
      diffEl.classList.remove('is-diff-on');
    }
    $('btnDiffToggle').classList.toggle('on', S.highlightDiff);
  }

  // ---- 左侧 4 选项卡内容 ----
  function renderTabContent() {
    const box = $('tabContent');
    const q = S.searchQuery.trim().toLowerCase();

    if (S.activeTab === 'lines') {
      const startedLines = S.data.lines.filter((ln) => {
        const isChecked = S.selectedLineIds.has(ln.id);
        if (!isChecked && !C.isLineStartedAtDays(ln, S.data, S.curDays)) return false;
        if (S.categoryFilter !== 'all' && ln.category !== S.categoryFilter) return false;
        if (!q) return true;
        return ln.name.toLowerCase().includes(q)
          || ln.stations.some((st) => st.name.toLowerCase().includes(q))
          || (ln.latestMilestone || '').toLowerCase().includes(q);
      });
      if (!startedLines.length) {
        box.innerHTML = '<div style="padding:20px;text-align:center;color:#64748b">当前时间点下无已开工匹配线路</div>';
        return;
      }
      const activeList = startedLines.filter((ln) => !C.isLineOpenedAtDays(ln, S.data, S.curDays));
      const openedList = startedLines.filter((ln) => C.isLineOpenedAtDays(ln, S.data, S.curDays));

      const renderCard = (ln, isOpened) => {
        const st = C.computeLineStats(ln, S.snapId);
        const kmInfo = C.computeLineActiveKmAtDays(ln, S.data, S.curDays);
        const isSel = S.selectedLineIds.has(ln.id);
        const openTxt = (ln.expectedOpen && ln.expectedOpen[S.snapId]) || '';
        const diffCnt = ln.stations.filter(x => S.diff && S.diff.stations.has(x.id)).length
          + ln.intervals.filter(x => S.diff && S.diff.intervals.has(x.id)).length;
        const boringPct = st.trackTotal ? Math.round((st.trackBoring / st.trackTotal) * 100) : 0;
        const activeStPct = st.stTotal ? Math.round((st.stActive / st.stTotal) * 100) : 0;
        const kmTag = isOpened
          ? `${ln.lengthKm}km (已开通)`
          : (!kmInfo.started ? `未开工 ${ln.lengthKm}km` : (kmInfo.isPartial ? `在建 ${kmInfo.km}/${ln.lengthKm}km` : `${ln.lengthKm}km`));
        return `
          <div class="line-card${S.focusLineId === ln.id ? ' focused' : ''}${isSel ? ' selected' : ''}" data-line-id="${esc(ln.id)}">
            <div class="lc-top">
              <label class="lc-check-wrap" title="勾选加入分线进度演进（可多选）">
                <input type="checkbox" class="lc-check" data-sel-line="${esc(ln.id)}"${isSel ? ' checked' : ''}>
              </label>
              <span class="lc-swatch" style="background:${esc(ln.color)}"></span>
              <div class="lc-name">${esc(ln.name)}</div>
              ${isOpened
                ? `<span class="lc-opened-badge">已开通 ${esc(ln.openedDate || '')}</span>`
                : `<span class="lc-open">预计 ${esc(openTxt)}</span>`}
            </div>
            ${isOpened ? '' : `
            <div class="lc-bars">
              <div class="lc-bar-item">
                <div class="lc-bar-row"><span>车站/风井封顶</span><b>${st.stCapped}/${st.stTotal}</b></div>
                <div class="mini-track">
                  <div class="mini-fill-done" style="width:${st.stPct}%"></div>
                  <div class="mini-fill-work" style="width:${activeStPct}%"></div>
                </div>
              </div>
              <div class="lc-bar-item">
                <div class="lc-bar-row"><span>单线隧道贯通</span><b>${st.trackDone}/${st.trackTotal}</b></div>
                <div class="mini-track">
                  <div class="mini-fill-done" style="width:${st.trackPct}%"></div>
                  <div class="mini-fill-work" style="width:${boringPct}%"></div>
                </div>
              </div>
            </div>`}
            <div class="lc-badges">
              <span class="tag">${esc(ln.category)}</span>
              <span class="tag"${kmInfo.isPartial ? ' style="border-color:#f59e0b;color:#b45309;background:#fffbeb"' : ''}>${esc(kmTag)}</span>
              <span class="tag">${ln.speedKmh}km/h</span>
              ${st.singleBoreCount ? `<span class="tag is-sbd">含单洞双线×${st.singleBoreCount}</span>` : ''}
              ${st.elevatedCount ? `<span class="tag">高架×${st.elevatedCount}</span>` : ''}
              ${diffCnt ? `<span class="tag is-diff">本期推进 +${diffCnt}</span>` : ''}
              <button type="button" class="lc-chart-btn" data-chart-line="${esc(ln.id)}">进度图 / JPG</button>
            </div>
            <div class="lc-note">${esc(ln.latestMilestone)}</div>
          </div>`;
      };

      let html = activeList.map((ln) => renderCard(ln, false)).join('');
      if (openedList.length) {
        html += `<div class="lc-divider"><span>历史在建已开通线路（切早年可见施工进度，已开通不再计入在建里程）</span><span>${openedList.length} 条</span></div>`;
        html += openedList.map((ln) => renderCard(ln, true)).join('');
      }
      box.innerHTML = html;

      box.querySelectorAll('.lc-check').forEach((chk) => {
        chk.addEventListener('click', (e) => e.stopPropagation());
        chk.addEventListener('change', (e) => {
          e.stopPropagation();
          toggleSelectLine(chk.dataset.selLine);
        });
      });
      box.querySelectorAll('.lc-check-wrap').forEach((lbl) => {
        lbl.addEventListener('click', (e) => e.stopPropagation());
      });
      box.querySelectorAll('.line-card').forEach((card) => {
        card.addEventListener('click', (e) => {
          const chartBtn = e.target.closest('.lc-chart-btn');
          if (chartBtn) {
            e.stopPropagation();
            openLineChartModal(chartBtn.dataset.chartLine);
            return;
          }
          focusLine(card.dataset.lineId);
        });
      });
    } else if (S.activeTab === 'depots') {
      const startedLineIds = new Set(S.data.lines.filter((ln) => C.isLineStartedAt(ln, S.snapId)).map((ln) => ln.id));
      const list = S.data.depots.filter((dp) => {
        const dpStarted = C.getStationStage(dp.history[S.snapId]).rank >= C.STATION_STAGES.site_prep.rank;
        if (!dpStarted && !(dp.lineIds || []).some((id) => startedLineIds.has(id))) return false;
        if (!q) return true;
        return dp.name.toLowerCase().includes(q) || dp.lineLabel.toLowerCase().includes(q) || dp.area.toLowerCase().includes(q);
      });
      box.innerHTML = list.map((dp) => {
        const code = dp.history[S.snapId];
        const meta = C.getStationStage(code);
        const changed = S.diff && S.diff.depots.has(dp.id);
        return `
          <div class="item-card" data-depot-id="${esc(dp.id)}">
            <div class="ic-head">
              <div class="ic-title">${esc(dp.name)}</div>
              <span class="stage-pill" style="background:${meta.color};color:${meta.textColor}">${esc(meta.label)}</span>
            </div>
            <div class="ic-meta">${esc(dp.lineLabel)} / 接轨：${esc(dp.connectStation)}${changed ? ' <b style="color:#be123c">本期推进</b>' : ''}</div>
            <div class="ic-desc">${esc(dp.note)}</div>
          </div>`;
      }).join('');
      box.querySelectorAll('.item-card').forEach((el) => {
        el.addEventListener('click', () => {
          focusDepot(el.dataset.depotId, true);
        });
      });
    } else if (S.activeTab === 'vehicles') {
      const list = S.data.rollingStock.filter((rs) => {
        if (!q) return true;
        return rs.lineName.toLowerCase().includes(q) || (rs.manufacturer || '').toLowerCase().includes(q) || (rs.spec || '').toLowerCase().includes(q);
      });
      box.innerHTML = list.map((rs) => {
        const h = rs.history[S.snapId];
        const stMeta = C.VEHICLE_STAGES[h.stage] || C.VEHICLE_STAGES.planned;
        const pct = h.total ? Math.round((h.delivered / h.total) * 100) : 0;
        const changed = S.diff && S.diff.rollingStock.has(rs.id);
        return `
          <div class="item-card" data-rs-line="${esc(rs.lineId)}">
            <div class="ic-head">
              <div class="ic-title">${esc(rs.lineName)}</div>
              <span class="stage-pill" style="background:${stMeta.color};color:#fff;border-color:transparent">${esc(stMeta.label)}</span>
            </div>
            <div class="ic-meta">${esc(rs.spec)} / <b>${rs.qty}列</b> / 厂商：${esc(rs.manufacturer)}${rs.unitPriceWan ? `（${rs.unitPriceWan}万/节）` : ''}</div>
            <div class="rs-bar-wrap">
              <div class="lc-bar-row"><span>${esc(h.label)}</span>${changed ? '<b style="color:#be123c">本期更新</b>' : `<b>${pct}%</b>`}</div>
              <div class="rs-bar"><div class="rs-bar-fill" style="width:${Math.max(pct, h.stage === 'manufacturing' ? 22 : h.stage === 'awarded' ? 12 : h.stage === 'bidding' ? 6 : 0)}%;background:${stMeta.color}"></div></div>
            </div>
            ${rs.note ? `<div class="ic-desc">${esc(rs.note)}</div>` : ''}
          </div>`;
      }).join('');
      box.querySelectorAll('.item-card').forEach((el) => {
        el.addEventListener('click', () => {
          const lid = el.dataset.rsLine;
          if (S.data.lines.some((l) => l.id === lid)) focusLine(lid);
          else if (S.data.renovations.some((r) => r.id === lid)) showRenovationDetail(lid, true);
        });
      });
    } else if (S.activeTab === 'renovations') {
      const list = S.data.renovations.filter((rn) => {
        if (!q) return true;
        return rn.name.toLowerCase().includes(q) || rn.lineName.toLowerCase().includes(q) || rn.renoType.toLowerCase().includes(q);
      });
      box.innerHTML = list.map((rn) => {
        const h = rn.history[S.snapId];
        const meta = C.RENO_STAGES[h.stage] || C.RENO_STAGES.in_progress;
        const changed = S.diff && S.diff.renovations.has(rn.id);
        return `
          <div class="item-card" data-reno-id="${esc(rn.id)}">
            <div class="ic-head">
              <div class="ic-title"><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${esc(rn.color)};margin-right:5px"></span>${esc(rn.name)}</div>
              <span class="stage-pill" style="background:${meta.color};color:#fff;border-color:transparent">${esc(meta.label)}</span>
            </div>
            <div class="ic-meta">${esc(rn.renoType)} / 节点：${esc(rn.focusStation)}${changed ? ' <b style="color:#be123c">本期更新</b>' : ''}</div>
            <div class="ic-desc">${esc(h.summary)}</div>
          </div>`;
      }).join('');
      box.querySelectorAll('.item-card').forEach((el) => {
        el.addEventListener('click', () => showRenovationDetail(el.dataset.renoId, true));
      });
    }
  }

  // ---- 聚焦线路 & 车辆基地（互斥高亮，点击基地自动清除线路聚焦） ----
  function focusLine(lineId) {
    if (S.focusLineId === lineId) {
      clearFocus();
      return;
    }
    S.focusDepotId = null;
    S.focusLineId = lineId;
    const ln = S.data.lines.find((l) => l.id === lineId);
    if (!ln) return;
    refreshAll();
    const bounds = C.computeLineBounds(ln, S.data.depots);
    if (bounds && S.mapReady) {
      const pad = getMapFitPadding();
      S.map.fitBounds(bounds, { padding: pad, maxZoom: 13.5, duration: 750 });
    }
  }

  function focusDepot(dpId, fly) {
    const dp = S.data && S.data.depots.find((x) => x.id === dpId);
    if (!dp) return;
    S.focusLineId = null;
    S.focusDepotId = dp.id;
    $('stripDrawer').hidden = true;
    refreshAll();
    if (fly !== false && S.mapReady) {
      const pad = getMapFitPadding();
      S.map.flyTo({
        center: dp.coord,
        zoom: 13.8,
        offset: [(pad.left - pad.right) / 2, (pad.top - pad.bottom) / 2],
        duration: 700,
      });
    }
    showDepotDetail(dp.id);
  }

  function clearFocus() {
    S.focusLineId = null;
    S.focusDepotId = null;
    $('stripDrawer').hidden = true;
    $('detailCard').hidden = true;
    refreshAll();
  }

  function renderStripDrawer(lineId) {
    const ln = S.data.lines.find((l) => l.id === lineId);
    const drawer = $('stripDrawer');
    if (!ln || !C.isLineStartedAtDays(ln, S.data, S.curDays)) {
      drawer.hidden = true;
      return;
    }
    drawer.hidden = false;
    const stStats = C.computeLineStats(ln, S.snapId);
    const openTxt = (ln.expectedOpen && ln.expectedOpen[S.snapId]) || '';

    // 构建车站-区间交替线性进度图（支持盾构掘进动态定向填满 + 仅车站开工的无区间虚线占位）
    let stripHtml = '';
    for (let i = 0; i < ln.stations.length; i++) {
      const st = ln.stations[i];
      const code = C.evaluateStationAtDays(st, S.data, S.curDays);
      const meta = C.getStationStageForType ? C.getStationStageForType(code, st.stationType) : C.getStationStage(code);
      const changed = S.highlightDiff && S.diff && S.diff.stations.has(st.id);
      const cls = [
        'str-node',
        st.stationType === 'elevated' ? 'is-elev' : '',
        st.stationType === 'shaft' ? 'is-shaft' : '',
        changed ? 'is-changed' : '',
      ].filter(Boolean).join(' ');
      stripHtml += `
        <div class="${cls}" data-st-id="${esc(st.id)}" style="background:${meta.color};color:${meta.textColor}">
          <div class="str-node-name">${esc(st.name.replace(/（.*?）/g, ''))}</div>
          <div class="str-node-st">${esc(meta.short)}</div>
        </div>`;

      if (i < ln.stations.length - 1) {
        const iv = C.findIntervalBetween(ln, i, i + 1);
        if (!iv) {
          stripHtml += '<div class="str-gap"><i></i><span>未开工</span></div>';
          continue;
        }
        const ivDiff = S.highlightDiff && S.diff && S.diff.intervalTracks.get(iv.id);
        const trackBg = (trState, reverseDir) => {
          if (trState.status === 'boring' && trState.progress > 0 && trState.progress < 1) {
            const pct = Math.round(trState.progress * 100);
            const deg = reverseDir ? '270deg' : '90deg';
            return `linear-gradient(${deg}, #FACC15 0%, #FACC15 ${pct}%, #F1F5F9 ${pct}%, #F1F5F9 100%)`;
          }
          return C.getIntervalStage(trState.status).color;
        };
        if (iv.boreType === 'twin') {
          const upS = C.evaluateTrackAtDays(iv, 'up', S.data, S.curDays);
          const dnS = C.evaluateTrackAtDays(iv, 'down', S.data, S.curDays);
          const upPct = upS.status === 'boring' ? ` ${Math.round(upS.progress * 100)}%` : '';
          const dnPct = dnS.status === 'boring' ? ` ${Math.round(dnS.progress * 100)}%` : '';
          stripHtml += `
            <div class="str-iv" data-iv-id="${esc(iv.id)}" title="${esc(iv.name)}（上行:${C.getIntervalStage(upS.status).label}${upPct} / 下行:${C.getIntervalStage(dnS.status).label}${dnPct}）">
              <div class="str-track${ivDiff && ivDiff.upChanged ? ' is-changed' : ''}" style="background:${trackBg(upS, false)}"></div>
              <div class="str-track${ivDiff && ivDiff.downChanged ? ' is-changed' : ''}" style="background:${trackBg(dnS, true)}"></div>
            </div>`;
        } else {
          const stS = C.evaluateTrackAtDays(iv, 'up', S.data, S.curDays);
          const pctTxt = stS.status === 'boring' ? ` ${Math.round(stS.progress * 100)}%` : '';
          const bCls = iv.boreType === 'single_bore_double' ? 'is-sbd' : (iv.boreType === 'elevated' ? 'is-elev' : 'is-oc');
          stripHtml += `
            <div class="str-iv" data-iv-id="${esc(iv.id)}" title="${esc(iv.name)}（${C.getBoreMeta(iv.boreType).label}：${C.getIntervalStage(stS.status).label}${pctTxt}）">
              <div class="str-track ${bCls}${ivDiff ? ' is-changed' : ''}" style="background:${trackBg(stS, false)}"></div>
            </div>`;
        }
      }
    }

    // 关联车辆基地 & 运营筹备 & 维基补充
    const relDepots = S.data.depots.filter((d) => (d.lineIds || []).includes(ln.id));
    const ops = ln.opsPrep && ln.opsPrep[S.snapId];
    let subHtml = `
      <span><b>总投资：</b>${esc(ln.investment)}</span>
      <span><b>配车：</b>${esc(ln.trainSpec)}</span>
      <span><b>进度：</b>车站封顶 ${stStats.stCapped}/${stStats.stTotal}，单线贯通 ${stStats.trackDone}/${stStats.trackTotal}（掘进 ${stStats.trackBoring}）</span>
    `;
    if (relDepots.length) {
      subHtml += relDepots.map((d) => {
        const dm = C.getStationStage(d.history[S.snapId]);
        return `<span class="ops-chip" style="cursor:pointer" data-jump-depot="${esc(d.id)}">基地：<b>${esc(d.name)}</b>（${esc(dm.label)}）</span>`;
      }).join('');
    }
    if (ops) {
      subHtml += Object.entries(ops).map(([k, v]) => `<span class="ops-chip">${esc(k)}：<b>${esc(v)}</b></span>`).join('');
    }

    drawer.innerHTML = `
      <div class="str-head">
        <span style="display:inline-block;width:12px;height:12px;border-radius:3px;background:${esc(ln.color)}"></span>
        <div class="str-title">${esc(ln.name)}（${esc(S.snapId)} 快照）</div>
        <div class="str-meta">预计开通：${esc(openTxt)}（点击车站或区间定位）</div>
        <button type="button" class="str-close" id="btnLineTimeline">线路微博动态</button>
        <button type="button" class="str-export-btn" id="btnOpenJcyChart">生成 JCY 进度图 / 导出 JPG</button>
        <button type="button" class="str-close" id="btnCloseStrip">退出聚焦 ✕</button>
      </div>
      <div class="str-scroll">${stripHtml}</div>
      <div class="str-sub-tabs">${subHtml}</div>
    `;

    $('btnLineTimeline').addEventListener('click', () => showLineEventsDetail(ln.id));
    $('btnOpenJcyChart').addEventListener('click', () => openLineChartModal(ln.id));
    $('btnCloseStrip').addEventListener('click', clearFocus);
    drawer.querySelectorAll('.str-node').forEach((el) => {
      el.addEventListener('click', () => {
        const st = ln.stations.find((x) => x.id === el.dataset.stId);
        if (st) {
          S.map.flyTo({ center: st.coord, zoom: 13.8, duration: 550 });
          showStationDetail(ln.id, st.id);
        }
      });
    });
    drawer.querySelectorAll('.str-iv').forEach((el) => {
      el.addEventListener('click', () => {
        const iv = ln.intervals.find((x) => x.id === el.dataset.ivId);
        if (iv) {
          const mid = iv.coords[Math.floor(iv.coords.length / 2)];
          S.map.flyTo({ center: mid, zoom: 13.4, duration: 550 });
          showIntervalDetail(ln.id, iv.id);
        }
      });
    });
    drawer.querySelectorAll('[data-jump-depot]').forEach((el) => {
      el.addEventListener('click', () => {
        focusDepot(el.dataset.jumpDepot, true);
      });
    });
  }

  // ---- 右侧详情浮卡：按实际进场/开工与微博日期演进的时间线视图（取代机械重复空白快照） ----
  function renderTimelineHtml(tl) {
    if (!tl || !tl.entries || !tl.entries.length) {
      return '<div class="tl-empty">截至当前尚未实质性开工，暂无进场施工记录。</div>';
    }
    const header = tl.firstStartDate
      ? `<div class="tl-head-meta"><span>首次进场/动态：<b>${esc(tl.firstStartDate)}</b></span><span>共 ${tl.entries.length} 条演进节点</span></div>`
      : '';
    const nodes = tl.entries.map((e, idx) => {
      const isWb = e.entryType === 'weibo' && e.weiboId;
      const wbUrl = isWb ? weiboIdToUrl(e.weiboId) : '';
      return `
        <div class="tl-node">
          <span class="tl-dot" style="background:${esc(e.color || '#2563eb')}"></span>
          <div class="tl-top">
            <span class="tl-date">${esc(e.date)}</span>
            <span class="tl-badge${isWb ? ' is-wb' : ''}">${esc(e.badge)}</span>
          </div>
          ${e.title ? `<div class="tl-title">${esc(e.title)}</div>` : ''}
          ${isWb ? `
            <div class="tl-wb-actions">
              <button type="button" class="tl-wb-btn" data-wb-expand="${esc(e.weiboId)}" data-wb-slot="wbSlot_${idx}">展开微博原文</button>
              <a class="tl-wb-link" href="${esc(wbUrl)}" target="_blank" rel="noopener noreferrer">原微博 ↗</a>
            </div>
            <div class="tl-wb-box" id="wbSlot_${idx}" hidden></div>
          ` : ''}
        </div>`;
    }).join('');
    return `${header}<div class="tl-flow">${nodes}</div>`;
  }

  function bindWeiboExpandButtons(container) {
    container.querySelectorAll('[data-wb-expand]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const wid = btn.dataset.wbExpand;
        const slot = document.getElementById(btn.dataset.wbSlot);
        if (!slot) return;
        if (!slot.hidden) {
          slot.hidden = true;
          btn.textContent = '展开微博原文';
          return;
        }
        slot.hidden = false;
        if (slot.dataset.loaded) {
          btn.textContent = '收起微博原文';
          return;
        }
        slot.textContent = '正在加载 @J_C_Y114 微博归档...';
        try {
          const arch = await loadWeiboArchive();
          const rec = arch && arch.posts && arch.posts[wid];
          if (rec) {
            const [mid, dt, txt] = rec;
            const url = weiboIdToUrl(wid, mid);
            slot.innerHTML = `<div style="margin-bottom:4px;font-family:var(--font-ui);font-size:10.5px;color:#475569"><b>@J_C_Y114</b> 发布于 ${esc(dt)} / <a href="${esc(url)}" target="_blank" rel="noopener noreferrer" style="color:#1d4ed8">打开微博原帖 ↗</a></div>${esc(txt)}`;
          } else {
            slot.textContent = '未在归档中检索到该条微博原文。';
          }
          slot.dataset.loaded = '1';
          btn.textContent = '收起微博原文';
        } catch (err) {
          slot.textContent = '微博归档加载失败：' + err.message;
        }
      });
    });
  }

  function renderDetailCard(title, subtitle, rowsHtml, timelineObj, extraNote) {
    const card = $('detailCard');
    card.hidden = false;
    card.innerHTML = `
      <div class="dc-head">
        <div>
          <div class="dc-title">${esc(title)}</div>
          <div class="dc-sub">${esc(subtitle)}</div>
        </div>
        <button type="button" class="str-close" id="btnCloseDetail">✕</button>
      </div>
      <div class="dc-sec">${rowsHtml}</div>
      <div class="dc-sec">
        <div class="leg-sec-title">工程实际进度时间线（按进场开工与微博事件演进）</div>
        ${renderTimelineHtml(timelineObj)}
      </div>
      ${extraNote ? `<div class="dc-sec" style="font-size:11.5px;color:#334155">${esc(extraNote)}</div>` : ''}
    `;
    $('btnCloseDetail').addEventListener('click', () => {
      card.hidden = true;
      if (S.focusDepotId) {
        S.focusDepotId = null;
        refreshAll();
      }
    });
    bindWeiboExpandButtons(card);
  }

  function showLineEventsDetail(lineId) {
    const ln = S.data.lines.find((l) => l.id === lineId);
    if (!ln) return;
    const st = C.computeLineStats(ln, S.snapId);
    const openTxt = (ln.expectedOpen && ln.expectedOpen[S.snapId]) || '待定';
    const rows = `
      <div class="dc-row"><span>线路类别</span><b>${esc(ln.category)}</b></div>
      <div class="dc-row"><span>规模参数</span><b>${ln.lengthKm}km / ${ln.speedKmh}km/h</b></div>
      <div class="dc-row"><span>预计/实际开通</span><b>${esc(openTxt)}</b></div>
      <div class="dc-row"><span>当前进度 (${esc(S.snapId)})</span><b>封顶 ${st.stCapped}/${st.stTotal}，单线贯通 ${st.trackDone}/${st.trackTotal}</b></div>
    `;
    const entries = (ln.events || []).map((ev) => ({
      sortKey: ev.d,
      date: ev.d,
      entryType: 'weibo',
      badge: ev.m || '工程动态',
      color: '#2563EB',
      title: ev.t || '',
      weiboId: ev.w || null,
    }));
    const tl = {
      started: entries.length > 0,
      firstStartDate: entries.length ? entries[0].date : null,
      entries,
    };
    renderDetailCard(ln.name, '线路关键工程动态与 @J_C_Y114 微博原文', rows, tl, ln.latestMilestone);
  }

  function showStationDetail(lineId, stId) {
    const ln = S.data.lines.find((l) => l.id === lineId);
    const st = ln && ln.stations.find((x) => x.id === stId);
    if (!st) return;
    const typeLabel = { underground: '地下站', elevated: '高架/地面站', ground: '地面站', shaft: '区间风井/工作井', reserved: '预留车站' }[st.stationType] || st.stationType;
    const code = C.evaluateStationAtDays(st, S.data, S.curDays);
    const cur = C.getStationStageForType ? C.getStationStageForType(code, st.stationType) : C.getStationStage(code);
    const curDisp = C.daysToDisplay(S.curDays);
    const rows = `
      <div class="dc-row"><span>当前状态 (${esc(curDisp)})</span><span class="stage-pill" style="background:${cur.color};color:${cur.textColor}">${esc(cur.label)}</span></div>
      <div class="dc-row"><span>站点类型</span><b>${esc(typeLabel)}</b></div>
      <div class="dc-row"><span>土建标段</span><b>${esc(st.bid || '—')}</b></div>
      <div class="dc-row"><span>WGS84 坐标</span><b>${st.coord[0].toFixed(5)}, ${st.coord[1].toFixed(5)}</b></div>
    `;
    const tl = C.buildFeatureTimeline(S.data, 'station', st);
    renderDetailCard(st.name, ln.name + ' 车站/节点', rows, tl, st.note);
  }

  function showIntervalDetail(lineId, ivId) {
    const ln = S.data.lines.find((l) => l.id === lineId);
    const iv = ln && ln.intervals.find((x) => x.id === ivId);
    if (!iv) return;
    const bm = C.getBoreMeta(iv.boreType);
    const upS = C.evaluateTrackAtDays(iv, 'up', S.data, S.curDays);
    const dnS = C.evaluateTrackAtDays(iv, 'down', S.data, S.curDays);
    const upM = C.getIntervalStage(upS.status);
    const dnM = C.getIntervalStage(dnS.status);
    const curDisp = C.daysToDisplay(S.curDays);
    const fmtStagePill = (stObj, meta) => {
      const pct = stObj.status === 'boring' ? ` ${Math.round(stObj.progress * 100)}%` : '';
      return `<span class="stage-pill" style="background:${meta.color};color:${meta.textColor}">${esc(meta.label + pct)}</span>`;
    };
    const trackRows = iv.boreType === 'twin'
      ? `
        <div class="dc-row"><span>上行/左线 (${esc(curDisp)})</span>${fmtStagePill(upS, upM)}</div>
        <div class="dc-row"><span>下行/右线 (${esc(curDisp)})</span>${fmtStagePill(dnS, dnM)}</div>`
      : `<div class="dc-row"><span>区间状态 (${esc(curDisp)})</span>${fmtStagePill(upS, upM)}</div>`;
    const fmtTbm = (sideObj, stObj) => {
      if (!sideObj) return '';
      const r = C.getIntervalStage(stObj.status).rank;
      const parts = [];
      const nm = sideObj.tbm || sideObj.name || '';
      if (nm) parts.push(`盾构机：${nm}`);
      if (sideObj.entry && (C.parseDateToDays(sideObj.entry, false) <= S.curDays || r >= 1)) parts.push(`进场/下井 ${sideObj.entry}`);
      if (sideObj.launch && (C.parseDateToDays(sideObj.launch, false) <= S.curDays || r >= 2)) parts.push(`始发 ${sideObj.launch}`);
      if (sideObj.breakthrough && (C.parseDateToDays(sideObj.breakthrough, false) <= S.curDays || r >= 3)) parts.push(`贯通 ${sideObj.breakthrough}`);
      return parts.join('，');
    };
    let tbmRows = '';
    if (iv.tbm) {
      if (iv.boreType === 'twin') {
        const uTxt = fmtTbm(iv.tbm.up, upS);
        const dTxt = fmtTbm(iv.tbm.down, dnS);
        if (uTxt) tbmRows += `<div class="dc-row"><span>上行盾构</span><b>${esc(uTxt)}</b></div>`;
        if (dTxt) tbmRows += `<div class="dc-row"><span>下行盾构</span><b>${esc(dTxt)}</b></div>`;
      } else {
        const sTxt = fmtTbm(iv.tbm.up, upS);
        if (sTxt) tbmRows += `<div class="dc-row"><span>盾构节点</span><b>${esc(sTxt)}</b></div>`;
      }
    }
    const rows = `
      <div class="dc-row"><span>区间制式</span><b>${esc(bm.label)}</b></div>
      ${trackRows}
      ${tbmRows}
      <div class="dc-row"><span>施工标段</span><b>${esc(iv.bid || '—')}</b></div>
    `;
    const tl = C.buildFeatureTimeline(S.data, 'interval', iv);
    renderDetailCard(iv.name, ln.name + ' ' + bm.short, rows, tl, iv.note);
  }

  function showDepotDetail(dpId) {
    const dp = S.data.depots.find((x) => x.id === dpId);
    if (!dp) return;
    const cur = C.getStationStage(dp.history[S.snapId]);
    const rows = `
      <div class="dc-row"><span>当前进度 (${esc(S.snapId)})</span><span class="stage-pill" style="background:${cur.color};color:${cur.textColor}">${esc(cur.label)}</span></div>
      <div class="dc-row"><span>服务线路</span><b>${esc(dp.lineLabel)}</b></div>
      <div class="dc-row"><span>基地类型</span><b>${esc(dp.type)}</b></div>
      <div class="dc-row"><span>接轨车站</span><b>${esc(dp.connectStation)}</b></div>
      <div class="dc-row"><span>四至选址</span><b>${esc(dp.area)}</b></div>
      <div class="dc-row"><span>施工标段</span><b>${esc(dp.bid)}</b></div>
    `;
    const tl = C.buildFeatureTimeline(S.data, 'depot', dp);
    renderDetailCard(dp.name, '车辆基地（WGS84 空间映射）', rows, tl, dp.note);
  }

  function showRenovationDetail(rnId, fly) {
    const rn = S.data.renovations.find((x) => x.id === rnId);
    if (!rn) return;
    if (fly && S.mapReady) {
      S.map.flyTo({ center: rn.coord, zoom: 12.2, duration: 650 });
    }
    const h = rn.history[S.snapId];
    const meta = C.RENO_STAGES[h.stage] || C.RENO_STAGES.in_progress;
    const rows = `
      <div class="dc-row"><span>当前状态 (${esc(S.snapId)})</span><span class="stage-pill" style="background:${meta.color};color:#fff;border-color:transparent">${esc(meta.label)}</span></div>
      <div class="dc-row"><span>所属既有线</span><b>${esc(rn.lineName)}</b></div>
      <div class="dc-row"><span>改造类型</span><b>${esc(rn.renoType)}</b></div>
      <div class="dc-row"><span>重点区间/车站</span><b>${esc(rn.focusStation)}</b></div>
      <div class="dc-row"><span>信息来源</span><b>${esc(rn.sources)}</b></div>
    `;
    const tl = C.buildFeatureTimeline(S.data, 'renovation', rn);
    renderDetailCard(rn.name, '既有线改造工程', rows, tl, '');
  }

  // ---- J_C_Y114 风格分线进度信息图预览与高清 JPG 导出（仅提供该线已开工后的快照，不输出空白图） ----
  function renderChartModalCanvas() {
    const ln = S.data && S.data.lines.find((l) => l.id === S.chartLineId);
    if (!ln || !window.JCYChart) return;
    const startedSnaps = (S.data.snapshots || []).filter((sn) => C.isLineStartedAt(ln, sn.id));
    if (startedSnaps.length && !startedSnaps.some((sn) => sn.id === S.chartSnapId)) {
      S.chartSnapId = startedSnaps[startedSnaps.length - 1].id;
    }
    const canvas = $('jcyChartCanvas');
    const layout = window.JCYChart.renderLineChart(canvas, ln, S.data, S.chartSnapId, {
      highlightDiff: S.chartDiff,
    });
    const titlePrefix = ln.category === '环沪城际' ? '长三角 ' : '上海 ';
    $('chartModalTitle').textContent = `${titlePrefix}${ln.name}建设进度图（${S.chartSnapId}）`;
    $('chartModalMeta').textContent = `画布尺寸：${layout.W} × ${layout.H} px，${layout.rowInfos.length} 行布局，关联基地 ${layout.relDepots.length} 座，零省略完整排版高清 JPG`;
    $('btnChartDiff').classList.toggle('diff-on', S.chartDiff);

    const wrap = $('chartModalSnaps');
    wrap.innerHTML = startedSnaps.map((sn) =>
      `<button type="button" class="cm-btn${sn.id === S.chartSnapId ? ' active' : ''}" data-csnap="${esc(sn.id)}">${esc(sn.shortLabel)}</button>`
    ).join('');
    wrap.querySelectorAll('[data-csnap]').forEach((btn) => {
      btn.addEventListener('click', () => {
        S.chartSnapId = btn.dataset.csnap;
        renderChartModalCanvas();
      });
    });
  }

  function openLineChartModal(lineId) {
    if (!S.data || !window.JCYChart) return;
    const ln = S.data.lines.find((l) => l.id === lineId);
    if (!ln) return;
    S.chartLineId = lineId;
    S.chartSnapId = C.isLineStartedAt(ln, S.snapId)
      ? S.snapId
      : (C.getFirstStartedSnapshotId(S.data, ln) || S.snapId);
    S.chartDiff = S.highlightDiff;
    $('chartModal').hidden = false;
    renderChartModalCanvas();
    if (document.fonts && document.fonts.load) {
      document.fonts.load('56px "FZZCH Web"').then(() => {
        if (!$('chartModal').hidden && S.chartLineId === lineId) {
          renderChartModalCanvas();
        }
      }).catch(() => {});
    }
  }

  // ---- @J_C_Y114 全量微博归档检索弹窗（按需懒加载 5,445 条完整微博） ----
  let _wbFlat = null;
  let _wbShownLimit = 60;

  function renderWeiboArchiveList(queryStr, resetLimit) {
    const listEl = $('weiboList');
    const statsEl = $('weiboStats');
    if (!_wbFlat) return;
    if (resetLimit) _wbShownLimit = 60;
    const q = (queryStr || '').trim().toLowerCase();
    const terms = q ? q.split(/\s+/).filter(Boolean) : [];
    const matched = terms.length
      ? _wbFlat.filter((it) => {
          const hay = (it.date + ' ' + it.text).toLowerCase();
          return terms.every((t) => hay.includes(t));
        })
      : _wbFlat;

    statsEl.textContent = `匹配 ${matched.length} / 共 ${_wbFlat.length} 条`;
    const slice = matched.slice(0, _wbShownLimit);
    if (!slice.length) {
      listEl.innerHTML = '<div style="padding:24px;text-align:center;color:#64748b">未找到匹配微博</div>';
      return;
    }
    let html = slice.map((it) => {
      const url = weiboIdToUrl(it.id, it.mid);
      return `
        <div class="wb-post">
          <div class="wb-post-head">
            <span class="wb-post-date">${esc(it.date)}</span>
            <a class="tl-wb-link" href="${esc(url)}" target="_blank" rel="noopener noreferrer">打开微博原帖 ↗</a>
          </div>
          <div class="wb-post-text">${esc(it.text)}</div>
        </div>`;
    }).join('');
    if (matched.length > _wbShownLimit) {
      html += `<button type="button" class="foot-btn" id="btnWeiboMore" style="flex:none;height:32px">加载更多（剩余 ${matched.length - _wbShownLimit} 条）</button>`;
    }
    listEl.innerHTML = html;
    const moreBtn = $('btnWeiboMore');
    if (moreBtn) {
      moreBtn.addEventListener('click', () => {
        _wbShownLimit += 80;
        renderWeiboArchiveList($('weiboSearchInput').value, false);
      });
    }
  }

  async function openWeiboArchiveModal(initialQuery) {
    $('weiboModal').hidden = false;
    const input = $('weiboSearchInput');
    if (typeof initialQuery === 'string') input.value = initialQuery;
    if (!_wbFlat) {
      $('weiboStats').textContent = '正在加载全量归档...';
      $('weiboList').innerHTML = '<div style="padding:24px;text-align:center;color:#64748b">首次打开正在加载 @J_C_Y114 全部 5,445 条微博归档...</div>';
      try {
        const arch = await loadWeiboArchive();
        _wbFlat = Object.entries(arch.posts || {}).map(([id, arr]) => ({
          id, mid: arr[0], date: arr[1], text: arr[2],
        }));
        _wbFlat.sort((a, b) => (b.date.localeCompare(a.date) || b.id.localeCompare(a.id)));
      } catch (err) {
        $('weiboStats').textContent = '加载失败';
        $('weiboList').innerHTML = `<div style="padding:20px;color:#b91c1c">加载微博归档失败：${esc(err.message)}</div>`;
        return;
      }
    }
    renderWeiboArchiveList(input.value, true);
  }

  function exportCurrentChartJPG() {
    const ln = S.data && S.data.lines.find((l) => l.id === S.chartLineId);
    if (!ln || !window.JCYChart) return;
    const safeName = (ln.shortName || ln.name).replace(/[\\/:*?"<>|\s]+/g, '_');
    const filename = `上海_${safeName}_建设进度图_${S.chartSnapId}.jpg`;
    const res = window.JCYChart.exportCanvasToJPG($('jcyChartCanvas'), filename, 0.94);
    $('chartModalMeta').textContent = `已导出 ${res.filename}（约 ${(res.approxBytes / 1024).toFixed(0)} KB，JPG 94% 画质）`;
  }

  // ---- 数据来源与冲突裁决弹窗 ----
  function openSourceModal() {
    const src = S.data.authoritativeSource;
    const conflictsHtml = (S.data.conflicts || []).map((c) => `
      <div class="conflict-item">
        <div class="conflict-topic">${esc(c.topic)}</div>
        <div class="conflict-row"><b style="color:#15803d">✓ 采信（@J_C_Y114 微博）：</b>${esc(c.jcyValue)}</div>
        <div class="conflict-row" style="color:#64748b"><span>维基百科记录：</span>${esc(c.wikiValue)}</div>
      </div>
    `).join('');

    const snapsHtml = (S.data.snapshots || []).map((sn) => `
      <div class="conflict-row"><b>${esc(sn.shortLabel)}</b>（${esc(sn.label)}）：${esc(sn.note)}</div>
    `).join('');

    $('sourceModalBody').innerHTML = `
      <p style="margin-top:0;font-size:12.5px"><b>主权威源：</b>${esc(src.primary)}</p>
      <p style="font-size:12.5px"><b>补充参考：</b>${esc(src.secondary)}</p>
      <p style="font-size:12.5px;color:#b91c1c"><b>冲突裁决规则：</b>${esc(src.conflictRule)}</p>
      <h3 style="font-size:13.5px;margin:14px 0 8px">收录的历史快照版本（共 ${(S.data.snapshots || []).length} 期）</h3>
      <div class="conflict-item">${snapsHtml}</div>
      <h3 style="font-size:13.5px;margin:14px 0 8px">已识别的 J_C_Y114 微博 vs 维基百科 信息冲突（全部以 JCY 微博为准）</h3>
      ${conflictsHtml}
    `;
    $('sourceModal').hidden = false;
  }

  // ---- 连续事件时间线与按天推进模式（舒缓可控速度 + 逐日推进） ----
  const PLAY_SPEEDS = [
    { id: 'day1',  label: '按天 1天/秒',  dps: 1,  byDay: true },
    { id: 'day3',  label: '按天 3天/秒',  dps: 3,  byDay: true },
    { id: 'slow',  label: '慢速 7天/秒',  dps: 7,  byDay: false },
    { id: 'std',   label: '标准 15天/秒', dps: 15, byDay: false },
    { id: 'mid',   label: '中速 30天/秒', dps: 30, byDay: false },
    { id: 'fast',  label: '快速 60天/秒', dps: 60, byDay: false },
  ];

  function syncPlayControlsUI() {
    const sp = PLAY_SPEEDS[S.playSpeedIdx] || PLAY_SPEEDS[2];
    const spBtn = $('btnPlaySpeed');
    if (spBtn) spBtn.textContent = sp.label;
    const dayBtn = $('btnDailyMode');
    if (dayBtn) {
      dayBtn.classList.toggle('on', !!sp.byDay);
      dayBtn.textContent = sp.byDay ? '按天推进中' : '按天推进';
    }
  }

  function stopPlay() {
    if (S.playRaf) {
      cancelAnimationFrame(S.playRaf);
      S.playRaf = 0;
    }
    if (S.playTimer) {
      clearInterval(S.playTimer);
      S.playTimer = null;
    }
    S.playLastTs = 0;
    const btn = $('btnPlaySnaps');
    if (btn) {
      btn.textContent = '▶ 播放演进';
      btn.classList.remove('on');
    }
  }

  function stepDay(delta) {
    stopPlay();
    const next = Math.max(S.minDays, Math.min(S.maxDays, S.curDays + delta));
    if (next !== S.curDays) {
      S.curDays = next;
      refreshAll(false);
    }
  }

  function toggleDailyMode() {
    const cur = PLAY_SPEEDS[S.playSpeedIdx] || PLAY_SPEEDS[2];
    if (cur.byDay) {
      S.playSpeedIdx = S.lastSmoothSpeedIdx >= 2 ? S.lastSmoothSpeedIdx : 2;
    } else {
      S.lastSmoothSpeedIdx = S.playSpeedIdx;
      S.playSpeedIdx = 0; // 按天 1天/秒
    }
    syncPlayControlsUI();
  }

  function togglePlay() {
    if (S.playRaf) {
      stopPlay();
      return;
    }
    if (S.curDays >= S.maxDays - 1) {
      S.curDays = S.selectedLineIds.size ? getSelectedStartDays() : S.minDays;
    }
    const btn = $('btnPlaySnaps');
    btn.textContent = '⏸ 暂停演进';
    btn.classList.add('on');
    S.playLastTs = performance.now();
    let accMs = 0;
    let fracDays = S.curDays;

    const tick = (ts) => {
      if (!S.playRaf) return;
      const dt = Math.min(100, ts - S.playLastTs);
      S.playLastTs = ts;
      accMs += dt;
      const sp = PLAY_SPEEDS[S.playSpeedIdx] || PLAY_SPEEDS[2];
      fracDays += (dt / 1000) * sp.dps;
      if (fracDays >= S.maxDays) {
        S.curDays = S.maxDays;
        refreshAll(false);
        stopPlay();
        return;
      }
      // 按天推进模式每逢跨日立即完整刷新（不漏单日事件）；连续模式每 ~40ms 平滑驱动盾构推进
      if (sp.byDay) {
        const nextDay = Math.floor(fracDays);
        if (nextDay !== S.curDays) {
          S.curDays = nextDay;
          refreshAll(false);
        }
      } else if (accMs >= 40) {
        accMs = 0;
        const nextDay = Math.floor(fracDays);
        if (nextDay !== S.curDays) {
          S.curDays = nextDay;
          refreshAll(true);
        }
      }
      S.playRaf = requestAnimationFrame(tick);
    };
    S.playRaf = requestAnimationFrame(tick);
  }

  function stepEvent(dir) {
    ensureEventStream();
    const stream = S.eventStream || [];
    if (!stream.length) return;
    stopPlay();
    let target = null;
    if (dir > 0) {
      target = stream.find((ev) => ev.days > S.curDays) || stream[stream.length - 1];
    } else {
      for (let i = stream.length - 1; i >= 0; i--) {
        if (stream[i].days < S.curDays) {
          target = stream[i];
          break;
        }
      }
      if (!target) target = stream[0];
    }
    if (target) {
      S.curDays = Math.max(S.minDays, Math.min(S.maxDays, target.days));
      refreshAll(false);
    }
  }

  // ---- 事件绑定 ----
  function bindUI() {
    document.querySelectorAll('.p-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        S.activeTab = btn.dataset.tab;
        document.querySelectorAll('.p-tab').forEach((b) => b.classList.toggle('active', b === btn));
        renderTabContent();
      });
    });

    document.querySelectorAll('.cat-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        S.categoryFilter = btn.dataset.cat;
        document.querySelectorAll('.cat-pill').forEach((b) => b.classList.toggle('active', b === btn));
        refreshAll();
      });
    });

    $('searchInput').addEventListener('input', (e) => {
      S.searchQuery = e.target.value;
      renderTabContent();
    });

    document.querySelectorAll('.lt-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const k = btn.dataset.layer;
        S.layers[k] = !S.layers[k];
        btn.classList.toggle('on', S.layers[k]);
        applyLayerVisibility();
      });
    });

    $('btnBasemap').addEventListener('click', () => {
      S.basemapIdx = (S.basemapIdx + 1) % BASEMAPS.length;
      applyBasemap();
    });

    $('btnResetView').addEventListener('click', () => {
      clearFocus();
      S.map.flyTo({ center: [121.47, 31.20], zoom: 10.1, duration: 650 });
    });

    $('btnWeiboArchive').addEventListener('click', () => openWeiboArchiveModal());
    $('btnCloseWeibo').addEventListener('click', () => { $('weiboModal').hidden = true; });
    $('weiboModal').addEventListener('click', (e) => {
      if (e.target === $('weiboModal')) $('weiboModal').hidden = true;
    });
    let wbTimer = null;
    $('weiboSearchInput').addEventListener('input', (e) => {
      clearTimeout(wbTimer);
      wbTimer = setTimeout(() => renderWeiboArchiveList(e.target.value, true), 160);
    });

    $('btnSources').addEventListener('click', openSourceModal);
    $('btnCloseSources').addEventListener('click', () => { $('sourceModal').hidden = true; });
    $('sourceModal').addEventListener('click', (e) => {
      if (e.target === $('sourceModal')) $('sourceModal').hidden = true;
    });

    $('btnCloseChart').addEventListener('click', () => { $('chartModal').hidden = true; });
    $('chartModal').addEventListener('click', (e) => {
      if (e.target === $('chartModal')) $('chartModal').hidden = true;
    });
    $('btnChartDiff').addEventListener('click', () => {
      S.chartDiff = !S.chartDiff;
      renderChartModalCanvas();
    });
    $('btnExportJpg').addEventListener('click', exportCurrentChartJPG);

    $('btnPlaySnaps').addEventListener('click', togglePlay);
    $('btnDailyMode').addEventListener('click', toggleDailyMode);
    $('btnPlaySpeed').addEventListener('click', () => {
      S.playSpeedIdx = (S.playSpeedIdx + 1) % PLAY_SPEEDS.length;
      if (!PLAY_SPEEDS[S.playSpeedIdx].byDay) S.lastSmoothSpeedIdx = S.playSpeedIdx;
      syncPlayControlsUI();
    });
    $('btnPrevEvent').addEventListener('click', () => stepEvent(-1));
    $('btnNextEvent').addEventListener('click', () => stepEvent(1));
    $('btnPrevDay').addEventListener('click', () => stepDay(-1));
    $('btnNextDay').addEventListener('click', () => stepDay(1));
    document.addEventListener('keydown', (e) => {
      if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
      if (e.key === 'ArrowLeft') { e.preventDefault(); stepDay(-1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); stepDay(1); }
    });
    syncPlayControlsUI();
    $('timeSlider').addEventListener('input', (e) => {
      stopPlay();
      S.curDays = parseInt(e.target.value, 10);
      refreshAll(true);
    });
    $('timeSlider').addEventListener('change', (e) => {
      stopPlay();
      S.curDays = parseInt(e.target.value, 10);
      refreshAll(false);
    });
    $('btnDiffToggle').addEventListener('click', () => {
      S.highlightDiff = !S.highlightDiff;
      refreshAll();
    });

    $('btnSelPlay').addEventListener('click', playSelectedFromStart);
    $('btnSelFit').addEventListener('click', fitSelectedLinesBounds);
    $('btnSelClear').addEventListener('click', () => {
      S.selectedLineIds.clear();
      refreshAll(false);
    });
    $('btnHudToggle').addEventListener('click', () => {
      const hud = $('topHud');
      const collapsed = hud.classList.toggle('collapsed');
      $('btnHudToggle').textContent = collapsed ? '节点 ▸' : '节点 ▾';
    });

    $('legendToggle').addEventListener('click', () => {
      const card = $('legendCard');
      card.classList.toggle('collapsed');
      $('legendArrow').textContent = card.classList.contains('collapsed') ? '▸' : '▾';
    });

    $('panelToggleBtn').addEventListener('click', () => {
      const p = $('panel');
      const collapsed = p.classList.toggle('collapsed');
      $('panelToggleBtn').classList.toggle('stowed', collapsed);
      $('panelToggleBtn').textContent = collapsed ? '›' : '‹';
      $('snapDock').classList.toggle('panel-stowed', collapsed);
      $('stripDrawer').classList.toggle('panel-stowed', collapsed);
      $('topHud').classList.toggle('panel-stowed', collapsed);
    });

    // 移动端默认收起侧边面板与顶部节点明细，优先露出清晰地图
    if (window.innerWidth <= 767) {
      $('panel').classList.add('collapsed');
      $('panelToggleBtn').classList.add('stowed');
      $('panelToggleBtn').textContent = '›';
      $('snapDock').classList.add('panel-stowed');
      $('stripDrawer').classList.add('panel-stowed');
      $('topHud').classList.add('panel-stowed', 'collapsed');
      $('btnHudToggle').textContent = '节点 ▸';
      $('legendCard').classList.add('collapsed');
      $('legendArrow').textContent = '▸';
    }
  }

  // ---- 启动 ----
  async function boot() {
    bindUI();
    initMap();
    try {
      const [progressData, linesFC, districtsFC, provincesFC] = await Promise.all([
        fetchFirst(['net/construction_progress.json', 'data/construction_progress.json', 'docs/net/construction_progress.json']),
        fetchFirst(['net/existing_lines_light.geojson', 'docs/net/existing_lines_light.geojson', 'net/lines.geojson', 'docs/net/lines.geojson']),
        fetchFirst(['basemap/districts-wgs84.json', 'docs/basemap/districts-wgs84.json']).catch(() => null),
        fetchFirst(['basemap/provinces-light.json', 'docs/basemap/provinces-light.json', 'basemap/provinces-wgs84.json', 'docs/basemap/provinces-wgs84.json']).catch(() => null),
      ]);
      S.data = progressData;
      const rawLineFeats = linesFC.features || [];
      S.existingLinesFC = {
        type: 'FeatureCollection',
        features: rawLineFeats.length && rawLineFeats[0].properties && 'segStatus' in rawLineFeats[0].properties
          ? rawLineFeats.filter((f) => f.properties && f.properties.segStatus === 'existing')
          : rawLineFeats,
      };
      S.districtsFC = districtsFC;
      S.provincesFC = provincesFC;
      $('dataCutoffLabel').textContent = `数据截至 ${progressData.dataCutoff}（@J_C_Y114 微博为准）`;

      if (S.mapReady) {
        if (S.provincesFC && !S.map.getSource('provinces')) {
          S.map.addSource('provinces', { type: 'geojson', data: S.provincesFC, maxzoom: 13, tolerance: 0.75, buffer: 32 });
          S.map.addLayer({ id: 'provinces-line', type: 'line', source: 'provinces', paint: { 'line-color': '#cbd5e1', 'line-width': 1.2 } }, 'reno-corridor-glow');
        }
        if (S.districtsFC && !S.map.getSource('districts')) {
          S.map.addSource('districts', { type: 'geojson', data: S.districtsFC, maxzoom: 14, tolerance: 0.6, buffer: 32 });
          S.map.addLayer({ id: 'districts-fill', type: 'fill', source: 'districts', paint: { 'fill-color': '#ffffff', 'fill-opacity': BASEMAPS[S.basemapIdx].id === 'blank' ? 0.55 : 0 } }, 'reno-corridor-glow');
          S.map.addLayer({ id: 'districts-line', type: 'line', source: 'districts', paint: { 'line-color': '#cbd5e1', 'line-width': 1, 'line-dasharray': [3, 2] } }, 'reno-corridor-glow');
        }
        if (S.existingLinesFC && !S.map.getSource('existing-net')) {
          S.map.addSource('existing-net', { type: 'geojson', data: S.existingLinesFC, maxzoom: 15, tolerance: 0.6, buffer: 64 });
          S.map.addLayer({
            id: 'existing-net-line', type: 'line', source: 'existing-net',
            layout: { 'line-cap': 'round', 'line-join': 'round' },
            paint: { 'line-color': '#cbd5e1', 'line-width': ['interpolate', ['linear'], ['zoom'], 9, 1.2, 12, 2.6, 15, 4], 'line-opacity': 0.85 },
          }, 'reno-corridor-glow');
        }
        applyLayerVisibility();
        refreshAll();
      }
    } catch (err) {
      console.error(err);
      $('tabContent').innerHTML = `<div style="padding:16px;color:#b91c1c">加载进度数据失败：${esc(err.message)}（请通过本地 HTTP 服务打开）</div>`;
    }
  }

  boot();
})();
