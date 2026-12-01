/**
 * jcy_chart.js — 复刻 @J_C_Y114 风格的上海轨道交通分线建设进度信息图 Canvas 渲染与高清 JPG 导出
 * 挂接 window.JCYChart；支持任意历史快照与 Diff 高亮，输出纯白底高清 JPG。
 * 全图采用动态多行折行与自适应行高/页眉/页脚高度，彻底消除省略号截断，完整呈现全部文字。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./construction_core.js'));
  } else {
    root.JCYChart = factory(root.ConstructionCore);
  }
})(typeof self !== 'undefined' ? self : this, function (C) {
  'use strict';

  // 严格匹配 @J_C_Y114 建设进度信息图原图三级字体体系：
  // 1) 主标题：方正正粗黑简体 (FZZhengHeiS-B-GB / FZZCH Web 子集)；2) 副标题/概览/标段/站名/图例标题：黑体(SimHei)；3) 工程细注/盾构机与日期标注/图例说明：宋体(SimSun)
  const FONT_TITLE = '"FZZhengHeiS-B-GB", "方正正粗黑简体", "FZZCHJW--GB1-0", "FZZCH Web", "Microsoft YaHei", sans-serif';
  const FONT_HEI = '"SimHei", "黑体", "Heiti SC", "STHeiti", "Microsoft YaHei", sans-serif';
  const FONT_SONG = '"SimSun", "宋体", "Songti SC", "STSong", "NSimSun", serif';

  let _watermarkTile = null;
  let _measureCtx = null;

  function getWatermarkTile() {
    if (_watermarkTile || typeof document === 'undefined') return _watermarkTile;
    const tile = document.createElement('canvas');
    tile.width = 440;
    tile.height = 240;
    const tctx = tile.getContext('2d');
    tctx.translate(220, 120);
    tctx.rotate(-0.34);
    tctx.fillStyle = 'rgba(15, 23, 42, 0.036)';
    tctx.font = `400 26px ${FONT_HEI}`;
    tctx.textAlign = 'center';
    tctx.fillText('上海轨交进度  @J_C_Y114', 0, 8);
    _watermarkTile = tile;
    return tile;
  }

  function getMeasureCtx() {
    if (_measureCtx) return _measureCtx;
    if (typeof document !== 'undefined') {
      const c = document.createElement('canvas');
      c.width = 16;
      c.height = 16;
      _measureCtx = c.getContext('2d');
      return _measureCtx;
    }
    // Node 环境估算（按汉字=1.0em, ASCII=0.56em）
    return {
      _fontSize: 16,
      set font(val) {
        const m = String(val).match(/(\d+(?:\.\d+)?)px/);
        this._fontSize = m ? parseFloat(m[1]) : 16;
      },
      measureText(str) {
        let w = 0;
        for (const ch of String(str || '')) {
          w += ch.charCodeAt(0) > 127 ? this._fontSize : this._fontSize * 0.56;
        }
        return { width: w };
      },
    };
  }

  // ---- 辅助：将 YYYY.MM(.DD) 与快照 YYYY-MM 比较，过滤掉晚于当前快照的未来日期 ----
  function isDateOnOrBeforeSnap(dateStr, snapId) {
    if (!dateStr) return false;
    const ym = String(dateStr).replace(/[/-]/g, '.').slice(0, 7);
    const snapYm = String(snapId || '2099-12').replace('-', '.').slice(0, 7);
    return ym <= snapYm;
  }

  // ---- 辅助：格式化单条轨的盾构机 + 进场/始发/贯通微注行（对齐 JCY 原图排版，支持窄列自动分行不截断） ----
  function formatTrackTbmLines(trackTbm, trackStage, snapId, narrow) {
    if (!trackTbm) return [];
    const r = C.getIntervalStage(trackStage).rank;
    if (r < C.INTERVAL_STAGES.shaft_ready.rank) return [];
    const lines = [];
    const tbmName = trackTbm.tbm || trackTbm.name || '';
    if (tbmName) lines.push(tbmName);
    const hasEntry = trackTbm.entry && isDateOnOrBeforeSnap(trackTbm.entry, snapId);
    const hasLaunch = trackTbm.launch && isDateOnOrBeforeSnap(trackTbm.launch, snapId) && r >= C.INTERVAL_STAGES.boring.rank;
    const hasBt = trackTbm.breakthrough && isDateOnOrBeforeSnap(trackTbm.breakthrough, snapId) && r >= C.INTERVAL_STAGES.breakthrough.rank;
    if (hasEntry && hasLaunch) {
      if (narrow) {
        lines.push(`进场${trackTbm.entry}`);
        lines.push(`始发${trackTbm.launch}`);
      } else {
        lines.push(`进${trackTbm.entry.slice(0, 7)} 始${trackTbm.launch.slice(0, 7)}`);
      }
    } else if (hasLaunch) {
      lines.push(`始发${trackTbm.launch}`);
    } else if (hasEntry) {
      lines.push(`进场${trackTbm.entry}`);
    }
    if (hasBt) lines.push(`贯通${trackTbm.breakthrough}`);
    return lines;
  }

  // ---- 辅助：绘制圆角矩形 ----
  function roundRect(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }

  // ---- 辅助：完整多行折行（零截断、绝不使用省略号） ----
  function wrapTextAll(ctx, text, maxW) {
    const s = String(text || '').trim();
    if (!s) return [];
    const limit = Math.max(24, maxW);
    const lines = [];
    let cur = '';
    for (const ch of s) {
      if (ch === '\n') {
        lines.push(cur);
        cur = '';
        continue;
      }
      if (ctx.measureText(cur + ch).width > limit && cur.length > 0) {
        lines.push(cur);
        cur = ch;
      } else {
        cur += ch;
      }
    }
    if (cur) lines.push(cur);
    return lines;
  }

  // ---- 辅助：单行自适应字号（仅用于主标题/右上徽标，绝不出现省略号） ----
  function fitFontSize(ctx, text, maxW, maxSize, minSize, fontFamily) {
    let sz = maxSize;
    while (sz > minSize) {
      ctx.font = `400 ${sz}px ${fontFamily}`;
      if (ctx.measureText(text).width <= maxW) return sz;
      sz -= 1;
    }
    return minSize;
  }

  // ---- 计算车站与区间统计细项（对齐 JCY 顶部「进度概览」条） ----
  function computeOverviewBreakdown(line, snapId) {
    const stCounts = { capped: 0, backfill: 0, excavation: 0, enclosure: 0, site_prep: 0, unstarted: 0, total: 0 };
    for (const st of line.stations || []) {
      const code = st.history[snapId];
      if (code === 'operating') continue;
      stCounts.total++;
      if (code === 'capped' || code === 'fitout' || code === 'prep_ops') stCounts.capped++;
      else if (code === 'backfill') stCounts.backfill++;
      else if (code === 'excavation') stCounts.excavation++;
      else if (code === 'enclosure') stCounts.enclosure++;
      else if (code === 'site_prep') stCounts.site_prep++;
      else stCounts.unstarted++;
    }
    const ivCounts = { done: 0, boring: 0, shaft: 0, not_started: 0, total: 0 };
    for (const iv of line.intervals || []) {
      const h = iv.history[snapId];
      const tracks = iv.boreType === 'twin' ? [h.up, h.down] : [h.up];
      for (const t of tracks) {
        ivCounts.total++;
        const r = C.getIntervalStage(t).rank;
        if (r >= C.INTERVAL_STAGES.breakthrough.rank) ivCounts.done++;
        else if (r === C.INTERVAL_STAGES.boring.rank) ivCounts.boring++;
        else if (r === C.INTERVAL_STAGES.shaft_ready.rank) ivCounts.shaft++;
        else ivCounts.not_started++;
      }
    }
    return { stCounts, ivCounts };
  }

  // ---- 按 J_C_Y114 习惯将长线路折成 1/2/3 行 ----
  function splitIntoRows(stations) {
    const n = stations.length;
    if (n <= 12) return [[0, n]];
    const rowCount = n <= 24 ? 2 : 3;
    const base = Math.ceil(n / rowCount);
    const rows = [];
    for (let r = 0; r < rowCount; r++) {
      const a = r * base;
      const b = Math.min(n, (r + 1) * base);
      if (a < b) rows.push([a, b]);
    }
    return rows;
  }

  // ---- 寻找与该线关联的车辆基地并匹配到接轨站索引（精确匹配优先，其次最长子串匹配） ----
  function matchDepotsToStations(line, depots) {
    const rel = (depots || []).filter((d) => (d.lineIds || []).includes(line.id));
    const map = new Map();
    for (const dp of rel) {
      let bestIdx = line.stations.length - 1;
      let bestScore = -1;
      const conn = (dp.connectStation || '').split(/[\/、,，\s]+/).filter(Boolean);
      for (let i = 0; i < line.stations.length; i++) {
        const rawName = line.stations[i].name;
        const cleanName = rawName.replace(/（.*?）/g, '');
        for (const tok of conn) {
          let score = -1;
          if (cleanName === tok || rawName === tok) score = 1000 + cleanName.length;
          else if (cleanName.includes(tok)) score = 500 + tok.length;
          else if (tok.includes(cleanName) && cleanName.length >= 2) score = 200 + cleanName.length;
          if (score > bestScore) {
            bestScore = score;
            bestIdx = i;
          }
        }
      }
      if (!map.has(bestIdx)) map.set(bestIdx, []);
      map.get(bestIdx).push(dp);
    }
    return { rel, map };
  }

  // ---- 预计算全部动态折行文本与自适应布局尺寸（零截断的核心） ----
  function computeLayout(line, data, snapId, ctxOpt) {
    const ctx = ctxOpt || getMeasureCtx();
    const W = 2400;
    const PAD = 48;
    const innerW = W - (PAD + 16) * 2;
    const rows = splitIntoRows(line.stations || []);
    const { rel: relDepots, map: depotMap } = matchDepotsToStations(line, data.depots);

    // 1) 动态计算页眉文字折行（总投资行 + 最新进展/当期摘要行）
    const snapMeta = (data.snapshots || []).find((s) => s.id === snapId) || { label: snapId, shortLabel: snapId };
    const openTxt = (line.expectedOpen && line.expectedOpen[snapId]) || '待定';
    const lastSnapId = (data.snapshots && data.snapshots.length) ? data.snapshots[data.snapshots.length - 1].id : snapId;
    const isLatest = snapId === lastSnapId;
    const cutoffText = isLatest ? data.dataCutoff : snapMeta.label;
    const subStatusText = isLatest
      ? `最新进展：${line.latestMilestone || ''}`
      : `当期摘要：${snapMeta.note || ''}`;

    const centerMaxW = W - 1100;
    ctx.font = `400 22px ${FONT_HEI}`;
    const metaSpecLines = wrapTextAll(ctx, `总投资 ${line.investment || '—'}    全长 ${line.lengthKm}km    时速 ${line.speedKmh}km/h    预计开通 ${openTxt}`, centerMaxW);
    ctx.font = `400 18px ${FONT_HEI}`;
    const statusLines = wrapTextAll(ctx, `信息截至：${cutoffText}    ${subStatusText}`, centerMaxW);

    const headerTextBottom = PAD + 74 + metaSpecLines.length * 30 + statusLines.length * 26;
    const ovY = Math.max(PAD + 162, headerTextBottom + 14);
    const ovH = 122;
    const HEADER_H = (ovY - PAD) + ovH + 22;

    // 2) 动态计算每一行的站名/标段/盾构标注/站点备注折行高度
    const stH = 66;
    const rowInfos = rows.map(([a, b], rIdx) => {
      const n = b - a;
      const stW = Math.min(136, Math.max(82, Math.floor((innerW * 0.50) / n)));
      const ivW = n > 1 ? Math.floor((innerW - n * stW) / (n - 1)) : 0;
      const totalRowW = n * stW + Math.max(0, n - 1) * ivW;
      const startX = PAD + 16 + Math.floor((innerW - totalRowW) / 2);

      // 预折站名与站点备注（密集行严守站框宽度 stW+2，彻底避免与相邻区间盾构日期标注接触）
      const stNameFont = n > 11 ? 18 : 21;
      const stNameMaxW = Math.max(stW + 14, Math.min(stW + ivW * 0.68, stW + 76));
      const noteMaxW = n >= 10 ? (stW + 2) : Math.max(stW + 10, Math.min(stW + ivW * 0.28, stW + 44));
      const stationLayouts = [];
      let maxNameLines = 1;
      let maxNoteLines = 0;
      let hasDepot = false;
      for (let i = 0; i < n; i++) {
        const gIdx = a + i;
        const st = line.stations[gIdx];
        if (depotMap.has(gIdx)) hasDepot = true;
        const cleanName = st.name.replace(/（.*?）/g, '');
        ctx.font = `400 ${stNameFont}px ${FONT_HEI}`;
        const nameLines = wrapTextAll(ctx, cleanName, stNameMaxW);
        if (nameLines.length > maxNameLines) maxNameLines = nameLines.length;

        ctx.font = `400 12.5px ${FONT_SONG}`;
        const noteLines = st.note ? wrapTextAll(ctx, st.note, noteMaxW) : [];
        if (noteLines.length > maxNoteLines) maxNoteLines = noteLines.length;
        stationLayouts.push({ nameLines, noteLines, stNameFont });
      }

      // 预折标段头（计算顶部留白）
      let maxBidH = 54;
      let bidStart = 0;
      const bidBands = [];
      while (bidStart < n) {
        const gIdx = a + bidStart;
        const bid = (line.stations[gIdx].bid || '').trim();
        let bidEnd = bidStart + 1;
        while (bidEnd < n && ((line.stations[a + bidEnd].bid || '').trim() === bid)) bidEnd++;
        const bx0 = startX + bidStart * (stW + ivW) - (bidStart > 0 ? ivW * 0.35 : 8);
        const bx1 = startX + (bidEnd - 1) * (stW + ivW) + stW + (bidEnd < n ? ivW * 0.35 : 8);
        const maxBidW = Math.max(72, bx1 - bx0 - 10);
        let topLines = [], subLines = [];
        if (bid) {
          const parts = bid.split(/\s+/);
          if (parts.length >= 2) {
            ctx.font = `400 18px ${FONT_HEI}`;
            topLines = wrapTextAll(ctx, parts[0], maxBidW);
            ctx.font = `400 13.5px ${FONT_HEI}`;
            subLines = wrapTextAll(ctx, parts.slice(1).join(' '), maxBidW);
          } else {
            ctx.font = `400 15.5px ${FONT_HEI}`;
            topLines = wrapTextAll(ctx, bid, maxBidW);
          }
          const hNeeded = 16 + topLines.length * 22 + subLines.length * 17;
          if (hNeeded > maxBidH) maxBidH = hNeeded;
        }
        bidBands.push({ bidStart, bidEnd, bx0, bx1, bid, topLines, subLines, shaded: (bidStart % 2 === 0) && !!bid });
        bidStart = bidEnd;
      }

      // 预计算上/下行区间盾构标注最大所需上下空间
      let maxIvTopLines = 0;
      let maxIvBotLines = 0;
      const narrowIv = ivW < 102;
      const ivFontSize = ivW < 90 ? 10.5 : 11.5;
      const ivLineH = ivW < 90 ? 13 : 14.5;
      ctx.font = `400 ${ivFontSize}px ${FONT_SONG}`;
      for (let i = 0; i < n - 1; i++) {
        const iv = C.findIntervalBetween(line, a + i, a + i + 1);
        if (!iv || !iv.tbm) continue;
        const h = iv.history[snapId];
        if (iv.boreType === 'twin') {
          const uRaw = formatTrackTbmLines(iv.tbm.up, h.up, snapId, narrowIv);
          const dRaw = formatTrackTbmLines(iv.tbm.down, h.down, snapId, narrowIv);
          const uWrap = uRaw.flatMap((t) => wrapTextAll(ctx, t, Math.max(54, ivW + 10)));
          const dWrap = dRaw.flatMap((t) => wrapTextAll(ctx, t, Math.max(54, ivW + 10)));
          if (uWrap.length > maxIvTopLines) maxIvTopLines = uWrap.length;
          if (dWrap.length > maxIvBotLines) maxIvBotLines = dWrap.length;
        } else {
          const sRaw = formatTrackTbmLines(iv.tbm.up, h.up, snapId, narrowIv);
          const sWrap = sRaw.flatMap((t) => wrapTextAll(ctx, t, Math.max(54, ivW + 12)));
          if (sWrap.length > maxIvBotLines) maxIvBotLines = sWrap.length;
          maxIvTopLines = Math.max(maxIvTopLines, 2);
        }
      }

      const nameBlockH = maxNameLines * (stNameFont + 4) + 14;
      const ivTopNeed = 26 + maxIvTopLines * ivLineH + 10;
      const topOffset = Math.max(maxBidH + nameBlockH + stH / 2 + 6, maxBidH + ivTopNeed + 10, 148);
      const noteAreaH = maxNoteLines > 0 ? (maxNoteLines * 17 + 16) : 14;
      const ivBotNeed = 26 + maxIvBotLines * ivLineH + 12;
      const belowTrackH = Math.max(stH / 2 + noteAreaH, ivBotNeed);
      const depotOffsetY = Math.max(stH + 54, stH + noteAreaH + 22);
      const depotExtraH = hasDepot ? (depotOffsetY - stH / 2 + 78 - belowTrackH) : 0;
      const height = Math.ceil(topOffset + belowTrackH + Math.max(0, depotExtraH) + 18);

      return {
        rIdx, start: a, end: b, count: n, hasDepot,
        stW, stH, ivW, startX,
        trackOffsetY: Math.ceil(topOffset),
        depotOffsetY: Math.ceil(depotOffsetY),
        stationLayouts, bidBands, height,
      };
    });

    // 3) 动态计算底部右侧「车辆采购 / 基地 / 运营筹备」完整折行高度（绝不截断任何一行！）
    const legW = 1460;
    const infoW = W - PAD - (PAD + legW + 24);
    const infoTextW = infoW - 44;
    const rightItems = [];
    const lineRS = (data.rollingStock || []).filter((r) => r.lineId === line.id);
    if (lineRS.length) {
      for (const rs of lineRS) {
        const rh = rs.history[snapId] || {};
        ctx.font = `400 16.5px ${FONT_HEI}`;
        for (const l of wrapTextAll(ctx, `配车：${rs.qty}列 ${rs.spec}（${rs.manufacturer}）`, infoTextW)) {
          rightItems.push({ text: l, font: `400 16.5px ${FONT_HEI}`, color: '#0F172A', lh: 23 });
        }
        ctx.font = `400 14.5px ${FONT_SONG}`;
        for (const l of wrapTextAll(ctx, `进度：${rh.label || '—'}`, infoTextW)) {
          rightItems.push({ text: l, font: `400 14.5px ${FONT_SONG}`, color: '#334155', lh: 21 });
        }
      }
    } else {
      ctx.font = `400 16px ${FONT_HEI}`;
      for (const l of wrapTextAll(ctx, `配车：${line.trainSpec || '—'}`, infoTextW)) {
        rightItems.push({ text: l, font: `400 16px ${FONT_HEI}`, color: '#334155', lh: 23 });
      }
    }
    if (relDepots.length) {
      const dpSummary = relDepots.map((d) => `${d.name.replace(/（.*?）/g, '')}(${C.getStationStage(d.history[snapId]).short})`).join('、');
      ctx.font = `400 15.5px ${FONT_HEI}`;
      for (const l of wrapTextAll(ctx, `车辆基地：${dpSummary}`, infoTextW)) {
        rightItems.push({ text: l, font: `400 15.5px ${FONT_HEI}`, color: '#1E293B', lh: 22 });
      }
    }
    const ops = line.opsPrep && line.opsPrep[snapId];
    if (ops) {
      const opsStr = Object.entries(ops).map(([k, v]) => `${k}：${v}`).join('；');
      ctx.font = `400 14.5px ${FONT_SONG}`;
      for (const l of wrapTextAll(ctx, `运营筹备：${opsStr}`, infoTextW)) {
        rightItems.push({ text: l, font: `400 14.5px ${FONT_SONG}`, color: '#334155', lh: 21 });
      }
    }
    if (line.wikiSummary) {
      ctx.font = `400 14px ${FONT_SONG}`;
      for (const l of wrapTextAll(ctx, line.wikiSummary, infoTextW)) {
        rightItems.push({ text: l, font: `400 14px ${FONT_SONG}`, color: '#475569', lh: 20 });
      }
    }

    const rightContentH = 62 + rightItems.reduce((acc, it) => acc + it.lh, 0) + 18;
    const FOOTER_H = Math.max(278, rightContentH + 28);

    const bodyH = rowInfos.reduce((acc, r) => acc + r.height, 0);
    const H = PAD + HEADER_H + bodyH + FOOTER_H + PAD;

    return {
      W, H, PAD, HEADER_H, FOOTER_H, ovY, ovH, legW,
      metaSpecLines, statusLines, rightItems,
      rowInfos, relDepots, depotMap,
    };
  }

  // ---- 在 Canvas 上绘制完整 @J_C_Y114 风格分线建设进度信息图 ----
  function renderLineChart(canvas, line, data, snapId, opts) {
    const o = opts || {};
    const highlightDiff = !!o.highlightDiff;
    const prevSnap = C.getPrevSnapshotId(data, snapId);
    const diff = highlightDiff && prevSnap ? C.computeSnapshotDiff(data, prevSnap, snapId) : null;

    const ctx = canvas.getContext('2d');
    const layout = computeLayout(line, data, snapId, ctx);
    const {
      W, H, PAD, HEADER_H, FOOTER_H, ovY, ovH, legW,
      metaSpecLines, statusLines, rightItems,
      rowInfos, depotMap,
    } = layout;

    canvas.width = W;
    canvas.height = H;

    // 1. 纯白底 + 离屏缓存平铺对角水印
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, W, H);

    const wmTile = getWatermarkTile();
    if (wmTile) {
      const pat = ctx.createPattern(wmTile, 'repeat');
      if (pat) {
        ctx.fillStyle = pat;
        ctx.fillRect(20, 20, W - 40, H - 40);
      }
    }

    // 外边框
    ctx.strokeStyle = '#111827';
    ctx.lineWidth = 4;
    ctx.strokeRect(18, 18, W - 36, H - 36);

    // 2. 顶部标题区
    const snapMeta = (data.snapshots || []).find((s) => s.id === snapId) || { label: snapId, shortLabel: snapId };

    // 左上「说明」（完整折行，零截断）
    ctx.fillStyle = '#111827';
    ctx.font = `400 20px ${FONT_HEI}`;
    ctx.textAlign = 'left';
    ctx.fillText('说明：', PAD, PAD + 26);
    ctx.font = `400 14.5px ${FONT_SONG}`;
    ctx.fillStyle = '#334155';
    const notes = [
      '1. 上海及环沪轨交分线建设进度图（地图视图同步生成）。',
      '2. 主权威数据源：微博 @J_C_Y114 进度简报与日常动态。',
      '3. 维基百科仅作参数补充，信息冲突以 JCY 微博为准。',
      `4. 快照：${snapMeta.label}${diff ? `（红框=较${prevSnap}推进）` : ''}。`,
    ];
    let noteY = PAD + 50;
    for (const rawNote of notes) {
      for (const ln of wrapTextAll(ctx, rawNote, 470)) {
        ctx.fillText(ln, PAD, noteY);
        noteY += 20;
      }
    }

    // 右上角徽标框（自适应字号，零截断）
    const badgeW = 264, badgeH = 114;
    const badgeX = W - PAD - badgeW, badgeY = PAD + 4;
    roundRect(ctx, badgeX, badgeY, badgeW, badgeH, 10);
    ctx.fillStyle = '#F8FAFC';
    ctx.fill();
    ctx.strokeStyle = '#111827';
    ctx.lineWidth = 2.5;
    ctx.stroke();

    ctx.fillStyle = line.color || '#111827';
    roundRect(ctx, badgeX + 14, badgeY + 16, 18, 82, 5);
    ctx.fill();

    ctx.fillStyle = '#111827';
    const badgeTitle = line.shortName || line.name;
    const badgeTitleSz = fitFontSize(ctx, badgeTitle, badgeW - 58, 25, 16, FONT_TITLE);
    ctx.font = `400 ${badgeTitleSz}px ${FONT_TITLE}`;
    ctx.textAlign = 'left';
    ctx.fillText(badgeTitle, badgeX + 44, badgeY + 46);
    ctx.font = `400 18px ${FONT_HEI}`;
    ctx.fillStyle = '#475569';
    ctx.fillText(`快照 ${snapMeta.shortLabel}`, badgeX + 44, badgeY + 75);
    ctx.font = `400 15px ${FONT_SONG}`;
    ctx.fillText('源 @J_C_Y114 + Wiki', badgeX + 44, badgeY + 99);

    // 居中主标题（方正正粗黑简体，自适应字号绝不截断）
    const titlePrefix = line.category === '环沪城际' ? '长三角 ' : '上海 ';
    const titleStr = `${titlePrefix}${line.name}建设进度图`;
    const titleSize = fitFontSize(ctx, titleStr, W - 1100, 54, 30, FONT_TITLE);
    ctx.textAlign = 'center';
    ctx.fillStyle = '#0F172A';
    ctx.font = `400 ${titleSize}px ${FONT_TITLE}`;
    ctx.fillText(titleStr, W / 2, PAD + 60);

    let subY = PAD + 98;
    ctx.font = `400 22px ${FONT_HEI}`;
    ctx.fillStyle = '#111827';
    for (const ml of metaSpecLines) {
      ctx.fillText(ml, W / 2, subY);
      subY += 30;
    }

    ctx.font = `400 18px ${FONT_HEI}`;
    ctx.fillStyle = '#1E293B';
    for (const sl of statusLines) {
      ctx.fillText(sl, W / 2, subY);
      subY += 26;
    }

    // 3. 顶部居中「进度概览」黑框
    const ov = computeOverviewBreakdown(line, snapId);
    const ovW = 760;
    const ovX = (W - ovW) / 2;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(ovX, ovY, ovW, ovH);
    ctx.strokeStyle = '#111827';
    ctx.lineWidth = 3;
    ctx.strokeRect(ovX, ovY, ovW, ovH);

    ctx.beginPath();
    ctx.moveTo(ovX + 94, ovY);
    ctx.lineTo(ovX + 94, ovY + ovH);
    ctx.stroke();
    ctx.fillStyle = '#0F172A';
    ctx.font = `400 26px ${FONT_HEI}`;
    ctx.textAlign = 'center';
    ctx.fillText('进度', ovX + 47, ovY + 52);
    ctx.fillText('概览', ovX + 47, ovY + 86);

    function drawStackedBar(label, yTop, segments, total, summaryText) {
      ctx.textAlign = 'left';
      ctx.font = `400 19px ${FONT_HEI}`;
      ctx.fillStyle = '#0F172A';
      ctx.fillText(label, ovX + 110, yTop + 18);

      const bx = ovX + 206, by = yTop + 2, bw = 530, bh = 20;
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(bx, by, bw, bh);
      let curX = bx;
      if (total > 0) {
        for (const seg of segments) {
          if (!seg.count) continue;
          const sw = (seg.count / total) * bw;
          ctx.fillStyle = seg.color;
          ctx.fillRect(curX, by, sw, bh);
          curX += sw;
        }
      }
      ctx.strokeStyle = '#111827';
      ctx.lineWidth = 2;
      ctx.strokeRect(bx, by, bw, bh);

      ctx.font = `400 14.5px ${FONT_HEI}`;
      ctx.fillStyle = '#1E293B';
      ctx.textAlign = 'center';
      ctx.fillText(summaryText, bx + bw / 2, by + bh + 18);
    }

    drawStackedBar(
      '车站/风井',
      ovY + 14,
      [
        { count: ov.stCounts.capped, color: '#84CC16' },
        { count: ov.stCounts.backfill, color: '#FACC15' },
        { count: ov.stCounts.excavation, color: '#F97316' },
        { count: ov.stCounts.enclosure, color: '#EF4444' },
        { count: ov.stCounts.site_prep, color: '#93C5FD' },
      ],
      ov.stCounts.total,
      `封顶/站后 ${ov.stCounts.capped}，回筑 ${ov.stCounts.backfill}，开挖 ${ov.stCounts.excavation}，围护 ${ov.stCounts.enclosure}，进场 ${ov.stCounts.site_prep}，总数 ${ov.stCounts.total}`
    );

    drawStackedBar(
      '单线区间',
      ovY + 68,
      [
        { count: ov.ivCounts.done, color: '#84CC16' },
        { count: ov.ivCounts.boring, color: '#FACC15' },
        { count: ov.ivCounts.shaft, color: '#93C5FD' },
      ],
      ov.ivCounts.total,
      `贯通/轨通 ${ov.ivCounts.done}，掘进/架梁 ${ov.ivCounts.boring}，下井/墩台 ${ov.ivCounts.shaft}，未始发 ${ov.ivCounts.not_started}，总数 ${ov.ivCounts.total}`
    );

    // 4. 分行绘制线性主干（车站 + 标段背景带 + 单/双线区间 + 接轨车辆基地）
    let curY = PAD + HEADER_H;
    for (const row of rowInfos) {
      ctx.strokeStyle = '#94A3B8';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(PAD, curY);
      ctx.lineTo(W - PAD, curY);
      ctx.stroke();

      const { count: n, stW, stH, ivW, startX, trackOffsetY, depotOffsetY, stationLayouts, bidBands } = row;
      const trackY = curY + trackOffsetY;

      // 4.1 标段浅灰交替背景带（多行折行，零截断）
      for (const band of bidBands) {
        if (band.shaded) {
          ctx.fillStyle = 'rgba(148, 163, 184, 0.13)';
          ctx.fillRect(band.bx0, curY + 8, band.bx1 - band.bx0, row.height - 16);
        }
        if (band.bid) {
          const midX = (band.bx0 + band.bx1) / 2;
          ctx.textAlign = 'center';
          let by = curY + 26;
          if (band.subLines.length) {
            ctx.fillStyle = '#111827';
            ctx.font = `400 18px ${FONT_HEI}`;
            for (const tl of band.topLines) {
              ctx.fillText(tl, midX, by);
              by += 22;
            }
            ctx.fillStyle = '#334155';
            ctx.font = `400 13.5px ${FONT_HEI}`;
            for (const sl of band.subLines) {
              ctx.fillText(sl, midX, by);
              by += 17;
            }
          } else {
            ctx.fillStyle = '#334155';
            ctx.font = `400 15.5px ${FONT_HEI}`;
            for (const tl of band.topLines) {
              ctx.fillText(tl, midX, by);
              by += 20;
            }
          }
        }
      }

      // 4.2 接续提示（跨行左端）
      if (row.rIdx > 0) {
        const prevIv = C.findIntervalBetween(line, row.start - 1, row.start);
        if (prevIv) {
          drawIntervalSegment(ctx, startX - 36, trackY, 36, prevIv, snapId, diff, true);
        }
      }

      // 4.3 绘制本行所有区间（无已开工区间时画浅虚线提示，不误连直线）
      for (let i = 0; i < n - 1; i++) {
        const gIdx = row.start + i;
        const iv = C.findIntervalBetween(line, gIdx, gIdx + 1);
        const x0 = startX + i * (stW + ivW) + stW;
        if (!iv) {
          ctx.save();
          ctx.strokeStyle = '#94A3B8';
          ctx.lineWidth = 2;
          ctx.setLineDash([6, 6]);
          ctx.beginPath();
          ctx.moveTo(x0 + 6, trackY);
          ctx.lineTo(x0 + ivW - 6, trackY);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.fillStyle = '#64748B';
          ctx.font = `400 12px ${FONT_SONG}`;
          ctx.textAlign = 'center';
          ctx.fillText('区间未开工', x0 + ivW / 2, trackY - 8);
          ctx.restore();
          continue;
        }
        drawIntervalSegment(ctx, x0, trackY, ivW, iv, snapId, diff, false);
      }

      // 跨行右端接续提示
      if (row.end < line.stations.length) {
        const nextIv = C.findIntervalBetween(line, row.end - 1, row.end);
        if (nextIv) {
          const rx = startX + (n - 1) * (stW + ivW) + stW;
          drawIntervalSegment(ctx, rx, trackY, 36, nextIv, snapId, diff, true);
        }
      }

      // 4.4 绘制本行车站/风井 + 完整多行站名/底注 + 下方车辆基地支路
      for (let i = 0; i < n; i++) {
        const gIdx = row.start + i;
        const st = line.stations[gIdx];
        const stLay = stationLayouts[i];
        const sx = startX + i * (stW + ivW);
        const sy = trackY - stH / 2;
        const code = st.history[snapId];
        const meta = C.getStationStageForType ? C.getStationStageForType(code, st.stationType) : C.getStationStage(code);
        const isChanged = !!(diff && diff.stations.has(st.id));

        const isShaft = st.stationType === 'shaft';
        const isElev = st.stationType === 'elevated';
        const boxW = isShaft ? Math.round(stW * 0.72) : stW;
        const boxX = sx + Math.floor((stW - boxW) / 2);

        if (isChanged) {
          ctx.save();
          roundRect(ctx, boxX - 6, sy - 6, boxW + 12, stH + 12, isShaft ? 24 : 8);
          ctx.fillStyle = 'rgba(225, 29, 72, 0.25)';
          ctx.fill();
          ctx.strokeStyle = '#E11D48';
          ctx.lineWidth = 3;
          ctx.stroke();
          ctx.restore();
        }

        roundRect(ctx, boxX, sy, boxW, stH, isShaft ? 20 : 4);
        ctx.fillStyle = meta.color;
        ctx.fill();
        ctx.strokeStyle = isElev ? '#1D4ED8' : (st.stationType === 'reserved' ? '#9333EA' : '#111827');
        ctx.lineWidth = isElev ? 3.5 : 2.8;
        ctx.stroke();

        // 框内文字：状态简称
        ctx.fillStyle = meta.textColor;
        ctx.font = `400 18px ${FONT_HEI}`;
        ctx.textAlign = 'center';
        ctx.fillText(meta.short, boxX + boxW / 2, trackY + 6);

        // 站名（完整多行，置车站上方，绝不截断）
        ctx.fillStyle = isElev ? '#1D4ED8' : '#0F172A';
        ctx.font = `400 ${stLay.stNameFont}px ${FONT_HEI}`;
        const nameLineH = stLay.stNameFont + 4;
        const firstNameY = sy - 12 - (stLay.nameLines.length - 1) * nameLineH;
        stLay.nameLines.forEach((nl, idx) => {
          ctx.fillText(nl, sx + stW / 2, firstNameY + idx * nameLineH);
        });

        // 接轨车辆基地（置于完整站注下方，绝不重叠）
        if (depotMap.has(gIdx)) {
          const dps = depotMap.get(gIdx);
          dps.forEach((dp, dIdx) => {
            const cx = sx + stW / 2 + dIdx * 240;
            const dpY = sy + depotOffsetY;
            const dpNameClean = dp.name.replace(/（.*?）/g, '');
            ctx.font = `400 17px ${FONT_HEI}`;
            const dpW = Math.max(204, Math.ceil(ctx.measureText(dpNameClean).width + 32));
            const dpH = 56;
            const dpX = Math.max(PAD + 20, Math.min(W - PAD - dpW - 20, cx - dpW / 2));
            const dpCode = dp.history[snapId];
            const dpMeta = C.getStationStage(dpCode);
            const dpChanged = !!(diff && diff.depots.has(dp.id));

            ctx.strokeStyle = '#111827';
            ctx.lineWidth = 2.5;
            ctx.beginPath();
            ctx.moveTo(sx + stW / 2 - 5, sy + stH);
            ctx.lineTo(sx + stW / 2 - 5, dpY);
            ctx.moveTo(sx + stW / 2 + 5, sy + stH);
            ctx.lineTo(sx + stW / 2 + 5, dpY);
            ctx.stroke();

            if (dpChanged) {
              roundRect(ctx, dpX - 5, dpY - 5, dpW + 10, dpH + 10, 8);
              ctx.strokeStyle = '#E11D48';
              ctx.lineWidth = 3;
              ctx.stroke();
            }
            roundRect(ctx, dpX, dpY, dpW, dpH, 4);
            ctx.fillStyle = dpMeta.color;
            ctx.fill();
            ctx.strokeStyle = '#111827';
            ctx.lineWidth = 3;
            ctx.stroke();

            ctx.fillStyle = dpMeta.textColor;
            ctx.font = `400 17px ${FONT_HEI}`;
            ctx.textAlign = 'center';
            ctx.fillText(dpNameClean, dpX + dpW / 2, dpY + 25);
            ctx.font = `400 14px ${FONT_HEI}`;
            ctx.fillText(`车辆基地（${dpMeta.label}）`, dpX + dpW / 2, dpY + 46);
          });
        }

        // 站点备注（完整多行折行，零省略号）
        if (stLay.noteLines.length) {
          ctx.font = `400 12.5px ${FONT_SONG}`;
          ctx.textAlign = 'center';
          const baseNoteY = sy + stH + 19;
          if (depotMap.has(gIdx)) {
            const maxLineW = Math.max(...stLay.noteLines.map((l) => ctx.measureText(l).width));
            ctx.fillStyle = 'rgba(255,255,255,0.95)';
            ctx.fillRect(
              sx + stW / 2 - maxLineW / 2 - 5,
              sy + stH + 5,
              maxLineW + 10,
              stLay.noteLines.length * 17 + 6
            );
          }
          ctx.fillStyle = '#1E293B';
          stLay.noteLines.forEach((nl, idx) => {
            ctx.fillText(nl, sx + stW / 2, baseNoteY + idx * 17);
          });
        }
      }

      curY += row.height;
    }

    // 5. 底部区：左图例框 + 右侧完整车辆采购/运营筹备摘要卡（高度动态扩展，零截断）
    const footY = curY + 14;
    const legH = FOOTER_H - 26;
    roundRect(ctx, PAD, footY, legW, legH, 18);
    ctx.fillStyle = '#FFFFFF';
    ctx.fill();
    ctx.strokeStyle = '#111827';
    ctx.lineWidth = 3;
    ctx.stroke();

    drawJCYLegend(ctx, PAD, footY, legW, legH);

    const infoX = PAD + legW + 24;
    const infoW = W - PAD - infoX;
    roundRect(ctx, infoX, footY, infoW, legH, 18);
    ctx.fillStyle = '#F8FAFC';
    ctx.fill();
    ctx.strokeStyle = '#111827';
    ctx.lineWidth = 2.5;
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.fillStyle = '#0F172A';
    ctx.font = `400 22px ${FONT_HEI}`;
    ctx.fillText('车辆采购 / 基地 / 运营筹备', infoX + 22, footY + 38);

    let infoLineY = footY + 68;
    for (const item of rightItems) {
      ctx.font = item.font;
      ctx.fillStyle = item.color;
      ctx.fillText(item.text, infoX + 22, infoLineY);
      infoLineY += item.lh;
    }

    return layout;
  }

  // ---- 绘制单个区间段（零截断完整展示盾构机名称与进场/始发/贯通日期） ----
  function drawIntervalSegment(ctx, x, cy, w, iv, snapId, diff, isStub) {
    const h = iv.history[snapId];
    const ivDiff = diff && diff.intervalTracks ? diff.intervalTracks.get(iv.id) : null;
    const narrow = w < 102;

    if (iv.boreType === 'twin') {
      const barH = 17;
      const gap = 8;
      const upY = cy - gap / 2 - barH;
      const dnY = cy + gap / 2;
      const upColor = C.getIntervalStage(h.up).color;
      const dnColor = C.getIntervalStage(h.down).color;

      if (ivDiff && ivDiff.upChanged) {
        ctx.fillStyle = 'rgba(225, 29, 72, 0.35)';
        ctx.fillRect(x, upY - 4, w, barH + 8);
      }
      ctx.fillStyle = upColor;
      ctx.fillRect(x, upY, w, barH);
      ctx.strokeStyle = '#111827';
      ctx.lineWidth = 2.2;
      ctx.strokeRect(x, upY, w, barH);

      if (ivDiff && ivDiff.downChanged) {
        ctx.fillStyle = 'rgba(225, 29, 72, 0.35)';
        ctx.fillRect(x, dnY - 4, w, barH + 8);
      }
      ctx.fillStyle = dnColor;
      ctx.fillRect(x, dnY, w, barH);
      ctx.strokeStyle = '#111827';
      ctx.lineWidth = 2.2;
      ctx.strokeRect(x, dnY, w, barH);

      if (!isStub && w >= 42) {
        ctx.fillStyle = '#FACC15';
        ctx.beginPath(); ctx.arc(x + 8, upY + barH / 2, 3.6, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#DC2626';
        ctx.beginPath(); ctx.arc(x + w - 8, upY + barH / 2, 3.6, 0, Math.PI * 2); ctx.fill();

        ctx.fillStyle = '#DC2626';
        ctx.beginPath(); ctx.arc(x + 8, dnY + barH / 2, 3.6, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#FACC15';
        ctx.beginPath(); ctx.arc(x + w - 8, dnY + barH / 2, 3.6, 0, Math.PI * 2); ctx.fill();

        ctx.fillStyle = '#0F172A';
        ctx.font = `400 13px ${FONT_HEI}`;
        ctx.textAlign = 'center';
        ctx.fillText('→', x + w / 2, upY + barH - 3);
        ctx.fillText('←', x + w / 2, dnY + barH - 3);
      }

      if (!isStub && iv.tbm && w >= 50) {
        const maxAnnotW = Math.max(54, w + 10);
        const fontSize = w < 90 ? 10.5 : 11.5;
        const lineH = w < 90 ? 13 : 14.5;
        ctx.font = `400 ${fontSize}px ${FONT_SONG}`;
        ctx.fillStyle = '#1E293B';
        ctx.textAlign = 'center';

        const upLines = formatTrackTbmLines(iv.tbm.up, h.up, snapId, narrow)
          .flatMap((txt) => wrapTextAll(ctx, txt, maxAnnotW));
        const dnLines = formatTrackTbmLines(iv.tbm.down, h.down, snapId, narrow)
          .flatMap((txt) => wrapTextAll(ctx, txt, maxAnnotW));

        if (upLines.length) {
          const baseTop = upY - 6 - (upLines.length - 1) * lineH;
          upLines.forEach((txt, idx) => {
            ctx.fillText(txt, x + w / 2, baseTop + idx * lineH);
          });
        }
        if (dnLines.length) {
          const baseBot = dnY + barH + 14;
          dnLines.forEach((txt, idx) => {
            ctx.fillText(txt, x + w / 2, baseBot + idx * lineH);
          });
        }
      }
    } else {
      const barH = iv.boreType === 'single_bore_double' ? 28 : 22;
      const y = cy - barH / 2;
      const color = C.getIntervalStage(h.up).color;
      if (ivDiff && (ivDiff.upChanged || ivDiff.downChanged)) {
        ctx.fillStyle = 'rgba(225, 29, 72, 0.35)';
        ctx.fillRect(x, y - 5, w, barH + 10);
      }
      ctx.fillStyle = color;
      ctx.fillRect(x, y, w, barH);
      ctx.strokeStyle = iv.boreType === 'elevated' ? '#1D4ED8' : (iv.boreType === 'open_cut' ? '#92400E' : '#111827');
      ctx.lineWidth = iv.boreType === 'single_bore_double' ? 3.2 : 3;
      ctx.strokeRect(x, y, w, barH);

      if (iv.boreType === 'single_bore_double') {
        ctx.save();
        ctx.strokeStyle = '#FFFFFF';
        ctx.lineWidth = 2;
        ctx.setLineDash([6, 5]);
        ctx.beginPath();
        ctx.moveTo(x + 6, cy);
        ctx.lineTo(x + w - 6, cy);
        ctx.stroke();
        ctx.restore();
      }
      if (!isStub && w >= 46) {
        const tag = iv.boreType === 'single_bore_double' ? '单洞双线' : (iv.boreType === 'elevated' ? '高架' : '明挖');
        ctx.fillStyle = '#1E293B';
        ctx.font = `400 13px ${FONT_HEI}`;
        ctx.textAlign = 'center';
        ctx.fillText(tag, x + w / 2, y - 6);

        if (iv.tbm) {
          const sLines = formatTrackTbmLines(iv.tbm.up, h.up, snapId, narrow);
          if (sLines.length) {
            const fontSize = w < 90 ? 10.5 : 11.5;
            const lineH = w < 90 ? 13 : 14.5;
            ctx.font = `400 ${fontSize}px ${FONT_SONG}`;
            ctx.fillStyle = '#1E293B';
            const tbmTitle = (iv.tbm.up && (iv.tbm.up.tbm || iv.tbm.up.name)) || '';
            let dateLines = sLines;
            if (tbmTitle && sLines[0] === tbmTitle) {
              const nameWrapped = wrapTextAll(ctx, sLines[0], Math.max(54, w + 12));
              const topBase = y - 22 - (nameWrapped.length - 1) * lineH;
              nameWrapped.forEach((nl, idx) => ctx.fillText(nl, x + w / 2, topBase + idx * lineH));
              dateLines = sLines.slice(1);
            }
            const botWrapped = dateLines.flatMap((t) => wrapTextAll(ctx, t, Math.max(54, w + 12)));
            botWrapped.forEach((txt, idx) => {
              ctx.fillText(txt, x + w / 2, y + barH + 15 + idx * lineH);
            });
          }
        }
      }
    }
  }

  // ---- 绘制 J_C_Y114 标准图例框 ----
  function drawJCYLegend(ctx, x, y, w, h) {
    const midOff = Math.max(0, Math.floor((h - 240) / 2));
    const ly = y + midOff;

    ctx.textAlign = 'left';
    ctx.fillStyle = '#0F172A';
    ctx.font = `400 38px ${FONT_HEI}`;
    ctx.fillText('图例', x + w - 102, y + h / 2 + 14);

    const col1X = x + 26;
    ctx.font = `400 21px ${FONT_HEI}`;
    ctx.fillText('车站 / 风井 / 车辆基地', col1X, ly + 36);
    const stItems = [
      ['#FFFFFF', '未进场：规划/前期'],
      ['#93C5FD', '进场：围挡~围护开工'],
      ['#EF4444', '围护：地墙/桩基施工'],
      ['#F97316', '开挖：基坑开挖/上部结构'],
      ['#FACC15', '回筑：封底~结构完工'],
      ['#84CC16', '封顶：主体结构封顶'],
      ['#22C55E', '装修：站后机电装修'],
      ['#0D9488', '联调：热滑/三权移交'],
    ];
    ctx.font = `400 15px ${FONT_SONG}`;
    stItems.forEach(([col, txt], idx) => {
      const cx = col1X + (idx >= 4 ? 260 : 0);
      const cy = ly + 58 + (idx % 4) * 40;
      ctx.fillStyle = col;
      ctx.fillRect(cx, cy, 24, 24);
      ctx.strokeStyle = '#111827';
      ctx.lineWidth = 2;
      ctx.strokeRect(cx, cy, 24, 24);
      ctx.fillStyle = '#1E293B';
      ctx.fillText(txt, cx + 34, cy + 18);
    });

    const col2X = x + 575;
    ctx.font = `400 21px ${FONT_HEI}`;
    ctx.fillStyle = '#0F172A';
    ctx.fillText('区间制式（区分单线 / 双线）', col2X, ly + 36);

    ctx.fillStyle = '#84CC16'; ctx.fillRect(col2X, ly + 58, 76, 12);
    ctx.strokeStyle = '#111827'; ctx.lineWidth = 2; ctx.strokeRect(col2X, ly + 58, 76, 12);
    ctx.fillStyle = '#FACC15'; ctx.fillRect(col2X, ly + 74, 76, 12);
    ctx.strokeRect(col2X, ly + 74, 76, 12);
    ctx.fillStyle = '#1E293B'; ctx.font = `400 15px ${FONT_SONG}`;
    ctx.fillText('单洞单线（上下行独立着色）', col2X + 88, ly + 78);

    ctx.fillStyle = '#84CC16'; ctx.fillRect(col2X, ly + 102, 76, 20);
    ctx.strokeStyle = '#111827'; ctx.lineWidth = 3; ctx.strokeRect(col2X, ly + 102, 76, 20);
    ctx.save(); ctx.strokeStyle = '#FFF'; ctx.lineWidth = 2; ctx.setLineDash([5, 4]);
    ctx.beginPath(); ctx.moveTo(col2X + 5, ly + 112); ctx.lineTo(col2X + 71, ly + 112); ctx.stroke(); ctx.restore();
    ctx.fillStyle = '#1E293B'; ctx.fillText('单洞双线（大直径单洞盾构）', col2X + 88, ly + 118);

    ctx.fillStyle = '#FACC15'; ctx.fillRect(col2X, ly + 138, 76, 18);
    ctx.strokeStyle = '#1D4ED8'; ctx.lineWidth = 3; ctx.strokeRect(col2X, ly + 138, 76, 18);
    ctx.fillStyle = '#1E293B'; ctx.fillText('高架区间（蓝边；地上站蓝字）', col2X + 88, ly + 153);

    ctx.fillStyle = '#F97316'; ctx.fillRect(col2X, ly + 172, 76, 18);
    ctx.strokeStyle = '#92400E'; ctx.lineWidth = 3; ctx.strokeRect(col2X, ly + 172, 76, 18);
    ctx.fillStyle = '#1E293B'; ctx.fillText('地下明挖 / 过渡段（褐边）', col2X + 88, ly + 187);

    const col3X = x + 960;
    ctx.font = `400 21px ${FONT_HEI}`;
    ctx.fillStyle = '#0F172A';
    ctx.fillText('区间施工色阶与符号', col3X, ly + 36);
    const ivItems = [
      ['#FFFFFF', '未始发'],
      ['#93C5FD', '盾构下井 / 墩台'],
      ['#FACC15', '掘进 / 架梁中'],
      ['#84CC16', '区间贯通'],
      ['#10B981', '短轨 / 长轨通'],
      ['#0D9488', '电通 / 接触网热滑'],
    ];
    ctx.font = `400 15px ${FONT_SONG}`;
    ivItems.forEach(([col, txt], idx) => {
      const cx = col3X + (idx >= 3 ? 190 : 0);
      const cy = ly + 58 + (idx % 3) * 38;
      ctx.fillStyle = col; ctx.fillRect(cx, cy, 24, 18);
      ctx.strokeStyle = '#111827'; ctx.lineWidth = 2; ctx.strokeRect(cx, cy, 24, 18);
      ctx.fillStyle = '#1E293B'; ctx.fillText(txt, cx + 32, cy + 15);
    });
    ctx.fillStyle = '#FACC15'; ctx.beginPath(); ctx.arc(col3X + 10, ly + 186, 6, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#1E293B'; ctx.fillText('盾构始发', col3X + 24, ly + 192);
    ctx.fillStyle = '#DC2626'; ctx.beginPath(); ctx.arc(col3X + 125, ly + 186, 6, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#1E293B'; ctx.fillText('盾构接收', col3X + 139, ly + 192);
  }

  // ---- 导出高清 JPG ----
  function exportCanvasToJPG(canvas, filename, quality) {
    const q = typeof quality === 'number' ? quality : 0.94;
    const dataUrl = canvas.toDataURL('image/jpeg', q);
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    return { filename, dataUrl, approxBytes: Math.round((dataUrl.length * 3) / 4) };
  }

  return {
    computeOverviewBreakdown,
    splitIntoRows,
    matchDepotsToStations,
    computeLayout,
    renderLineChart,
    exportCanvasToJPG,
    wrapTextAll,
  };
});
