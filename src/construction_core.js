/**
 * construction_core.js — 上海轨道交通在建与改造进度图纯逻辑核心模块
 * UMD 导出（浏览器挂 window.ConstructionCore，Node 直接 require() 供单测）
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.ConstructionCore = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---- 严格对齐 @J_C_Y114 建设进度图色阶 ----
  const STATION_STAGES = {
    unstarted:  { rank: 0, label: '未进场',   short: '未进场', color: '#FFFFFF', stroke: '#475569', textColor: '#334155' },
    site_prep:  { rank: 1, label: '进场施工', short: '进场',   color: '#93C5FD', stroke: '#1D4ED8', textColor: '#1E3A8A' },
    enclosure:  { rank: 2, label: '围护/桩基', short: '围护',   color: '#EF4444', stroke: '#991B1B', textColor: '#FFFFFF' },
    excavation: { rank: 3, label: '开挖/结构', short: '开挖',   color: '#F97316', stroke: '#9A3412', textColor: '#FFFFFF' },
    backfill:   { rank: 4, label: '回筑',     short: '回筑',   color: '#FACC15', stroke: '#A16207', textColor: '#422006' },
    capped:     { rank: 5, label: '主体封顶', short: '封顶',   color: '#84CC16', stroke: '#3F6212', textColor: '#1A2E05' },
    fitout:     { rank: 6, label: '机电装修', short: '装修',   color: '#22C55E', stroke: '#166534', textColor: '#FFFFFF' },
    prep_ops:   { rank: 7, label: '运营筹备', short: '联调',   color: '#0D9488', stroke: '#115E59', textColor: '#FFFFFF' },
    operating:  { rank: 8, label: '既有/投运', short: '既有',   color: '#64748B', stroke: '#334155', textColor: '#FFFFFF' },
  };

  const INTERVAL_STAGES = {
    not_started:  { rank: 0, label: '未始发',     short: '未始发', color: '#FFFFFF', textColor: '#334155' },
    shaft_ready:  { rank: 1, label: '盾构下井/墩台', short: '下井', color: '#93C5FD', textColor: '#1E3A8A' },
    boring:       { rank: 2, label: '掘进/架梁中', short: '掘进',   color: '#FACC15', textColor: '#422006' },
    breakthrough: { rank: 3, label: '隧道/架梁贯通', short: '贯通', color: '#84CC16', textColor: '#1A2E05' },
    track_laid:   { rank: 4, label: '短轨/长轨通', short: '轨通',   color: '#10B981', textColor: '#FFFFFF' },
    energized:    { rank: 5, label: '电通/热滑',   short: '热滑',   color: '#0D9488', textColor: '#FFFFFF' },
    operating:    { rank: 6, label: '已开通',     short: '开通',   color: '#64748B', textColor: '#FFFFFF' },
  };

  const BORE_TYPES = {
    twin:               { label: '单洞单线（双隧道）', short: '双线双洞', isDual: true },
    single_bore_double: { label: '单洞双线（大盾构）', short: '单洞双线', isDual: false },
    elevated:           { label: '高架区间',         short: '高架',     isDual: false },
    open_cut:           { label: '地下明挖/过渡段',  short: '明挖',     isDual: false },
  };

  const VEHICLE_STAGES = {
    planned:       { rank: 0, label: '规划待招', color: '#94A3B8' },
    bidding:       { rank: 1, label: '招标中',   color: '#F59E0B' },
    awarded:       { rank: 2, label: '已中标',   color: '#3B82F6' },
    manufacturing: { rank: 3, label: '制造中',   color: '#6366F1' },
    delivering:    { rank: 4, label: '交付中',   color: '#EAB308' },
    testing:       { rank: 5, label: '调试/试运营', color: '#10B981' },
    delivered:     { rank: 6, label: '交付完成', color: '#22C55E' },
    operating:     { rank: 7, label: '全部上线', color: '#0D9488' },
  };

  const RENO_STAGES = {
    planned:     { rank: 0, label: '前期研究', color: '#94A3B8' },
    in_progress: { rank: 1, label: '改造实施中', color: '#D97706' },
    milestone:   { rank: 2, label: '关键节点投运', color: '#7C3AED' },
    completed:   { rank: 3, label: '改造完成', color: '#0D9488' },
  };

  const ELEVATED_STAGE_OVERRIDES = {
    enclosure:  { label: '桩基/承台', short: '桩基' },
    excavation: { label: '主体结构', short: '主体' },
    backfill:   { label: '上部结构', short: '上部' },
  };

  function getStationStage(code) {
    return STATION_STAGES[code] || STATION_STAGES.unstarted;
  }

  function getStationStageForType(code, stationType) {
    const base = getStationStage(code);
    if (stationType === 'elevated' && ELEVATED_STAGE_OVERRIDES[code]) {
      return Object.assign({}, base, ELEVATED_STAGE_OVERRIDES[code]);
    }
    return base;
  }

  function getIntervalStage(code) {
    return INTERVAL_STAGES[code] || INTERVAL_STAGES.not_started;
  }

  function getBoreMeta(code) {
    return BORE_TYPES[code] || BORE_TYPES.twin;
  }

  function getPrevSnapshotId(data, snapId) {
    const snaps = (data && data.snapshots) || [];
    const idx = snaps.findIndex(s => s.id === snapId);
    return idx > 0 ? snaps[idx - 1].id : null;
  }

  /**
   * 计算 curSnapId 相对于 prevSnapId 的变更集合（用于历史对比 Diff 高亮）
   */
  function computeSnapshotDiff(data, prevSnapId, curSnapId) {
    const diff = {
      prevSnapId: prevSnapId || null,
      curSnapId,
      stations: new Set(),
      intervals: new Set(),
      intervalTracks: new Map(), // ivId -> { upChanged, downChanged }
      depots: new Set(),
      rollingStock: new Set(),
      renovations: new Set(),
      totalChanged: 0,
    };
    if (!data || !prevSnapId || prevSnapId === curSnapId) return diff;

    for (const ln of data.lines || []) {
      for (const st of ln.stations || []) {
        if (st.history[prevSnapId] !== st.history[curSnapId]) {
          diff.stations.add(st.id);
        }
      }
      for (const iv of ln.intervals || []) {
        const p = iv.history[prevSnapId] || {};
        const c = iv.history[curSnapId] || {};
        const upChanged = p.up !== c.up;
        const downChanged = p.down !== c.down;
        if (upChanged || downChanged) {
          diff.intervals.add(iv.id);
          diff.intervalTracks.set(iv.id, { upChanged, downChanged });
        }
      }
    }
    for (const dp of data.depots || []) {
      if (dp.history[prevSnapId] !== dp.history[curSnapId]) {
        diff.depots.add(dp.id);
      }
    }
    for (const rs of data.rollingStock || []) {
      const p = rs.history[prevSnapId] || {};
      const c = rs.history[curSnapId] || {};
      if (p.stage !== c.stage || p.delivered !== c.delivered || p.total !== c.total) {
        diff.rollingStock.add(rs.id);
      }
    }
    for (const rn of data.renovations || []) {
      const p = rn.history[prevSnapId] || {};
      const c = rn.history[curSnapId] || {};
      if (p.stage !== c.stage || p.summary !== c.summary) {
        diff.renovations.add(rn.id);
      }
    }
    diff.totalChanged = diff.stations.size + diff.intervals.size + diff.depots.size + diff.rollingStock.size + diff.renovations.size;
    return diff;
  }

  /**
   * 计算单条线路在指定快照下的汇总进度
   */
  function computeLineStats(line, snapId) {
    let stTotal = 0, stCapped = 0, stActive = 0;
    for (const st of line.stations || []) {
      const s = st.history[snapId];
      if (s === 'operating') continue; // 既有接轨站不计入新建车站分母
      stTotal++;
      const r = getStationStage(s).rank;
      if (r >= STATION_STAGES.capped.rank) stCapped++;
      else if (r >= STATION_STAGES.site_prep.rank) stActive++;
    }
    // 区间按单线/洞数统计（twin 计 2 条单线，single_bore_double/elevated/open_cut 计 1 条）
    let trackTotal = 0, trackDone = 0, trackBoring = 0, trackShaft = 0;
    let twinCount = 0, singleBoreCount = 0, elevatedCount = 0, openCutCount = 0;
    for (const iv of line.intervals || []) {
      const h = iv.history[snapId];
      const tracks = iv.boreType === 'twin' ? [h.up, h.down] : [h.up];
      if (iv.boreType === 'twin') twinCount++;
      else if (iv.boreType === 'single_bore_double') singleBoreCount++;
      else if (iv.boreType === 'elevated') elevatedCount++;
      else openCutCount++;

      for (const code of tracks) {
        trackTotal++;
        const r = getIntervalStage(code).rank;
        if (r >= INTERVAL_STAGES.breakthrough.rank) trackDone++;
        else if (r === INTERVAL_STAGES.boring.rank) trackBoring++;
        else if (r === INTERVAL_STAGES.shaft_ready.rank) trackShaft++;
      }
    }
    const stPct = stTotal ? Math.round((stCapped / stTotal) * 100) : 0;
    const trackPct = trackTotal ? Math.round((trackDone / trackTotal) * 100) : 0;
    return {
      stTotal, stCapped, stActive, stPct,
      trackTotal, trackDone, trackBoring, trackShaft, trackPct,
      twinCount, singleBoreCount, elevatedCount, openCutCount,
    };
  }

  /**
   * 判断某条线路在指定快照时点是否已实质性开工（避免历史快照展示未开工的空白线路）
   * 规则：至少有1座新建车站（非全周期既有operating站）达到 >= site_prep，或至少1个区间达到 >= shaft_ready
   */
  function isLineStartedAt(line, snapId) {
    if (!line || !snapId) return false;
    for (const st of line.stations || []) {
      const h = st.history || {};
      const allOperating = Object.values(h).length > 0 && Object.values(h).every(v => v === 'operating');
      if (allOperating) continue;
      const code = h[snapId];
      if (code && getStationStage(code).rank >= STATION_STAGES.site_prep.rank) return true;
    }
    for (const iv of line.intervals || []) {
      const h = (iv.history || {})[snapId];
      if (!h) continue;
      if (getIntervalStage(h.up).rank >= INTERVAL_STAGES.shaft_ready.rank ||
          getIntervalStage(h.down).rank >= INTERVAL_STAGES.shaft_ready.rank) {
        return true;
      }
    }
    return false;
  }

  /**
   * 判断历史已通车线路在指定快照是否已正式开通运营
   */
  function isLineOpenedAt(line, snapId) {
    if (!line || !line.openedDate || !snapId) return false;
    const ivs = line.intervals || [];
    if (!ivs.length) return false;
    return ivs.every(iv => {
      const h = (iv.history || {})[snapId];
      return h && h.up === 'operating' && h.down === 'operating';
    });
  }

  function getFirstStartedSnapshotId(data, line) {
    for (const s of (data && data.snapshots) || []) {
      if (isLineStartedAt(line, s.id)) return s.id;
    }
    return null;
  }

  /**
   * 精确查找连接相邻两站 stA 与 stB 的区间（避免仅有车站开工、区间未开工的线路如南枫线产生索引错位）
   */
  function findIntervalBetween(line, idxA, idxB) {
    const sts = (line && line.stations) || [];
    const ivs = (line && line.intervals) || [];
    if (idxA < 0 || idxB >= sts.length) return null;
    const clean = (s) => String(s || '').replace(/（.*?）|\(.*?\)/g, '').trim();
    const a = clean(sts[idxA].name);
    const b = clean(sts[idxB].name);
    for (const iv of ivs) {
      const f = clean(iv.from);
      const t = clean(iv.to);
      if ((f === a && t === b) || (f === b && t === a)) return iv;
    }
    if (ivs.length === sts.length - 1) return ivs[idxA] || null;
    return null;
  }

  /**
   * 构建工点（车站/区间/基地/改造/车辆）的按实际进场开工演进的纯时间线（非机械重复空白快照）
   * 合并：工点实际阶段跃迁 + @J_C_Y114 微博精确到日的工程事件（附 weiboId）
   */
  function buildFeatureTimeline(data, kind, item) {
    const snaps = (data && data.snapshots) || [];
    const snapEntries = [];
    let prevKey = null;
    let firstStartDate = null;

    if (kind === 'station' || kind === 'depot') {
      for (const s of snaps) {
        const code = (item.history || {})[s.id];
        if (!code) continue;
        const meta = kind === 'station' ? getStationStageForType(code, item.stationType) : getStationStage(code);
        if (code === 'unstarted') {
          prevKey = code;
          continue;
        }
        if (code !== prevKey) {
          const d = s.id.replace('-', '.') + '.00';
          if (!firstStartDate) firstStartDate = s.shortLabel || s.id.replace('-', '.');
          snapEntries.push({
            sortKey: d,
            date: s.shortLabel || s.id.replace('-', '.'),
            entryType: 'stage',
            badge: meta.label,
            color: meta.color === '#FFFFFF' ? '#64748B' : meta.color,
            title: '阶段推进至「' + meta.label + '」',
            weiboId: null,
          });
          prevKey = code;
        }
      }
    } else if (kind === 'interval') {
      const isTwin = item.boreType === 'twin';
      for (const s of snaps) {
        const h = (item.history || {})[s.id];
        if (!h) continue;
        if (h.up === 'not_started' && h.down === 'not_started') {
          prevKey = 'not_started|not_started';
          continue;
        }
        const key = h.up + '|' + h.down;
        if (key !== prevKey) {
          const uM = getIntervalStage(h.up);
          const dM = getIntervalStage(h.down);
          if (!firstStartDate) firstStartDate = s.shortLabel || s.id.replace('-', '.');
          const lbl = isTwin
            ? (h.up === h.down ? ('双线' + uM.label) : ('上行' + uM.short + ' / 下行' + dM.short))
            : uM.label;
          const col = uM.rank >= dM.rank ? uM.color : dM.color;
          snapEntries.push({
            sortKey: s.id.replace('-', '.') + '.00',
            date: s.shortLabel || s.id.replace('-', '.'),
            entryType: 'stage',
            badge: lbl,
            color: col === '#FFFFFF' ? '#64748B' : col,
            title: '区间状态推进至「' + lbl + '」',
            weiboId: null,
          });
          prevKey = key;
        }
      }
    } else if (kind === 'renovation') {
      for (const s of snaps) {
        const h = (item.history || {})[s.id];
        if (!h) continue;
        const key = h.stage + '|' + (h.summary || '');
        if (h.stage === 'planned' && !prevKey) {
          // 仅当有实质描述时保留首条前期规划节点
          if (!h.summary || h.summary.includes('尚未')) continue;
        }
        if (key !== prevKey) {
          const rm = RENO_STAGES[h.stage] || RENO_STAGES.in_progress;
          if (!firstStartDate) firstStartDate = s.shortLabel || s.id.replace('-', '.');
          snapEntries.push({
            sortKey: s.id.replace('-', '.') + '.00',
            date: s.shortLabel || s.id.replace('-', '.'),
            entryType: 'stage',
            badge: rm.label,
            color: rm.color,
            title: h.summary || rm.label,
            weiboId: null,
          });
          prevKey = key;
        }
      }
    } else if (kind === 'rollingStock') {
      for (const s of snaps) {
        const h = (item.history || {})[s.id];
        if (!h) continue;
        if (h.stage === 'planned' && (!h.delivered || h.delivered === 0) && (!h.label || h.label.includes('尚未'))) {
          prevKey = 'planned0';
          continue;
        }
        const key = h.stage + '|' + h.delivered + '|' + h.total + '|' + (h.label || '');
        if (key !== prevKey) {
          const vm = VEHICLE_STAGES[h.stage] || VEHICLE_STAGES.planned;
          if (!firstStartDate) firstStartDate = s.shortLabel || s.id.replace('-', '.');
          snapEntries.push({
            sortKey: s.id.replace('-', '.') + '.00',
            date: s.shortLabel || s.id.replace('-', '.'),
            entryType: 'stage',
            badge: vm.label,
            color: vm.color,
            title: h.label || (vm.label + ' ' + (h.delivered || 0) + '/' + (h.total || 0)),
            weiboId: null,
          });
          prevKey = key;
        }
      }
    }

    // 合并 @J_C_Y114 精确到日的微博事件
    const weiboEntries = [];
    const weiboMonths = new Set();
    for (const ev of item.events || []) {
      if (!ev || !ev.d) continue;
      weiboMonths.add(ev.d.slice(0, 7));
      weiboEntries.push({
        sortKey: ev.d,
        date: ev.d,
        entryType: 'weibo',
        badge: ev.m || '微博动态',
        color: '#2563EB',
        title: ev.t || '',
        weiboId: ev.w || null,
      });
    }

    // 若同一月份已有精确微博事件，避免重复堆叠无增量信息；但保留关键阶段首次跃迁
    const combined = [...weiboEntries];
    for (const se of snapEntries) {
      const ym = se.sortKey.slice(0, 7);
      if (kind === 'renovation' && weiboMonths.has(ym)) {
        // 既有线改造快照 summary 通常更完整，仍保留
        combined.push(se);
      } else if (!weiboMonths.has(ym) || se === snapEntries[0]) {
        combined.push(se);
      }
    }
    combined.sort((a, b) => a.sortKey.localeCompare(b.sortKey));

    if (weiboEntries.length && (!firstStartDate || weiboEntries[0].date < firstStartDate)) {
      firstStartDate = weiboEntries[0].date;
    }

    return {
      started: snapEntries.length > 0 || weiboEntries.length > 0,
      firstStartDate: firstStartDate || null,
      entries: combined,
    };
  }

  /**
   * 计算全网（或筛选后）KPI（自动剔除该快照尚未开工线路，已通车线路单独计数不污染在建分母）
   */
  function computeNetworkKPIs(data, snapId, categoryFilter) {
    let stTotal = 0, stCapped = 0, trackTotal = 0, trackDone = 0, trackBoring = 0;
    let completedLineCount = 0;
    const lineIds = new Set();
    const activeUnderConstIds = new Set();
    for (const ln of data.lines || []) {
      if (categoryFilter && categoryFilter !== 'all' && ln.category !== categoryFilter) continue;
      if (!isLineStartedAt(ln, snapId)) continue;
      lineIds.add(ln.id);
      if (isLineOpenedAt(ln, snapId)) {
        completedLineCount++;
        continue;
      }
      activeUnderConstIds.add(ln.id);
      const s = computeLineStats(ln, snapId);
      stTotal += s.stTotal;
      stCapped += s.stCapped;
      trackTotal += s.trackTotal;
      trackDone += s.trackDone;
      trackBoring += s.trackBoring;
    }
    let depotTotal = 0, depotDone = 0;
    for (const dp of data.depots || []) {
      if (categoryFilter && categoryFilter !== 'all' && !(dp.lineIds || []).some(id => lineIds.has(id))) continue;
      const dpStarted = getStationStage(dp.history[snapId]).rank >= STATION_STAGES.site_prep.rank;
      if (!dpStarted && !(dp.lineIds || []).some(id => activeUnderConstIds.has(id))) continue;
      depotTotal++;
      if (getStationStage(dp.history[snapId]).rank >= STATION_STAGES.capped.rank) depotDone++;
    }
    let trainDelivered = 0, trainTotal = 0;
    for (const rs of data.rollingStock || []) {
      const h = rs.history[snapId];
      if (!h) continue;
      trainDelivered += (h.delivered || 0);
      trainTotal += (h.total || 0);
    }
    let renoActive = 0, renoTotal = (data.renovations || []).length;
    for (const rn of data.renovations || []) {
      const st = (rn.history[snapId] || {}).stage;
      if (st === 'in_progress' || st === 'milestone') renoActive++;
    }
    return {
      lineCount: activeUnderConstIds.size,
      completedLineCount,
      stTotal, stCapped, stPct: stTotal ? Math.round((stCapped / stTotal) * 100) : 0,
      trackTotal, trackDone, trackBoring, trackPct: trackTotal ? Math.round((trackDone / trackTotal) * 100) : 0,
      depotTotal, depotDone,
      trainDelivered, trainTotal,
      renoActive, renoTotal,
    };
  }

  /**
   * 为 MapLibre 生成当前快照的全部 GeoJSON 图层源
   * 关键设计：
   *   - 单洞单线 (twin)：拆分为 track='up' (offset -1) 与 track='down' (offset +1) 两条独立要素，
   *     各自按上/下行进度着色，单线贯通/单线掘进一目了然！
   *   - 单洞双线 (single_bore_double)：单条加宽要素，配双色边线区分！
   *   - 高架区间 (elevated)：蓝色外框（严格匹配 JCY 图例）！
   *   - 明挖区间 (open_cut)：褐色外框（严格匹配 JCY 图例）！
   */
  function buildMapGeoJSON(data, snapId, opts) {
    const o = opts || {};
    const focusLineId = o.focusLineId || null;
    const focusDepotId = o.focusDepotId || null;
    const categoryFilter = o.categoryFilter || 'all';
    const diff = o.diff || null;
    const highlightDiff = !!(o.highlightDiff && diff && diff.prevSnapId);

    const twinFeatures = [];
    const singleFeatures = [];
    const stationFeatures = [];
    const depotFeatures = [];
    const leadTrackFeatures = [];
    const renoCorridorFeatures = [];
    const renoPointFeatures = [];

    const visibleLineIds = new Set();
    for (const ln of data.lines || []) {
      if (categoryFilter !== 'all' && ln.category !== categoryFilter) continue;
      if (!isLineStartedAt(ln, snapId)) continue;
      visibleLineIds.add(ln.id);
      const baseDimmed = (focusDepotId || (focusLineId && focusLineId !== ln.id)) ? 1 : 0;

      for (const iv of ln.intervals || []) {
        const h = iv.history[snapId];
        const ivDiff = diff && diff.intervalTracks ? diff.intervalTracks.get(iv.id) : null;
        if (iv.boreType === 'twin') {
          const upMeta = getIntervalStage(h.up);
          const dnMeta = getIntervalStage(h.down);
          const asymmetric = h.up !== h.down ? 1 : 0;
          const upChanged = highlightDiff && ivDiff && ivDiff.upChanged ? 1 : 0;
          const dnChanged = highlightDiff && ivDiff && ivDiff.downChanged ? 1 : 0;
          twinFeatures.push({
            type: 'Feature',
            geometry: { type: 'LineString', coordinates: iv.coords },
            properties: {
              kind: 'interval',
              id: iv.id,
              lineId: ln.id,
              lineName: ln.shortName,
              lineColor: ln.color,
              name: iv.name,
              from: iv.from,
              to: iv.to,
              boreType: iv.boreType,
              track: 'up',
              trackLabel: '上行/左线',
              status: h.up,
              statusLabel: upMeta.label,
              color: upMeta.color,
              otherStatus: h.down,
              otherLabel: dnMeta.label,
              asymmetric,
              dimmed: baseDimmed || (highlightDiff && !upChanged ? 1 : 0),
              changed: upChanged,
            },
          });
          twinFeatures.push({
            type: 'Feature',
            geometry: { type: 'LineString', coordinates: iv.coords },
            properties: {
              kind: 'interval',
              id: iv.id,
              lineId: ln.id,
              lineName: ln.shortName,
              lineColor: ln.color,
              name: iv.name,
              from: iv.from,
              to: iv.to,
              boreType: iv.boreType,
              track: 'down',
              trackLabel: '下行/右线',
              status: h.down,
              statusLabel: dnMeta.label,
              color: dnMeta.color,
              otherStatus: h.up,
              otherLabel: upMeta.label,
              asymmetric,
              dimmed: baseDimmed || (highlightDiff && !dnChanged ? 1 : 0),
              changed: dnChanged,
            },
          });
        } else {
          const stMeta = getIntervalStage(h.up);
          const sChanged = highlightDiff && ivDiff && (ivDiff.upChanged || ivDiff.downChanged) ? 1 : 0;
          singleFeatures.push({
            type: 'Feature',
            geometry: { type: 'LineString', coordinates: iv.coords },
            properties: {
              kind: 'interval',
              id: iv.id,
              lineId: ln.id,
              lineName: ln.shortName,
              lineColor: ln.color,
              name: iv.name,
              from: iv.from,
              to: iv.to,
              boreType: iv.boreType,
              boreLabel: getBoreMeta(iv.boreType).label,
              track: 'single',
              status: h.up,
              statusLabel: stMeta.label,
              color: stMeta.color,
              dimmed: baseDimmed || (highlightDiff && !sChanged ? 1 : 0),
              changed: sChanged,
            },
          });
        }
      }

      for (const st of ln.stations || []) {
        const code = st.history[snapId];
        const meta = getStationStageForType(code, st.stationType);
        const isElevated = st.stationType === 'elevated';
        const stChanged = highlightDiff && diff && diff.stations.has(st.id) ? 1 : 0;
        stationFeatures.push({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: st.coord },
          properties: {
            kind: 'station',
            id: st.id,
            lineId: ln.id,
            lineName: ln.shortName,
            lineColor: ln.color,
            name: st.name,
            stationType: st.stationType,
            status: code,
            statusLabel: meta.label,
            color: meta.color,
            stroke: isElevated ? '#1D4ED8' : (st.stationType === 'reserved' ? '#9333EA' : meta.stroke),
            isShaft: st.stationType === 'shaft' ? 1 : 0,
            dimmed: baseDimmed || (highlightDiff && !stChanged ? 1 : 0),
            changed: stChanged,
          },
        });
      }
    }

    for (const dp of data.depots || []) {
      const matchCat = categoryFilter === 'all' || (dp.lineIds || []).some(id => visibleLineIds.has(id));
      if (!matchCat) continue;
      const code = dp.history[snapId];
      const dpStarted = getStationStage(code).rank >= STATION_STAGES.site_prep.rank;
      if (!dpStarted && !(dp.lineIds || []).some(id => visibleLineIds.has(id))) continue;
      const changed = highlightDiff && diff && diff.depots.has(dp.id) ? 1 : 0;
      const focusDim = focusDepotId
        ? (focusDepotId !== dp.id ? 1 : 0)
        : (focusLineId && !(dp.lineIds || []).includes(focusLineId) ? 1 : 0);
      const dimmed = focusDim || (highlightDiff && !changed ? 1 : 0);
      const meta = getStationStage(code);
      depotFeatures.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: dp.coord },
        properties: {
          kind: 'depot',
          id: dp.id,
          name: dp.name,
          lineLabel: dp.lineLabel,
          depotType: dp.type,
          status: code,
          statusLabel: meta.label,
          color: meta.color,
          stroke: '#1E293B',
          dimmed,
          changed,
        },
      });
      if (dp.leadTrack && dp.leadTrack.length >= 2) {
        leadTrackFeatures.push({
          type: 'Feature',
          geometry: { type: 'LineString', coordinates: dp.leadTrack },
          properties: {
            kind: 'depot_lead',
            id: dp.id,
            name: dp.name,
            color: meta.color === '#FFFFFF' ? '#64748B' : meta.color,
            dimmed,
            changed,
          },
        });
      }
    }

    for (const rn of data.renovations || []) {
      const h = rn.history[snapId] || {};
      const rMeta = RENO_STAGES[h.stage] || RENO_STAGES.in_progress;
      const changed = highlightDiff && diff && diff.renovations.has(rn.id) ? 1 : 0;
      const corridors = (rn.corridors && rn.corridors.length)
        ? rn.corridors
        : (rn.corridor && rn.corridor.length >= 2 ? [rn.corridor] : []);
      for (const corr of corridors) {
        if (!corr || corr.length < 2) continue;
        renoCorridorFeatures.push({
          type: 'Feature',
          geometry: { type: 'LineString', coordinates: corr },
          properties: {
            kind: 'renovation',
            id: rn.id,
            name: rn.name,
            lineName: rn.lineName,
            renoType: rn.renoType,
            stage: h.stage,
            stageLabel: rMeta.label,
            color: rMeta.color,
            lineColor: rn.color,
            changed,
          },
        });
      }
      renoPointFeatures.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: rn.coord },
        properties: {
          kind: 'renovation',
          id: rn.id,
          name: rn.name,
          shortLabel: rn.lineName + ' ' + rn.renoType.split('/')[0],
          lineName: rn.lineName,
          renoType: rn.renoType,
          stage: h.stage,
          stageLabel: rMeta.label,
          color: rMeta.color,
          changed,
        },
      });
    }

    return {
      twinFC: { type: 'FeatureCollection', features: twinFeatures },
      singleFC: { type: 'FeatureCollection', features: singleFeatures },
      stationsFC: { type: 'FeatureCollection', features: stationFeatures },
      depotsFC: { type: 'FeatureCollection', features: depotFeatures },
      leadTracksFC: { type: 'FeatureCollection', features: leadTrackFeatures },
      renoCorridorsFC: { type: 'FeatureCollection', features: renoCorridorFeatures },
      renoPointsFC: { type: 'FeatureCollection', features: renoPointFeatures },
    };
  }

  function computeLineBounds(line, depots) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const eat = (c) => {
      if (c[0] < minX) minX = c[0];
      if (c[0] > maxX) maxX = c[0];
      if (c[1] < minY) minY = c[1];
      if (c[1] > maxY) maxY = c[1];
    };
    for (const st of line.stations || []) eat(st.coord);
    for (const iv of line.intervals || []) {
      for (const c of iv.coords || []) eat(c);
    }
    for (const dp of depots || []) {
      if ((dp.lineIds || []).includes(line.id)) eat(dp.coord);
    }
    if (!isFinite(minX)) return null;
    return [[minX, minY], [maxX, maxY]];
  }

  // =========================================================================
  // 连续日期事件时间线引擎 & 盾构区间定向动态填满插值（A17）
  // =========================================================================
  const EPOCH_MS = Date.UTC(2020, 0, 1);
  const DAY_MS = 86400000;

  function parseDateToDays(str, isSnapMonth) {
    if (typeof str === 'number' && isFinite(str)) return str;
    if (!str) return null;
    const m = String(str).trim().match(/^(\d{4})[.\-\/](\d{1,2})(?:[.\-\/](\d{1,2}))?/);
    if (!m) return null;
    const y = parseInt(m[1], 10);
    const mo = Math.max(1, Math.min(12, parseInt(m[2], 10)));
    const da = m[3] ? Math.max(1, Math.min(31, parseInt(m[3], 10))) : (isSnapMonth ? 28 : 15);
    return Math.round((Date.UTC(y, mo - 1, da) - EPOCH_MS) / DAY_MS);
  }

  function daysToYmd(days) {
    const dt = new Date(EPOCH_MS + Math.round(days) * DAY_MS);
    const y = dt.getUTCFullYear();
    const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const d = String(dt.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function daysToDisplay(days) {
    const dt = new Date(EPOCH_MS + Math.round(days) * DAY_MS);
    const y = dt.getUTCFullYear();
    const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const d = String(dt.getUTCDate()).padStart(2, '0');
    return `${y}.${m}.${d}`;
  }

  function getSnapDayTable(data) {
    if (data._snapDayTable) return data._snapDayTable;
    const tbl = (data.snapshots || []).map((s) => ({
      id: s.id,
      shortLabel: s.shortLabel || s.id,
      days: parseDateToDays(s.id, true),
    }));
    data._snapDayTable = tbl;
    return tbl;
  }

  function snapIdForDays(data, days) {
    const tbl = getSnapDayTable(data);
    if (!tbl.length) return '2026-11';
    let best = tbl[0].id;
    for (let i = 0; i < tbl.length; i++) {
      if (tbl[i].days <= days) best = tbl[i].id;
      else break;
    }
    return best;
  }

  /**
   * 计算 Web Mercator 地图平面上的顺时针方位角（度，0=正北，90=正东，180=正南，270=正西）
   * 供 MapLibre symbol icon-rotate 精确对齐盾构机掘进方向
   */
  function computeSegmentBearing(a, b) {
    if (!a || !b) return 0;
    const midLatRad = ((a[1] + b[1]) * 0.5) * Math.PI / 180;
    const dx = (b[0] - a[0]) * Math.cos(midLatRad);
    const dy = b[1] - a[1];
    if (Math.abs(dx) < 1e-12 && Math.abs(dy) < 1e-12) return 0;
    return Math.round(((Math.atan2(dx, dy) * 180 / Math.PI) + 360) % 360 * 10) / 10;
  }

  /**
   * 沿真实弯曲折线按比例 frac ∈ [0, 1] 定向裁切：
   *   reverseDir=false: 从起点向终点掘进（上行/单洞）
   *   reverseDir=true:  从终点向起点掘进（下行反向掘进）
   * 返回 { doneCoords, remCoords, headCoord, bearing }
   */
  function slicePolylineByFrac(coords, frac, reverseDir) {
    if (!coords || coords.length < 2) {
      return { doneCoords: coords || [], remCoords: [], headCoord: (coords && coords[0]) || [121.47, 31.20], bearing: 0 };
    }
    const pts = reverseDir ? coords.slice().reverse() : coords;
    const f = Math.max(0, Math.min(1, frac));
    if (f <= 0) {
      return { doneCoords: [], remCoords: reverseDir ? pts.slice().reverse() : pts, headCoord: pts[0], bearing: computeSegmentBearing(pts[0], pts[1]) };
    }
    if (f >= 1) {
      const n = pts.length;
      return { doneCoords: reverseDir ? pts.slice().reverse() : pts, remCoords: [], headCoord: pts[n - 1], bearing: computeSegmentBearing(pts[n - 2], pts[n - 1]) };
    }

    const lens = [0];
    for (let i = 1; i < pts.length; i++) {
      const dx = pts[i][0] - pts[i - 1][0];
      const dy = pts[i][1] - pts[i - 1][1];
      lens.push(lens[i - 1] + Math.hypot(dx, dy));
    }
    const total = lens[lens.length - 1];
    if (total <= 0) {
      return { doneCoords: [pts[0], pts[pts.length - 1]], remCoords: [], headCoord: pts[pts.length - 1], bearing: 0 };
    }

    const target = f * total;
    let cutIdx = 1;
    while (cutIdx < lens.length - 1 && lens[cutIdx] < target) cutIdx++;
    const segL = lens[cutIdx] - lens[cutIdx - 1];
    const t = segL > 0 ? (target - lens[cutIdx - 1]) / segL : 0;
    const a = pts[cutIdx - 1];
    const b = pts[cutIdx];
    const head = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
    const bearing = computeSegmentBearing(a, b);

    const doneCoords = pts.slice(0, cutIdx);
    doneCoords.push(head);
    const remCoords = [head].concat(pts.slice(cutIdx));
    // 保持输出折线始终与原始 iv.coords 同向，防止 MapLibre line-offset 在反向掘进(down)时翻到另一侧轨道！
    if (reverseDir) {
      doneCoords.reverse();
      remCoords.reverse();
    }
    return { doneCoords, remCoords, headCoord: head, bearing };
  }

  const VERB_TO_STATION_STAGE = {
    '进场开工': 'site_prep',
    '围护/地墙': 'enclosure',
    '基坑开挖': 'excavation',
    '基坑封底': 'backfill',
    '主体封顶': 'capped',
    '联调/热滑': 'prep_ops',
    '开通运营': 'operating',
  };

  function buildStationSchedule(st, data) {
    if (st._sched) return st._sched;
    const tbl = getSnapDayTable(data);
    const points = [];
    const h = st.history || {};
    const allOperating = tbl.length > 0 && tbl.every((s) => h[s.id] === 'operating');
    if (allOperating) {
      st._sched = { allOperating: true, steps: [{ days: -99999, code: 'operating', rank: 8 }] };
      return st._sched;
    }

    // 1) 从快照提取各阶段首次达成边界（相邻两期快照间作为上限/下限）
    let prevRank = -1;
    const maxSnapRank = Math.max(0, ...tbl.map((s) => getStationStage(h[s.id]).rank));
    for (let i = 0; i < tbl.length; i++) {
      const code = h[tbl[i].id];
      const r = getStationStage(code).rank;
      if (r > prevRank && r > 0) {
        // 若上一快照较低，说明跃迁发生在上期与本期之间，默认放在区间65%处，若微博有精确日期则会更早/更准触发
        const d = i === 0 ? tbl[i].days : Math.round(tbl[i - 1].days + (tbl[i].days - tbl[i - 1].days) * 0.65);
        points.push({ days: d, code, rank: r, exact: false });
        prevRank = r;
      }
    }
    // 2) 融合 @J_C_Y114 微博精确日期事件（不超过该工点历史最高阶段）
    for (const ev of st.events || []) {
      const mapped = VERB_TO_STATION_STAGE[ev.m];
      if (!mapped) continue;
      const r = getStationStage(mapped).rank;
      if (r > maxSnapRank) continue;
      const d = parseDateToDays(ev.d, false);
      if (d != null) points.push({ days: d, code: mapped, rank: r, exact: true });
    }
    points.sort((a, b) => a.days - b.days || a.rank - b.rank);
    // 保证严格单调递增
    const steps = [];
    let curMax = 0;
    for (const p of points) {
      if (p.rank > curMax) {
        steps.push(p);
        curMax = p.rank;
      }
    }
    st._sched = { allOperating: false, steps };
    return st._sched;
  }

  function evaluateStationAtDays(st, data, days) {
    const sc = buildStationSchedule(st, data);
    if (sc.allOperating) return 'operating';
    let code = 'unstarted';
    for (let i = 0; i < sc.steps.length; i++) {
      if (sc.steps[i].days <= days) code = sc.steps[i].code;
      else break;
    }
    return code;
  }

  function buildTrackSchedule(iv, side, data) {
    const cacheKey = side === 'down' ? '_schedDown' : '_schedUp';
    if (iv[cacheKey]) return iv[cacheKey];
    const tbl = getSnapDayTable(data);
    const h = iv.history || {};
    const sideTbm = (iv.tbm && iv.tbm[side]) || (side === 'down' && iv.boreType !== 'twin' && iv.tbm && iv.tbm.up) || {};
    const tbmName = sideTbm.tbm || sideTbm.name || '';

    // 定位各关键阶段首次出现在快照中的窗口
    const firstSnapDay = (minRank) => {
      for (let i = 0; i < tbl.length; i++) {
        const rec = h[tbl[i].id];
        const code = rec ? (side === 'down' ? rec.down : rec.up) : 'not_started';
        if (getIntervalStage(code).rank >= minRank) {
          return { idx: i, snapDays: tbl[i].days, prevDays: i > 0 ? tbl[i - 1].days : tbl[i].days - 120 };
        }
      }
      return null;
    };

    const maxRank = Math.max(0, ...tbl.map((s) => {
      const rec = h[s.id];
      return getIntervalStage(rec ? (side === 'down' ? rec.down : rec.up) : 'not_started').rank;
    }));

    // 提取精确日期（优先 tbm 精确字段，其次区间微博事件，最后快照插值）
    let entryDays = parseDateToDays(sideTbm.entry, false);
    let launchDays = parseDateToDays(sideTbm.launch, false);
    let btDays = parseDateToDays(sideTbm.breakthrough, false);
    let trackDays = null;
    let energDays = null;
    let openDays = null;

    for (const ev of iv.events || []) {
      const d = parseDateToDays(ev.d, false);
      if (d == null) continue;
      if (ev.m === '盾构进场/下井' && entryDays == null) entryDays = d;
      if (ev.m === '盾构始发' && launchDays == null) launchDays = d;
      if (ev.m === '贯通/合龙' && btDays == null) btDays = d;
      if (ev.m === '轨通/铺轨' && trackDays == null) trackDays = d;
      if (ev.m === '电通/送电' && energDays == null) energDays = d;
      if (ev.m === '开通运营' && openDays == null) openDays = d;
    }

    const wShaft = firstSnapDay(1);
    const wBore = firstSnapDay(2);
    const wBt = firstSnapDay(3);
    const wTrack = firstSnapDay(4);
    const wEnerg = firstSnapDay(5);
    const wOpen = firstSnapDay(6);

    if (maxRank >= 1 && entryDays == null && wShaft) {
      entryDays = Math.round(wShaft.prevDays + (wShaft.snapDays - wShaft.prevDays) * 0.45);
    }
    if (maxRank >= 2 && launchDays == null && wBore) {
      launchDays = Math.round(wBore.prevDays + (wBore.snapDays - wBore.prevDays) * 0.35);
    }
    if (maxRank >= 3 && btDays == null && wBt) {
      btDays = Math.round(wBt.prevDays + (wBt.snapDays - wBt.prevDays) * 0.65);
    }
    if (maxRank >= 4 && trackDays == null && wTrack) {
      trackDays = Math.round(wTrack.prevDays + (wTrack.snapDays - wTrack.prevDays) * 0.55);
    }
    if (maxRank >= 5 && energDays == null && wEnerg) {
      energDays = Math.round(wEnerg.prevDays + (wEnerg.snapDays - wEnerg.prevDays) * 0.60);
    }
    if (maxRank >= 6 && openDays == null && wOpen) {
      openDays = Math.round(wOpen.prevDays + (wOpen.snapDays - wOpen.prevDays) * 0.70);
    }

    // 保证阶段时间单调合理（始发 >= 下井，贯通 >= 始发 + 30天 等）
    if (entryDays != null && launchDays != null && entryDays > launchDays) entryDays = launchDays - 25;
    if (launchDays != null && btDays != null && btDays <= launchDays) launchDays = btDays - 150;
    if (entryDays == null && launchDays != null) entryDays = launchDays - 30;
    if (btDays != null && trackDays != null && trackDays < btDays) trackDays = btDays + 45;
    if (trackDays != null && energDays != null && energDays < trackDays) energDays = trackDays + 30;
    if (energDays != null && openDays != null && openDays < energDays) openDays = energDays + 30;

    // 针对已处于掘进中但最新快照尚未贯通的区间，估算合理掘进工期（约 240 天，用于动态平滑推进且封顶 0.88）
    const lastDays = tbl.length ? tbl[tbl.length - 1].days : parseDateToDays('2026-11-28', false);
    const estDuration = (launchDays != null && btDays != null)
      ? Math.max(30, btDays - launchDays)
      : Math.max(180, (lastDays - (launchDays || lastDays)) + 90);

    const sched = { maxRank, tbmName, entryDays, launchDays, btDays, trackDays, energDays, openDays, estDuration };
    iv[cacheKey] = sched;
    return sched;
  }

  function evaluateTrackAtDays(iv, side, data, days) {
    const sc = buildTrackSchedule(iv, side, data);
    if (sc.maxRank === 0) {
      return { status: 'not_started', progress: 0, tbmName: sc.tbmName, recentlyEntered: false };
    }
    if (sc.maxRank >= 6 && sc.openDays != null && days >= sc.openDays) {
      return { status: 'operating', progress: 1, tbmName: sc.tbmName, recentlyEntered: false };
    }
    if (sc.maxRank >= 5 && sc.energDays != null && days >= sc.energDays) {
      return { status: 'energized', progress: 1, tbmName: sc.tbmName, recentlyEntered: false };
    }
    if (sc.maxRank >= 4 && sc.trackDays != null && days >= sc.trackDays) {
      return { status: 'track_laid', progress: 1, tbmName: sc.tbmName, recentlyEntered: false };
    }
    if (sc.maxRank >= 3 && sc.btDays != null && days >= sc.btDays) {
      return { status: 'breakthrough', progress: 1, tbmName: sc.tbmName, recentlyEntered: false };
    }
    if (sc.maxRank >= 2 && sc.launchDays != null && days >= sc.launchDays) {
      let prog;
      if (sc.maxRank >= 3 && sc.btDays != null) {
        prog = Math.max(0.04, Math.min(0.98, (days - sc.launchDays) / Math.max(1, sc.btDays - sc.launchDays)));
      } else {
        prog = Math.max(0.06, Math.min(0.88, (days - sc.launchDays) / Math.max(120, sc.estDuration)));
      }
      return { status: 'boring', progress: prog, tbmName: sc.tbmName, recentlyEntered: false };
    }
    if (sc.maxRank >= 1 && sc.entryDays != null && days >= sc.entryDays) {
      return {
        status: 'shaft_ready',
        progress: 0,
        tbmName: sc.tbmName,
        recentlyEntered: (days - sc.entryDays) <= 60,
      };
    }
    return { status: 'not_started', progress: 0, tbmName: sc.tbmName, recentlyEntered: false };
  }

  function isLineStartedAtDays(line, data, days) {
    for (const st of line.stations || []) {
      const sc = buildStationSchedule(st, data);
      if (sc.allOperating) continue;
      if (getStationStage(evaluateStationAtDays(st, data, days)).rank >= 1) return true;
    }
    for (const iv of line.intervals || []) {
      if (getIntervalStage(evaluateTrackAtDays(iv, 'up', data, days).status).rank >= 1) return true;
      if (iv.boreType === 'twin' && getIntervalStage(evaluateTrackAtDays(iv, 'down', data, days).status).rank >= 1) return true;
    }
    return false;
  }

  function isLineOpenedAtDays(line, data, days) {
    if (!line || !line.openedDate) return false;
    const od = parseDateToDays(line.openedDate, false);
    return od != null && days >= od;
  }

  function toIdSet(val) {
    if (!val) return null;
    if (val instanceof Set) return val.size > 0 ? val : null;
    if (Array.isArray(val) && val.length > 0) return new Set(val);
    return null;
  }

  /**
   * 计算单条线路在指定日期的「当前在建里程」：
   * - 若已开通（days >= openedDate），不再计入在建里程（km = 0, isOpened = true）
   * - 若尚未开工，km = 0
   * - 若存在分段开工信息（sections），仅累加已开工分段里程（例如南枫线仅统计已开工先行段/金山段，21/20/19号线按分段开工日期累加）
   */
  function computeLineActiveKmAtDays(line, data, dateOrDays) {
    const days = parseDateToDays(dateOrDays, false);
    const fullKm = Number(line && line.lengthKm) || 0;
    if (!line) return { km: 0, fullKm: 0, isOpened: false, started: false, isPartial: false, activeSections: [] };
    if (isLineOpenedAtDays(line, data, days)) {
      return { km: 0, fullKm, isOpened: true, started: true, isPartial: false, activeSections: [] };
    }
    const started = isLineStartedAtDays(line, data, days);
    if (!started) {
      return { km: 0, fullKm, isOpened: false, started: false, isPartial: false, activeSections: [] };
    }
    if (Array.isArray(line.sections) && line.sections.length > 0) {
      let sum = 0;
      const activeSections = [];
      for (const sec of line.sections) {
        const sd = parseDateToDays(sec.start, false);
        const ed = sec.end ? parseDateToDays(sec.end, false) : null;
        if (sd != null && days >= sd && (ed == null || days < ed)) {
          sum += Number(sec.km) || 0;
          activeSections.push(sec);
        }
      }
      if (sum <= 0 && activeSections.length === 0) {
        // 已有站点/区间进入施工但早于首分段标注日时，计入首分段避免口径矛盾
        sum = Number(line.sections[0].km) || 0;
        activeSections.push(line.sections[0]);
      }
      const km = Math.round(sum * 10) / 10;
      return {
        km,
        fullKm,
        isOpened: false,
        started: true,
        isPartial: km < fullKm - 0.15,
        activeSections,
      };
    }
    return {
      km: Math.round(fullKm * 10) / 10,
      fullKm,
      isOpened: false,
      started: true,
      isPartial: false,
      activeSections: [],
    };
  }

  function isOutsideShanghaiLine(line) {
    if (!line) return false;
    if (line.region === 'outside') return true;
    if (line.region === 'shanghai') return false;
    return line.category === '环沪城际';
  }

  /**
   * 计算顶端看板（在建总里程 + 上海市内/市外拆分 + 盾构掘进条数 + 分类里程 + 部分段标注 + 关键节点列表）
   */
  function computeTopHudAtDays(data, dateOrDays, opts) {
    const o = opts || {};
    const days = parseDateToDays(dateOrDays, false);
    const categoryFilter = o.categoryFilter || 'all';
    const focusLineId = o.focusLineId || null;
    const selectedSet = toIdSet(o.selectedLineIds);

    let totalKm = 0;
    let shanghaiKm = 0;
    let outsideKm = 0;
    let openedKm = 0;
    let activeLineCount = 0;
    let openedLineCount = 0;
    let shieldBoring = 0;
    let shieldBoringTwin = 0;
    let shieldBoringSingleBore = 0;
    let shieldBoringShanghai = 0;
    let shieldBoringOutside = 0;
    let nonShieldBoring = 0;
    let totalBoring = 0;
    const byCat = { '市区地铁': 0, '市域铁路': 0, '环沪城际': 0 };
    const activeLines = [];
    const partialLines = [];
    const scopeLines = [];

    for (const ln of (data && data.lines) || []) {
      if (selectedSet) {
        if (!selectedSet.has(ln.id)) continue;
      } else if (categoryFilter !== 'all' && ln.category !== categoryFilter) {
        continue;
      }
      scopeLines.push(ln);
      const info = computeLineActiveKmAtDays(ln, data, days);
      const isOutside = isOutsideShanghaiLine(ln);
      if (info.isOpened) {
        openedLineCount++;
        openedKm += info.fullKm;
      } else if (info.started) {
        if (info.km > 0) {
          activeLineCount++;
          totalKm += info.km;
          if (isOutside) outsideKm += info.km;
          else shanghaiKm += info.km;
          if (ln.category in byCat) byCat[ln.category] += info.km;
          activeLines.push({
            id: ln.id,
            shortName: ln.shortName,
            color: ln.color,
            km: info.km,
            fullKm: info.fullKm,
            isPartial: info.isPartial,
            isOutside,
          });
          if (info.isPartial) {
            partialLines.push({
              id: ln.id,
              shortName: ln.shortName,
              km: info.km,
              fullKm: info.fullKm,
              secNames: info.activeSections.map((s) => s.name),
            });
          }
        }
        for (const iv of ln.intervals || []) {
          const isTwin = iv.boreType === 'twin';
          const isSingleBore = iv.boreType === 'single_bore_double';
          const isShield = isTwin || isSingleBore;
          const sides = isTwin ? ['up', 'down'] : ['up'];
          for (const side of sides) {
            if (evaluateTrackAtDays(iv, side, data, days).status === 'boring') {
              totalBoring++;
              if (isShield) {
                shieldBoring++;
                if (isTwin) shieldBoringTwin++;
                else shieldBoringSingleBore++;
                if (isOutside) shieldBoringOutside++;
                else shieldBoringShanghai++;
              } else {
                nonShieldBoring++;
              }
            }
          }
        }
      }
    }

    const round1 = (v) => Math.round(v * 10) / 10;
    totalKm = round1(totalKm);
    shanghaiKm = round1(shanghaiKm);
    outsideKm = round1(outsideKm);
    openedKm = round1(openedKm);
    for (const k of Object.keys(byCat)) byCat[k] = round1(byCat[k]);

    // 关键节点：勾选1~4条线或聚焦单线时展示每条线的完整 7 节点进度链；全网模式展示截至当日最新达成的各线关键节点
    let milestoneLines = [];
    if (selectedSet && selectedSet.size >= 1 && selectedSet.size <= 4) {
      milestoneLines = scopeLines;
    } else if (focusLineId) {
      const f = (data.lines || []).find((l) => l.id === focusLineId);
      if (f) milestoneLines = [f];
    }

    const focusedMilestones = milestoneLines.map((ln) => {
      const kmInfo = computeLineActiveKmAtDays(ln, data, days);
      const items = (ln.milestones || []).map((ms) => {
        const md = ms.d ? parseDateToDays(ms.d, false) : null;
        const done = md != null && days >= md;
        const isRecent = done && (days - md) <= 45;
        return {
          k: ms.k,
          label: ms.label,
          date: ms.d || null,
          days: md,
          done,
          isRecent,
          note: ms.note || '',
          eta: ms.eta || '',
          weiboId: ms.w || null,
        };
      });
      return {
        lineId: ln.id,
        shortName: ln.shortName,
        name: ln.name,
        color: ln.color,
        km: kmInfo.km,
        fullKm: kmInfo.fullKm,
        isPartial: kmInfo.isPartial,
        isOpened: kmInfo.isOpened,
        started: kmInfo.started,
        items,
      };
    });

    const recentMilestones = [];
    if (!focusedMilestones.length) {
      for (const ln of scopeLines) {
        for (const ms of ln.milestones || []) {
          if (!ms.d) continue;
          const md = parseDateToDays(ms.d, false);
          if (md == null || md > days) continue;
          recentMilestones.push({
            lineId: ln.id,
            shortName: ln.shortName,
            color: ln.color,
            k: ms.k,
            label: ms.label,
            date: ms.d,
            days: md,
            note: ms.note || '',
            weiboId: ms.w || null,
            isOpenedLine: isLineOpenedAtDays(ln, data, days),
          });
        }
      }
      recentMilestones.sort((a, b) => b.days - a.days);
    }

    const scopeLabel = selectedSet
      ? `分线演进（已选 ${selectedSet.size} 条）`
      : (categoryFilter !== 'all' ? `${categoryFilter}在建` : '全网在建');

    return {
      days,
      dateDisplay: daysToDisplay(days),
      scopeLabel,
      totalKm,
      shanghaiKm,
      outsideKm,
      openedKm,
      activeLineCount,
      openedLineCount,
      shieldBoring,
      shieldBoringTwin,
      shieldBoringSingleBore,
      shieldBoringShanghai,
      shieldBoringOutside,
      nonShieldBoring,
      totalBoring,
      byCat,
      activeLines,
      partialLines,
      focusedMilestones,
      recentMilestones: recentMilestones.slice(0, 12),
    };
  }

  /**
   * 连续日期版 GeoJSON 生成器：支持盾构掘进按方向动态填满区间 + 盾构机实时刀盘点位 + 多线勾选过滤 + 精确日期 KPI
   */
  function buildMapGeoJSONAtDate(data, dateOrDays, opts) {
    const o = opts || {};
    const days = parseDateToDays(dateOrDays, false);
    const snapId = snapIdForDays(data, days);
    const focusLineId = o.focusLineId || null;
    const focusDepotId = o.focusDepotId || null;
    const categoryFilter = o.categoryFilter || 'all';
    const selectedSet = toIdSet(o.selectedLineIds);
    const diff = o.diff || null;
    const highlightDiff = !!(o.highlightDiff && diff && diff.prevSnapId);

    const twinFeatures = [];
    const singleFeatures = [];
    const stationFeatures = [];
    const depotFeatures = [];
    const leadTrackFeatures = [];
    const renoCorridorFeatures = [];
    const renoPointFeatures = [];
    const tbmHeadFeatures = [];

    let lineCount = 0, completedLineCount = 0;
    let stTotal = 0, stCapped = 0, trackTotal = 0, trackDone = 0, trackBoring = 0;

    const visibleLineIds = new Set();
    const activeUnderConstIds = new Set();

    for (const ln of data.lines || []) {
      if (selectedSet) {
        if (!selectedSet.has(ln.id)) continue;
      } else if (categoryFilter !== 'all' && ln.category !== categoryFilter) {
        continue;
      }
      if (!isLineStartedAtDays(ln, data, days)) continue;
      visibleLineIds.add(ln.id);
      const isOpened = isLineOpenedAtDays(ln, data, days);
      if (isOpened) completedLineCount++;
      else {
        lineCount++;
        activeUnderConstIds.add(ln.id);
      }
      const baseDimmed = (focusDepotId || (focusLineId && focusLineId !== ln.id)) ? 1 : 0;

      for (const iv of ln.intervals || []) {
        const ivDiff = diff && diff.intervalTracks ? diff.intervalTracks.get(iv.id) : null;
        if (iv.boreType === 'twin') {
          const upS = evaluateTrackAtDays(iv, 'up', data, days);
          const dnS = evaluateTrackAtDays(iv, 'down', data, days);
          const upMeta = getIntervalStage(upS.status);
          const dnMeta = getIntervalStage(dnS.status);
          if (!isOpened) {
            for (const s of [upS, dnS]) {
              trackTotal++;
              const r = getIntervalStage(s.status).rank;
              if (r >= 3) trackDone++;
              else if (r === 2) trackBoring++;
            }
          }
          const asymmetric = upS.status !== dnS.status ? 1 : 0;

          const pushTwinTrack = (trackSide, trState, trMeta, otherMeta, reverseDir, changedFlag) => {
            const effDim = baseDimmed || (highlightDiff && !changedFlag ? 1 : 0);
            const baseProps = {
              kind: 'interval', id: iv.id, lineId: ln.id, lineName: ln.shortName, lineColor: ln.color,
              name: iv.name, from: iv.from, to: iv.to, boreType: iv.boreType,
              track: trackSide, trackLabel: trackSide === 'up' ? '上行/左线' : '下行/右线',
              status: trState.status, statusLabel: trMeta.label,
              otherLabel: otherMeta.label, asymmetric, dimmed: effDim, changed: changedFlag,
              progressPct: Math.round(trState.progress * 100),
              tbmName: trState.tbmName || '',
            };
            if (trState.status === 'boring' && trState.progress > 0 && trState.progress < 1) {
              const sliced = slicePolylineByFrac(iv.coords, trState.progress, reverseDir);
              if (sliced.remCoords.length >= 2) {
                twinFeatures.push({
                  type: 'Feature',
                  geometry: { type: 'LineString', coordinates: sliced.remCoords },
                  properties: { ...baseProps, color: '#F1F5F9', isGuide: 1 },
                });
              }
              if (sliced.doneCoords.length >= 2) {
                twinFeatures.push({
                  type: 'Feature',
                  geometry: { type: 'LineString', coordinates: sliced.doneCoords },
                  properties: { ...baseProps, color: '#FACC15', isGuide: 0 },
                });
              }
              tbmHeadFeatures.push({
                type: 'Feature',
                geometry: { type: 'Point', coordinates: sliced.headCoord },
                properties: {
                  kind: 'tbm_head', id: iv.id + ':' + trackSide, ivId: iv.id, lineId: ln.id,
                  lineName: ln.shortName, ivName: iv.name, track: trackSide,
                  tbmName: trState.tbmName || '',
                  progressPct: Math.round(trState.progress * 100),
                  label: (trState.tbmName ? trState.tbmName + ' ' : '') + Math.round(trState.progress * 100) + '%',
                  mode: 'boring', color: '#F59E0B', bearing: sliced.bearing, dimmed: effDim,
                },
              });
            } else {
              twinFeatures.push({
                type: 'Feature',
                geometry: { type: 'LineString', coordinates: iv.coords },
                properties: { ...baseProps, color: trMeta.color, isGuide: 0 },
              });
              if (trState.status === 'shaft_ready' && trState.recentlyEntered) {
                const startPt = reverseDir ? iv.coords[iv.coords.length - 1] : iv.coords[0];
                const nextPt = reverseDir
                  ? (iv.coords[iv.coords.length - 2] || startPt)
                  : (iv.coords[1] || startPt);
                tbmHeadFeatures.push({
                  type: 'Feature',
                  geometry: { type: 'Point', coordinates: startPt },
                  properties: {
                    kind: 'tbm_head', id: iv.id + ':' + trackSide, ivId: iv.id, lineId: ln.id,
                    lineName: ln.shortName, ivName: iv.name, track: trackSide,
                    tbmName: trState.tbmName || '',
                    progressPct: 0,
                    label: (trState.tbmName ? trState.tbmName + ' ' : '') + '下井',
                    mode: 'shaft_ready', color: '#3B82F6', bearing: computeSegmentBearing(startPt, nextPt), dimmed: effDim,
                  },
                });
              }
            }
          };

          pushTwinTrack('up', upS, upMeta, dnMeta, false, highlightDiff && ivDiff && ivDiff.upChanged ? 1 : 0);
          pushTwinTrack('down', dnS, dnMeta, upMeta, true, highlightDiff && ivDiff && ivDiff.downChanged ? 1 : 0);
        } else {
          const stS = evaluateTrackAtDays(iv, 'up', data, days);
          const stMeta = getIntervalStage(stS.status);
          if (!isOpened) {
            trackTotal++;
            const r = stMeta.rank;
            if (r >= 3) trackDone++;
            else if (r === 2) trackBoring++;
          }
          const sChanged = highlightDiff && ivDiff && (ivDiff.upChanged || ivDiff.downChanged) ? 1 : 0;
          const effDim = baseDimmed || (highlightDiff && !sChanged ? 1 : 0);
          const baseProps = {
            kind: 'interval', id: iv.id, lineId: ln.id, lineName: ln.shortName, lineColor: ln.color,
            name: iv.name, from: iv.from, to: iv.to, boreType: iv.boreType,
            boreLabel: getBoreMeta(iv.boreType).label, track: 'single',
            status: stS.status, statusLabel: stMeta.label, dimmed: effDim,
            changed: sChanged,
            progressPct: Math.round(stS.progress * 100),
            tbmName: stS.tbmName || '',
          };
          if (stS.status === 'boring' && stS.progress > 0 && stS.progress < 1) {
            const sliced = slicePolylineByFrac(iv.coords, stS.progress, false);
            if (sliced.remCoords.length >= 2) {
              singleFeatures.push({
                type: 'Feature',
                geometry: { type: 'LineString', coordinates: sliced.remCoords },
                properties: { ...baseProps, color: '#F1F5F9', isGuide: 1 },
              });
            }
            if (sliced.doneCoords.length >= 2) {
              singleFeatures.push({
                type: 'Feature',
                geometry: { type: 'LineString', coordinates: sliced.doneCoords },
                properties: { ...baseProps, color: '#FACC15', isGuide: 0 },
              });
            }
            tbmHeadFeatures.push({
              type: 'Feature',
              geometry: { type: 'Point', coordinates: sliced.headCoord },
              properties: {
                kind: 'tbm_head', id: iv.id + ':single', ivId: iv.id, lineId: ln.id,
                lineName: ln.shortName, ivName: iv.name, track: 'single',
                tbmName: stS.tbmName || '',
                progressPct: Math.round(stS.progress * 100),
                label: (stS.tbmName ? stS.tbmName + ' ' : '') + Math.round(stS.progress * 100) + '%',
                mode: 'boring', color: '#F59E0B', bearing: sliced.bearing, dimmed: effDim,
              },
            });
          } else {
            singleFeatures.push({
              type: 'Feature',
              geometry: { type: 'LineString', coordinates: iv.coords },
              properties: { ...baseProps, color: stMeta.color, isGuide: 0 },
            });
            if (stS.status === 'shaft_ready' && stS.recentlyEntered) {
              const startPt = iv.coords[0];
              const nextPt = iv.coords[1] || startPt;
              tbmHeadFeatures.push({
                type: 'Feature',
                geometry: { type: 'Point', coordinates: startPt },
                properties: {
                  kind: 'tbm_head', id: iv.id + ':single', ivId: iv.id, lineId: ln.id,
                  lineName: ln.shortName, ivName: iv.name, track: 'single',
                  tbmName: stS.tbmName || '',
                  progressPct: 0,
                  label: (stS.tbmName ? stS.tbmName + ' ' : '') + '下井',
                  mode: 'shaft_ready', color: '#3B82F6', bearing: computeSegmentBearing(startPt, nextPt), dimmed: effDim,
                },
              });
            }
          }
        }
      }

      for (const st of ln.stations || []) {
        const code = evaluateStationAtDays(st, data, days);
        const meta = getStationStageForType(code, st.stationType);
        if (!isOpened && code !== 'operating') {
          stTotal++;
          if (meta.rank >= STATION_STAGES.capped.rank) stCapped++;
        }
        const isElevated = st.stationType === 'elevated';
        const stChanged = highlightDiff && diff && diff.stations.has(st.id) ? 1 : 0;
        const stDim = baseDimmed || (highlightDiff && !stChanged ? 1 : 0);
        stationFeatures.push({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: st.coord },
          properties: {
            kind: 'station', id: st.id, lineId: ln.id, lineName: ln.shortName, lineColor: ln.color,
            name: st.name, stationType: st.stationType, status: code, statusLabel: meta.label,
            color: meta.color,
            stroke: isElevated ? '#1D4ED8' : (st.stationType === 'reserved' ? '#9333EA' : meta.stroke),
            isShaft: st.stationType === 'shaft' ? 1 : 0, dimmed: stDim,
            changed: stChanged,
          },
        });
      }
    }

    let depotTotal = 0, depotDone = 0;
    for (const dp of data.depots || []) {
      const matchSel = selectedSet ? (dp.lineIds || []).some((id) => selectedSet.has(id)) : true;
      if (!matchSel) continue;
      const matchCat = selectedSet ? true : (categoryFilter === 'all' || (dp.lineIds || []).some((id) => visibleLineIds.has(id)));
      if (!matchCat) continue;
      const code = evaluateStationAtDays(dp, data, days);
      const meta = getStationStage(code);
      const dpStarted = meta.rank >= 1;
      if (!dpStarted && !(dp.lineIds || []).some((id) => visibleLineIds.has(id))) continue;
      if (dpStarted || (dp.lineIds || []).some((id) => activeUnderConstIds.has(id))) {
        depotTotal++;
        if (meta.rank >= STATION_STAGES.capped.rank) depotDone++;
      }
      const changed = highlightDiff && diff && diff.depots.has(dp.id) ? 1 : 0;
      const focusDim = focusDepotId
        ? (focusDepotId !== dp.id ? 1 : 0)
        : (focusLineId && !(dp.lineIds || []).includes(focusLineId) ? 1 : 0);
      const dimmed = focusDim || (highlightDiff && !changed ? 1 : 0);
      depotFeatures.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: dp.coord },
        properties: {
          kind: 'depot', id: dp.id, name: dp.name, lineLabel: dp.lineLabel, depotType: dp.type,
          status: code, statusLabel: meta.label, color: meta.color, stroke: '#1E293B', dimmed, changed,
        },
      });
      if (dp.leadTrack && dp.leadTrack.length >= 2) {
        leadTrackFeatures.push({
          type: 'Feature',
          geometry: { type: 'LineString', coordinates: dp.leadTrack },
          properties: {
            kind: 'depot_lead', id: dp.id, name: dp.name,
            color: meta.color === '#FFFFFF' ? '#64748B' : meta.color, dimmed, changed,
          },
        });
      }
    }

    for (const rn of data.renovations || []) {
      const h = rn.history[snapId] || {};
      const rMeta = RENO_STAGES[h.stage] || RENO_STAGES.in_progress;
      const changed = highlightDiff && diff && diff.renovations.has(rn.id) ? 1 : 0;
      const corridors = (rn.corridors && rn.corridors.length)
        ? rn.corridors
        : (rn.corridor && rn.corridor.length >= 2 ? [rn.corridor] : []);
      for (const corr of corridors) {
        if (!corr || corr.length < 2) continue;
        renoCorridorFeatures.push({
          type: 'Feature',
          geometry: { type: 'LineString', coordinates: corr },
          properties: {
            kind: 'renovation', id: rn.id, name: rn.name, lineName: rn.lineName,
            renoType: rn.renoType, stage: h.stage, stageLabel: rMeta.label,
            color: rMeta.color, lineColor: rn.color, changed,
          },
        });
      }
      renoPointFeatures.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: rn.coord },
        properties: {
          kind: 'renovation', id: rn.id, name: rn.name,
          shortLabel: rn.lineName + ' ' + rn.renoType.split('/')[0],
          lineName: rn.lineName, renoType: rn.renoType, stage: h.stage, stageLabel: rMeta.label,
          color: rMeta.color, changed,
        },
      });
    }

    let trainDelivered = 0, trainTotal = 0;
    for (const rs of data.rollingStock || []) {
      const h = rs.history[snapId];
      if (!h) continue;
      trainDelivered += (h.delivered || 0);
      trainTotal += (h.total || 0);
    }

    return {
      days,
      dateYmd: daysToYmd(days),
      snapId,
      twinFC: { type: 'FeatureCollection', features: twinFeatures },
      singleFC: { type: 'FeatureCollection', features: singleFeatures },
      stationsFC: { type: 'FeatureCollection', features: stationFeatures },
      depotsFC: { type: 'FeatureCollection', features: depotFeatures },
      leadTracksFC: { type: 'FeatureCollection', features: leadTrackFeatures },
      renoCorridorsFC: { type: 'FeatureCollection', features: renoCorridorFeatures },
      renoPointsFC: { type: 'FeatureCollection', features: renoPointFeatures },
      tbmHeadsFC: { type: 'FeatureCollection', features: tbmHeadFeatures },
      kpi: {
        lineCount, completedLineCount,
        stTotal, stCapped, stPct: stTotal ? Math.round((stCapped / stTotal) * 100) : 0,
        trackTotal, trackDone, trackBoring, trackPct: trackTotal ? Math.round((trackDone / trackTotal) * 100) : 0,
        depotTotal, depotDone, trainDelivered, trainTotal,
        activeTbmCount: tbmHeadFeatures.length,
      },
    };
  }

  /**
   * 构建全网（或筛选/勾选多线后）按精确日期排序的工程事件流（供时间线事件步进与实时动态滚动条使用）
   */
  function buildGlobalEventStream(data, categoryFilter, focusLineId, selectedLineIds) {
    const events = [];
    const seen = new Set();
    const minDays = parseDateToDays('2021-10-01', false);
    const selectedSet = toIdSet(selectedLineIds);

    const pushEv = (ev) => {
      if (ev.days == null || ev.days < minDays) return;
      const key = `${ev.days}|${ev.lineId}|${ev.featureId}|${ev.badge}`;
      if (seen.has(key)) return;
      seen.add(key);
      events.push(ev);
    };

    for (const ln of data.lines || []) {
      if (selectedSet) {
        if (!selectedSet.has(ln.id)) continue;
      } else {
        if (categoryFilter && categoryFilter !== 'all' && ln.category !== categoryFilter) continue;
        if (focusLineId && ln.id !== focusLineId) continue;
      }

      // 1) 区间盾构进场/始发/贯通精确事件（带盾构机名称！）
      for (const iv of ln.intervals || []) {
        const mid = iv.coords[Math.floor(iv.coords.length / 2)];
        const startPt = iv.coords[0];
        const endPt = iv.coords[iv.coords.length - 1];
        const sides = iv.boreType === 'twin' ? ['up', 'down'] : ['up'];
        for (const side of sides) {
          const s = iv.tbm && iv.tbm[side];
          if (!s) continue;
          const nm = s.tbm || s.name || '';
          const sideLbl = iv.boreType === 'twin' ? (side === 'up' ? '上行' : '下行') : '';
          const prefix = `${iv.name}${sideLbl ? ' ' + sideLbl : ''}${nm ? '「' + nm + '」' : ''}`;
          if (s.entry) {
            pushEv({ days: parseDateToDays(s.entry, false), date: s.entry, lineId: ln.id, lineName: ln.shortName, lineColor: ln.color, kind: 'interval', featureId: iv.id, coord: side === 'down' ? endPt : startPt, badge: '盾构下井', title: `${prefix}进场下井`, weiboId: null });
          }
          if (s.launch) {
            pushEv({ days: parseDateToDays(s.launch, false), date: s.launch, lineId: ln.id, lineName: ln.shortName, lineColor: ln.color, kind: 'interval', featureId: iv.id, coord: side === 'down' ? endPt : startPt, badge: '盾构始发', title: `${prefix}始发掘进`, weiboId: null });
          }
          if (s.breakthrough) {
            pushEv({ days: parseDateToDays(s.breakthrough, false), date: s.breakthrough, lineId: ln.id, lineName: ln.shortName, lineColor: ln.color, kind: 'interval', featureId: iv.id, coord: mid, badge: '区间贯通', title: `${prefix}顺利贯通`, weiboId: null });
          }
        }
        for (const ev of iv.events || []) {
          pushEv({ days: parseDateToDays(ev.d, false), date: ev.d, lineId: ln.id, lineName: ln.shortName, lineColor: ln.color, kind: 'interval', featureId: iv.id, coord: mid, badge: ev.m, title: `${iv.name} ${ev.t}`, weiboId: ev.w });
        }
      }

      // 2) 车站精确事件
      for (const st of ln.stations || []) {
        for (const ev of st.events || []) {
          if (!['进场开工', '围护/地墙', '基坑开挖', '基坑封底', '主体封顶', '开通运营'].includes(ev.m)) continue;
          pushEv({ days: parseDateToDays(ev.d, false), date: ev.d, lineId: ln.id, lineName: ln.shortName, lineColor: ln.color, kind: 'station', featureId: st.id, coord: st.coord, badge: ev.m, title: `${st.name} ${ev.t}`, weiboId: ev.w });
        }
      }

      // 3) 线路关键节点与开通大事记（招标/开工/洞通/轨通/电通/热滑/试运营）
      const midSt = ln.stations[Math.floor(ln.stations.length / 2)];
      const midCoord = midSt ? midSt.coord : [121.47, 31.20];
      for (const ms of ln.milestones || []) {
        if (!ms.d) continue;
        pushEv({
          days: parseDateToDays(ms.d, false),
          date: ms.d,
          lineId: ln.id,
          lineName: ln.shortName,
          lineColor: ln.color,
          kind: 'line',
          featureId: ln.id,
          coord: midCoord,
          badge: ms.label,
          title: `${ln.shortName} ${ms.note || ms.label}`,
          weiboId: ms.w || null,
        });
      }
      if (ln.openedDate) {
        pushEv({ days: parseDateToDays(ln.openedDate, false), date: ln.openedDate, lineId: ln.id, lineName: ln.shortName, lineColor: ln.color, kind: 'line', featureId: ln.id, coord: midCoord, badge: '试运营', title: `${ln.shortName}正式开通初期运营`, weiboId: null });
      }
      for (const ev of ln.events || []) {
        if (!['开通运营', '联调/热滑', '电通/送电', '轨通/铺轨', '安全评估', '盾构始发', '贯通/合龙'].includes(ev.m)) continue;
        pushEv({ days: parseDateToDays(ev.d, false), date: ev.d, lineId: ln.id, lineName: ln.shortName, lineColor: ln.color, kind: 'line', featureId: ln.id, coord: midCoord, badge: ev.m, title: ev.t, weiboId: ev.w });
      }
    }

    events.sort((a, b) => a.days - b.days || (b.weiboId ? 1 : 0) - (a.weiboId ? 1 : 0));
    return events;
  }

  return {
    STATION_STAGES,
    INTERVAL_STAGES,
    BORE_TYPES,
    VEHICLE_STAGES,
    RENO_STAGES,
    getStationStage,
    getStationStageForType,
    getIntervalStage,
    getBoreMeta,
    getPrevSnapshotId,
    isLineStartedAt,
    isLineOpenedAt,
    getFirstStartedSnapshotId,
    findIntervalBetween,
    buildFeatureTimeline,
    computeSnapshotDiff,
    computeLineStats,
    computeNetworkKPIs,
    buildMapGeoJSON,
    computeLineBounds,
    parseDateToDays,
    daysToYmd,
    daysToDisplay,
    snapIdForDays,
    computeSegmentBearing,
    slicePolylineByFrac,
    evaluateStationAtDays,
    evaluateTrackAtDays,
    isLineStartedAtDays,
    isLineOpenedAtDays,
    isOutsideShanghaiLine,
    computeLineActiveKmAtDays,
    computeTopHudAtDays,
    buildMapGeoJSONAtDate,
    buildGlobalEventStream,
  };
});
