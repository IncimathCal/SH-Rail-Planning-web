#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const C = require('../src/construction_core.js');
const J = require('../src/jcy_chart.js');

const dataPath = path.resolve(__dirname, '../docs/net/construction_progress.json');
const archPath = path.resolve(__dirname, '../docs/net/jcy_weibo_archive.json');
const data = JSON.parse(fs.readFileSync(dataPath, 'utf8'));
const archive = JSON.parse(fs.readFileSync(archPath, 'utf8'));

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('  PASS:', name);
}

console.log('Running construction_core.js & JCYChart contract tests...');

test('snapshots preserve full 4.5-year chronological history and zero middle-dots', () => {
  const ids = data.snapshots.map(s => s.id);
  assert.deepStrictEqual(ids, [
    '2022-06', '2022-12', '2023-06', '2023-12',
    '2024-06', '2024-12', '2025-06', '2025-12',
    '2026-06', '2026-11',
  ]);
  assert.strictEqual(C.getPrevSnapshotId(data, '2022-06'), null);
  for (let i = 1; i < ids.length; i++) {
    assert.strictEqual(C.getPrevSnapshotId(data, ids[i]), ids[i - 1]);
  }
  assert.strictEqual(fs.readFileSync(dataPath, 'utf8').includes('·'), false, 'zero middle-dots in generated data');
});

test('Bugfixes (Items 2, 4, 9, 10): Line 5 bridge, Line 13E intervals, Line 9 杨高中路, Line 3+4 dual corridors', () => {
  const geo = C.buildMapGeoJSON(data, '2026-11', {});

  // Item 2: Line 5 sound barrier must be on 江川路—西渡 (闵浦二桥, lat ~30.991..31.007), NOT 奉浦大道 (~30.93)
  const r5 = data.renovations.find(r => r.id === 'reno-5');
  assert.ok(r5.coord[1] > 30.99 && r5.coord[1] < 31.01, `reno-5 coord should be Minpu Erqiao, got ${r5.coord}`);
  const r5Lats = r5.corridor.map(c => c[1]);
  assert.ok(Math.min(...r5Lats) > 30.985 && Math.max(...r5Lats) < 31.012, 'reno-5 corridor must span 江川路—西渡');

  // Item 4: Line 13 East Extension split cleanly with 4 nodes & 3 aligned intervals (all visible on map & strip)
  const l13e = data.lines.find(l => l.id === 'line13e');
  const l13w = data.lines.find(l => l.id === 'line13w');
  assert.ok(l13e && l13w, 'Line 13 must split cleanly into line13w and line13e');
  assert.strictEqual(l13e.stations.length, 4);
  assert.strictEqual(l13e.intervals.length, 3);
  assert.strictEqual(l13w.stations.length, 8);
  assert.strictEqual(l13w.intervals.length, 7);
  const l13eMapIvs = geo.twinFC.features.filter(f => f.properties.lineId === 'line13e');
  assert.strictEqual(l13eMapIvs.length, 6, 'line13e must emit 3 twin intervals = 6 map track features');

  // Item 9: Line 9 renovation stops at 杨高中路 (lon ~121.5439), NOT 蓝天路/云山路 (lon ~121.5734)
  const r9 = data.renovations.find(r => r.id === 'reno-9');
  const r9MaxLon = Math.max(...r9.corridor.map(c => c[0]));
  assert.ok(r9MaxLon < 121.546, `reno-9 corridor must stop at 杨高中路 (<=121.545), got ${r9MaxLon}`);

  // Item 10: Line 3/4 signal renovation emits BOTH Line 3 and Line 4 corridors
  const r34Corrs = geo.renoCorridorsFC.features.filter(f => f.properties.id === 'reno-34');
  assert.strictEqual(r34Corrs.length, 2, 'reno-34 must emit both Line 3 and full Line 4 loop corridors');
});

test('Items 3 & 5: Unstarted lines hidden in early snapshots; historically completed lines visible during construction', () => {
  // 2022-06: 15号线南延伸 / 20号线 / 13号线东延伸 / 南枫线 / 如通苏湖湖州段尚未实质开工，必须被隐藏
  const geo2206 = C.buildMapGeoJSON(data, '2022-06', {});
  const lineIds2206 = new Set(geo2206.stationsFC.features.map(f => f.properties.lineId));
  assert.strictEqual(lineIds2206.has('line15s'), false, 'line15s unstarted in 2022-06 must be hidden');
  assert.strictEqual(lineIds2206.has('nanfeng'), false, 'nanfeng unstarted in 2022-06 must be hidden');
  assert.strictEqual(lineIds2206.has('rtsh_hz'), false, 'rtsh_hz unstarted in 2022-06 must be hidden');

  // 历史已开通线路：18号线二期、机场联络线首通段、2号线西延伸、17号线西延伸在施工期可见、通车后转 operating
  for (const cid of ['line18p2', 'jcl_p1', 'line2w', 'line17w']) {
    const ln = data.lines.find(l => l.id === cid);
    assert.ok(ln && ln.openedDate, `${cid} must exist with openedDate`);
    assert.strictEqual(C.isLineStartedAt(ln, '2022-06'), true, `${cid} must be active in 2022-06`);
    assert.strictEqual(C.isLineOpenedAt(ln, '2023-12'), false, `${cid} must still be under construction in 2023-12`);
    assert.strictEqual(C.isLineOpenedAt(ln, '2026-11'), true, `${cid} must be opened by 2026-11`);
  }
  const geo2312 = C.buildMapGeoJSON(data, '2023-12', {});
  const lineIds2312 = new Set(geo2312.stationsFC.features.map(f => f.properties.lineId));
  assert.ok(lineIds2312.has('line18p2') && lineIds2312.has('jcl_p1'), '18P2 and Airport Link must appear on 2023-12 map');
});

test('Item 11: Surrounding Shanghai under-construction intercity lines from KMZ are integrated & filterable', () => {
  const surroundIds = ['jiafeng', 'xitang', 'sxc_tc', 'rtsh_hz', 'rtsh_sz', 'sxly_js'];
  for (const id of surroundIds) {
    const ln = data.lines.find(l => l.id === id);
    assert.ok(ln, `Missing surrounding intercity line ${id}`);
    assert.strictEqual(ln.category, '环沪城际');
    assert.strictEqual(ln.intervals.length, ln.stations.length - 1, `${id} intervals must align 1-to-1 with stations`);
  }
  const geoSur = C.buildMapGeoJSON(data, '2026-11', { categoryFilter: '环沪城际' });
  assert.ok(geoSur.stationsFC.features.length >= 30, 'Surrounding intercity filter must emit all stations');
  assert.ok(geoSur.stationsFC.features.every(f => surroundIds.includes(f.properties.lineId)));
});

test('Items 1, 7, 8: Complete JCY Weibo archive + chronological event-flow timeline with zero blank unstarted rows', () => {
  assert.strictEqual(archive.uid, '7312394339');
  assert.ok(archive.count >= 5400, `Expected full 5,445-post archive, got ${archive.count}`);
  assert.strictEqual(Object.keys(archive.posts).length, archive.count);

  // 检验所有事件引用的 weiboId 均可在归档中命中
  let linkedCount = 0;
  for (const ln of data.lines) {
    for (const ev of ln.events || []) {
      assert.ok(archive.posts[ev.w], `Missing archive post ${ev.w} referenced by ${ln.id}`);
      linkedCount++;
    }
    for (const st of ln.stations) {
      const tl = C.buildFeatureTimeline(data, 'station', st);
      assert.ok(tl.entries.every(e => e.badge !== '未进场'), `Timeline for ${st.id} must not emit repetitive 未进场 rows`);
    }
  }
  assert.ok(linkedCount >= 300, `Expected rich line-level Weibo event linkage, got ${linkedCount}`);

  // 检验 5 号线改造时间线包含精确微博事件
  const r5 = data.renovations.find(r => r.id === 'reno-5');
  const tl5 = C.buildFeatureTimeline(data, 'renovation', r5);
  assert.ok(tl5.entries.some(e => e.weiboId && archive.posts[e.weiboId]), 'reno-5 timeline must link JCY Weibo post');
});

test('Item 6: JCYChart dynamically wraps ALL text with ZERO ellipsis truncation across all 24 lines', () => {
  const jcySource = fs.readFileSync(path.resolve(__dirname, '../src/jcy_chart.js'), 'utf8');
  assert.strictEqual(jcySource.includes("'…'"), false, 'jcy_chart.js must never append ellipsis characters');
  assert.strictEqual(jcySource.includes('"…"'), false, 'jcy_chart.js must never append ellipsis characters');

  for (const ln of data.lines) {
    const lay = J.computeLayout(ln, data, '2026-11');
    assert.strictEqual(lay.W, 2400);
    assert.ok(lay.H >= 700, `Valid dynamic height on ${ln.id}`);
    const allTexts = [
      ...lay.metaSpecLines,
      ...lay.statusLines,
      ...lay.rightItems.map(x => x.text),
      ...lay.rowInfos.flatMap(r => r.stationLayouts.flatMap(s => [...s.nameLines, ...s.noteLines])),
    ];
    for (const t of allTexts) {
      assert.strictEqual(t.includes('…'), false, `Found ellipsis in ${ln.id}: ${t}`);
    }
  }
});

test('A16: Nanfeng omits unstarted straight intervals; surrounding KMZ & l0056 tracks have exact curves', () => {
  // 1) 南枫线：亭林—望园路、望园路—滴水湖区间未开工，不得拉直线，仅保留金山段4个真实曲线区间
  const nf = data.lines.find(l => l.id === 'nanfeng');
  assert.ok(nf, 'nanfeng must exist');
  assert.strictEqual(nf.stations.length, 7);
  assert.strictEqual(nf.intervals.length, 4, 'nanfeng must only have 4 started Jinshan intervals');
  assert.strictEqual(C.findIntervalBetween(nf, 4, 5), null, '亭林—望园路 unstarted gap must return null');
  assert.strictEqual(C.findIntervalBetween(nf, 5, 6), null, '望园路—滴水湖 unstarted gap must return null');
  assert.ok(C.findIntervalBetween(nf, 3, 4), '亭林西—亭林 started interval must exist');
  for (const iv of nf.intervals) {
    assert.ok(iv.coords.length >= 20, `nanfeng ${iv.id} must use curved l0062 track, got ${iv.coords.length} pts`);
  }

  // 2) 嘉闵线北延伸 / 苏锡常城际太仓先导段共享 l0056 曲线且无重复站点
  const sxc = data.lines.find(l => l.id === 'sxc_tc');
  const jm = data.lines.find(l => l.id === 'jiamin');
  assert.ok(sxc && jm);
  assert.strictEqual(sxc.intervals.length, 3);
  for (const iv of sxc.intervals) {
    assert.ok(iv.coords.length >= 15, `sxc_tc ${iv.id} must match curved l0056, got ${iv.coords.length} pts`);
  }
  assert.strictEqual(jm.stations[0].name, '北和公路', 'jiamin must start at 北和公路 without duplicating Taicang stations');

  // 3) 4个KMZ外省市域线全部按真实曲线截取，仅保留已开工段（水乡旅游线止于八坼，如通苏湖仅湖州段+苏州北—苏州东）
  const sxly = data.lines.find(l => l.id === 'sxly_js');
  assert.strictEqual(sxly.stations[sxly.stations.length - 1].name, '八坼');
  assert.ok(Math.abs(sxly.stations[sxly.stations.length - 1].coord[1] - 31.0454) < 0.005, '八坼 must snap to exact KMZ coord');
  for (const id of ['jiafeng', 'rtsh_hz', 'rtsh_sz', 'sxly_js']) {
    const ln = data.lines.find(l => l.id === id);
    const totalPts = ln.intervals.reduce((acc, iv) => acc + iv.coords.length, 0);
    assert.ok(totalPts >= 55, `${id} must use multi-vertex KMZ geometry, got total ${totalPts} pts`);
  }
  const rtshSz = data.lines.find(l => l.id === 'rtsh_sz');
  assert.strictEqual(rtshSz.intervals.length, 2);
  assert.ok(rtshSz.intervals[0].coords.length >= 40, '苏州北—桑田岛 must follow curved KMZ');
});

test('A17: Continuous event-timeline engine + directional TBM tunnel-filling preserves MapLibre line-offset orientation', () => {
  // 1) 全局事件流按日期排序且数量丰富
  const evs = C.buildGlobalEventStream(data, 'all', null);
  assert.ok(evs.length >= 400, `Expected >=400 global timeline events, got ${evs.length}`);
  for (let i = 1; i < evs.length; i++) {
    assert.ok(evs[i].days >= evs[i - 1].days, 'Global events must be monotonically sorted by days');
  }

  // 2) slicePolylineByFrac 反向掘进(reverseDir=true)时必须维持 from->to 折线朝向，防止 MapLibre line-offset 翻边
  const sampleCoords = [[121.0, 31.0], [121.1, 31.0], [121.2, 31.0]];
  const fwd = C.slicePolylineByFrac(sampleCoords, 0.25, false);
  assert.ok(Math.abs(fwd.headCoord[0] - 121.05) < 1e-6);
  assert.ok(fwd.doneCoords[0][0] < fwd.doneCoords[fwd.doneCoords.length - 1][0], 'forward doneCoords stays left->right');

  const rev = C.slicePolylineByFrac(sampleCoords, 0.25, true);
  assert.ok(Math.abs(rev.headCoord[0] - 121.15) < 1e-6, 'reverse headCoord bores 25% from endpoint (121.2 -> 121.15)');
  assert.ok(rev.doneCoords[0][0] < rev.doneCoords[rev.doneCoords.length - 1][0], 'reverse doneCoords MUST preserve original from->to order for line-offset');
  assert.ok(rev.remCoords[0][0] < rev.remCoords[rev.remCoords.length - 1][0], 'reverse remCoords MUST preserve original from->to order for line-offset');

  // 3) 22号线申通号(l22-iv4b) 在2023-10-01处于掘进中(0.25..0.75)，2024-09-10已贯通(1.0)
  const l22 = data.lines.find(l => l.id === 'line22');
  const ivShentong = l22.intervals.find(iv => iv.id === 'l22-iv4b');
  const midState = C.evaluateTrackAtDays(ivShentong, 'up', data, C.parseDateToDays('2023-10-01'));
  assert.strictEqual(midState.status, 'boring');
  assert.ok(midState.progress > 0.25 && midState.progress < 0.75, `Expected mid-drive progress, got ${midState.progress}`);
  const endState = C.evaluateTrackAtDays(ivShentong, 'up', data, C.parseDateToDays('2024-09-10'));
  assert.strictEqual(endState.status, 'breakthrough');
  assert.strictEqual(endState.progress, 1);

  // 4) 2024-03-15 连续日期地图产出实时盾构刀盘点位(含精确掘进方位角 bearing) + 双向分段掘进填充折线
  const geoMid = C.buildMapGeoJSONAtDate(data, '2024-03-15', {});
  assert.ok(geoMid.tbmHeadsFC.features.length >= 15, `Expected >=15 live TBM heads on 2024-03-15, got ${geoMid.tbmHeadsFC.features.length}`);
  for (const f of geoMid.tbmHeadsFC.features) {
    assert.strictEqual(typeof f.properties.bearing, 'number', `tbm_head ${f.properties.id} must have numeric bearing`);
    assert.ok(f.properties.bearing >= 0 && f.properties.bearing < 360, `bearing out of [0,360): ${f.properties.bearing}`);
  }
  assert.strictEqual(C.computeSegmentBearing([121.0, 31.0], [121.0, 31.1]), 0, 'Due North bearing = 0');
  assert.strictEqual(C.computeSegmentBearing([121.0, 31.0], [121.1, 31.0]), 90, 'Due East bearing = 90');
  assert.strictEqual(C.computeSegmentBearing([121.0, 31.1], [121.0, 31.0]), 180, 'Due South bearing = 180');
  assert.strictEqual(C.computeSegmentBearing([121.1, 31.0], [121.0, 31.0]), 270, 'Due West bearing = 270');
  assert.strictEqual(fwd.bearing, 90, 'Forward eastbound slice bearing = 90');
  assert.strictEqual(rev.bearing, 270, 'Reverse westbound slice bearing = 270');
  const guides = geoMid.twinFC.features.filter(f => f.properties.isGuide === 1);
  const fills = geoMid.twinFC.features.filter(f => f.properties.isGuide === 0 && f.properties.status === 'boring');
  assert.ok(guides.length >= 10 && fills.length >= 10, 'Boring twin tracks must split into unbored guide + directional amber fill');
});

test('A19: Top HUD partial-section mileage, opened-line exclusion, multi-line evolution, and key line milestones', () => {
  // 1) 部分段开工按分段统计：南枫线2026.11仅计33.5km（不含未开工62.1km东段），2025.06仅计3.2km先行节点
  const nf = data.lines.find(l => l.id === 'nanfeng');
  const nf2025 = C.computeLineActiveKmAtDays(nf, data, '2025-06-15');
  const nf2026 = C.computeLineActiveKmAtDays(nf, data, '2026-11-28');
  assert.strictEqual(nf2025.km, 3.2, `nanfeng 2025-06 should count only 3.2km pilot nodes, got ${nf2025.km}`);
  assert.strictEqual(nf2025.isPartial, true);
  assert.strictEqual(nf2026.km, 33.5, `nanfeng 2026-11 should count 33.5km Jinshan+pilot, NOT 95.6km, got ${nf2026.km}`);
  assert.strictEqual(nf2026.isPartial, true);

  // 21号线一期28.0km (2023-06) -> 一期+东延42.0km (2024-06)
  const l21 = data.lines.find(l => l.id === 'line21');
  assert.strictEqual(C.computeLineActiveKmAtDays(l21, data, '2023-06-01').km, 28.0);
  assert.strictEqual(C.computeLineActiveKmAtDays(l21, data, '2024-06-01').km, 42.0);

  // 2) 已完工/开通线路不再计入当前在建里程：机场联络线首通段(58.5km) 2024.12.27开通后归零，18二期(8.1km) 2025.12.27开通后归零
  const jcl = data.lines.find(l => l.id === 'jcl_p1');
  assert.strictEqual(C.computeLineActiveKmAtDays(jcl, data, '2024-12-20').km, 58.5);
  assert.strictEqual(C.computeLineActiveKmAtDays(jcl, data, '2024-12-28').km, 0);
  assert.strictEqual(C.computeLineActiveKmAtDays(jcl, data, '2024-12-28').isOpened, true);

  const l18 = data.lines.find(l => l.id === 'line18p2');
  assert.strictEqual(C.computeLineActiveKmAtDays(l18, data, '2025-12-20').km, 8.1);
  assert.strictEqual(C.computeLineActiveKmAtDays(l18, data, '2025-12-28').km, 0);

  const hudBeforeJcl = C.computeTopHudAtDays(data, '2024-12-20', {});
  const hudAfterJcl = C.computeTopHudAtDays(data, '2024-12-28', {});
  assert.ok(hudBeforeJcl.totalKm - hudAfterJcl.totalKm >= 58.0, 'Total under-construction km must drop by 58.5km when Airport Link opens');

  // 3) 左侧多线勾选分线演进：同时勾选 line22 + line13e，地图、事件流、顶端里程与7阶段关键节点全部严格限定于所选2线
  const sel = new Set(['line22', 'line13e']);
  const geoSel = C.buildMapGeoJSONAtDate(data, '2026-11-28', { selectedLineIds: sel });
  const renderedLineIds = new Set(geoSel.stationsFC.features.map(f => f.properties.lineId));
  assert.deepStrictEqual([...renderedLineIds].sort(), ['line13e', 'line22']);

  const evSel = C.buildGlobalEventStream(data, 'all', null, sel);
  assert.ok(evSel.length > 50 && evSel.every(e => sel.has(e.lineId)), 'Selected event stream must only include checked lines');

  const hudSel = C.computeTopHudAtDays(data, '2026-11-28', { selectedLineIds: sel });
  assert.strictEqual(hudSel.totalKm, 46.8, `line22(42.3)+line13e(4.5)=46.8km, got ${hudSel.totalKm}`);
  assert.strictEqual(hudSel.focusedMilestones.length, 2, 'HUD must render 7-stage key milestones for both selected lines');
  const l22Ms = hudSel.focusedMilestones.find(m => m.lineId === 'line22');
  assert.strictEqual(l22Ms.items.length, 7);
  assert.strictEqual(l22Ms.items.find(x => x.k === 'power').done, true, 'line22 电通 must be done by 2026-11-28');
  assert.strictEqual(l22Ms.items.find(x => x.k === 'open').done, false, 'line22 试运营 not yet done by 2026-11-28');
});

test('twin-track vs single-bore intervals emit distinct MapLibre features & snapshot diff works', () => {
  const geo = C.buildMapGeoJSON(data, '2026-11', {});
  const l19First = geo.twinFC.features.filter(f => f.properties.lineId === 'line19' && f.properties.from === '江杨南路' && f.properties.to === '泰和路');
  assert.strictEqual(l19First.length, 2);
  assert.strictEqual(l19First.find(f => f.properties.track === 'up').properties.status, 'boring');
  assert.strictEqual(l19First.find(f => f.properties.track === 'down').properties.status, 'breakthrough');

  const diff11 = C.computeSnapshotDiff(data, '2026-06', '2026-11');
  assert.ok(diff11.totalChanged > 40);
});

test('A80 & A81: Top HUD exposes active boring shield count and exact in-Shanghai vs outside-Shanghai mileage split', () => {
  // 1) 全网各关键时点：上海市内 + 市外 精确等于在建总里程，且盾构掘进条数只计双线/大盾构隧道（不含高架架梁与明挖）
  for (const dt of ['2022-12-15', '2023-06-15', '2024-03-15', '2025-06-15', '2026-11-28']) {
    const hud = C.computeTopHudAtDays(data, dt, {});
    const geo = C.buildMapGeoJSONAtDate(data, dt, {});
    assert.strictEqual(typeof hud.shanghaiKm, 'number', `${dt} must report numeric shanghaiKm`);
    assert.strictEqual(typeof hud.outsideKm, 'number', `${dt} must report numeric outsideKm`);
    assert.strictEqual(Math.round((hud.shanghaiKm + hud.outsideKm) * 10) / 10, hud.totalKm, `${dt} shanghaiKm + outsideKm must equal totalKm`);
    assert.strictEqual(hud.shanghaiKm, Math.round((hud.byCat['市区地铁'] + hud.byCat['市域铁路']) * 10) / 10);
    assert.strictEqual(hud.outsideKm, hud.byCat['环沪城际']);
    assert.strictEqual(typeof hud.shieldBoring, 'number', `${dt} must report numeric shieldBoring`);
    assert.strictEqual(hud.shieldBoring, hud.shieldBoringTwin + hud.shieldBoringSingleBore);
    assert.strictEqual(hud.shieldBoring, hud.shieldBoringShanghai + hud.shieldBoringOutside);
    assert.strictEqual(hud.shieldBoring + hud.nonShieldBoring, geo.kpi.trackBoring, `${dt} shieldBoring + nonShieldBoring must match map trackBoring`);
  }

  // 2) 2026-11-28 具体核验：上海市内 397.4km / 市外 183.1km / 总计 580.5km，盾构掘进 53 条（51 单洞单线 + 2 大盾构）
  const hudNow = C.computeTopHudAtDays(data, '2026-11-28', {});
  assert.strictEqual(hudNow.shanghaiKm, 397.4);
  assert.strictEqual(hudNow.outsideKm, 183.1);
  assert.strictEqual(hudNow.totalKm, 580.5);
  assert.strictEqual(hudNow.shieldBoring, 53);
  assert.strictEqual(hudNow.shieldBoringTwin, 51);
  assert.strictEqual(hudNow.shieldBoringSingleBore, 2);

  // 3) 分类筛选与多线勾选严格联动市内/市外里程与盾构掘进条数
  const hudMetro = C.computeTopHudAtDays(data, '2026-11-28', { categoryFilter: '市区地铁' });
  assert.strictEqual(hudMetro.outsideKm, 0);
  assert.strictEqual(hudMetro.shanghaiKm, hudMetro.totalKm);
  assert.strictEqual(hudMetro.shieldBoringOutside, 0);
  assert.ok(hudMetro.shieldBoring > 0);

  const hudOut = C.computeTopHudAtDays(data, '2026-11-28', { categoryFilter: '环沪城际' });
  assert.strictEqual(hudOut.shanghaiKm, 0);
  assert.strictEqual(hudOut.outsideKm, hudOut.totalKm);
  assert.strictEqual(hudOut.shieldBoringShanghai, 0);

  // 高架线（南枫线）无盾构区间，shieldBoring 必须为 0
  const hudNf = C.computeTopHudAtDays(data, '2026-11-28', { selectedLineIds: new Set(['nanfeng']) });
  assert.strictEqual(hudNf.shanghaiKm, 33.5);
  assert.strictEqual(hudNf.outsideKm, 0);
  assert.strictEqual(hudNf.shieldBoring, 0);

  // 跨区域多线勾选（line19 市内 + jiafeng 市外）同时体现两地里程
  const hudMix = C.computeTopHudAtDays(data, '2026-11-28', { selectedLineIds: new Set(['line19', 'jiafeng']) });
  assert.strictEqual(hudMix.shanghaiKm, 46.2);
  assert.strictEqual(hudMix.outsideKm, 35.1);
  assert.strictEqual(hudMix.totalKm, 81.3);
  assert.ok(hudMix.shieldBoring > 0);
});

test('A83 & A84: Dongjinglu depot connects only to 凌空北路 (not 高宝路), and station orange/yellow follow monotonic Red->Orange->Yellow->Lime progression', () => {
  // A83: 22号线东靖路车辆段不连接高宝路，仅接轨凌空北路
  const dp = data.depots.find(d => d.id === 'dp-dongjing');
  assert.ok(dp, 'dp-dongjing must exist');
  assert.strictEqual(dp.connectStation.includes('高宝路'), false, `dp-dongjing connectStation must not include 高宝路, got ${dp.connectStation}`);
  assert.strictEqual(dp.connectStation, '凌空北路');
  const l22 = data.lines.find(l => l.id === 'line22');
  const stGaobao = l22.stations.find(s => s.name === '高宝路');
  const stLingkong = l22.stations.find(s => s.name === '凌空北路');
  assert.ok(Array.isArray(dp.leadTrack) && dp.leadTrack.length >= 2);
  const distTo = (pt, target) => Math.hypot(pt[0] - target[0], pt[1] - target[1]);
  const minDistGaobao = Math.min(...dp.leadTrack.map(pt => distTo(pt, stGaobao.coord)));
  const minDistLingkong = Math.min(...dp.leadTrack.map(pt => distTo(pt, stLingkong.coord)));
  assert.ok(minDistGaobao > 0.015, `dp-dongjing leadTrack must not approach 高宝路, minDist=${minDistGaobao}`);
  assert.ok(minDistLingkong < 0.002, `dp-dongjing leadTrack must connect to 凌空北路, minDist=${minDistLingkong}`);

  // A84: 车站阶段色阶单调递增：围护(#EF4444 红) -> 开挖/结构(#F97316 橙) -> 回筑(#FACC15 黄) -> 主体封顶(#84CC16 黄绿)
  assert.strictEqual(C.STATION_STAGES.enclosure.color, '#EF4444');
  assert.strictEqual(C.STATION_STAGES.excavation.color, '#F97316');
  assert.strictEqual(C.STATION_STAGES.backfill.color, '#FACC15');
  assert.strictEqual(C.STATION_STAGES.capped.color, '#84CC16');
});

test('A89, A92, A93: Elevated station wording (no 开挖), focusDepotId dims lines, highlightDiff dims unchanged features', () => {
  // A93: 高架站（如17号线西延西岑站）不可出现「开挖」字样
  const elevExc = C.getStationStageForType('excavation', 'elevated');
  assert.strictEqual(elevExc.label.includes('开挖'), false, `Elevated excavation label must not say 开挖, got ${elevExc.label}`);
  assert.strictEqual(elevExc.short.includes('开挖'), false, `Elevated excavation short must not say 开挖, got ${elevExc.short}`);
  assert.strictEqual(elevExc.label, '主体结构');
  assert.strictEqual(C.getStationStageForType('enclosure', 'elevated').short, '桩基');
  assert.strictEqual(C.getStationStageForType('backfill', 'elevated').short, '上部');
  assert.strictEqual(C.getStationStageForType('excavation', 'underground').short, '开挖');

  // A92: focusDepotId 时所有线路均应淡化，仅被聚焦车辆基地保持亮显
  const dp = data.depots[0];
  const geoDp = C.buildMapGeoJSONAtDate(data, '2026-11-28', { focusDepotId: dp.id });
  assert.ok(geoDp.stationsFC.features.every(f => f.properties.dimmed === 1), 'focusDepotId must dim all line stations');
  const focusedDpFeat = geoDp.depotsFC.features.find(f => f.properties.id === dp.id);
  const otherDpFeat = geoDp.depotsFC.features.find(f => f.properties.id !== dp.id);
  assert.strictEqual(focusedDpFeat.properties.dimmed, 0);
  if (otherDpFeat) assert.strictEqual(otherDpFeat.properties.dimmed, 1);

  // A89: highlightDiff=true 时未变化工点必须淡化 (dimmed=1)，变化工点保持亮显 (dimmed=0, changed=1)
  const diff = C.computeSnapshotDiff(data, '2026-06', '2026-11');
  const geoDiff = C.buildMapGeoJSONAtDate(data, '2026-11-28', { diff, highlightDiff: true });
  const changedSt = geoDiff.stationsFC.features.filter(f => f.properties.changed === 1);
  const unchangedSt = geoDiff.stationsFC.features.filter(f => f.properties.changed === 0);
  assert.ok(changedSt.length > 0 && unchangedSt.length > 0);
  assert.ok(changedSt.every(f => f.properties.dimmed === 0), 'Changed stations must stay bright in diff mode');
  assert.ok(unchangedSt.every(f => f.properties.dimmed === 1), 'Unchanged stations must dim in diff mode');
});

test('A108: Nanfeng Jinshan section uses 沪府规划〔2026〕165号 alignment and Zhujing depot sits south of Tingfeng Hwy connected to 朱泾东', () => {
  const nf = data.lines.find(l => l.id === 'nanfeng');
  const stJsb = nf.stations.find(s => s.name === '金山北站');
  const stZjd = nf.stations.find(s => s.name === '朱泾东');
  assert.ok(stJsb && stJsb.coord[1] < 30.892 && stJsb.coord[1] > 30.889, `金山北站 must be south of old site at Legoland north, got ${stJsb && stJsb.coord}`);
  assert.ok(stZjd && stZjd.coord[0] > 121.212 && stZjd.coord[0] < 121.2155, `朱泾东 must sit east of G1503 and west of 鸿尊路 per official Sheet 5, got ${stZjd && stZjd.coord}`);

  const dp = data.depots.find(d => d.id === 'dp-zhujing');
  assert.ok(dp, 'dp-zhujing must exist');
  assert.strictEqual(dp.connectStation, '朱泾东', `dp-zhujing must connect directly to 朱泾东, got ${dp.connectStation}`);
  assert.ok(dp.coord[1] < 30.896 && dp.coord[0] > 121.211 && dp.coord[0] < 121.222, `dp-zhujing must sit south of 亭枫公路 between 新利路 and 鸿安南路, got ${dp.coord}`);
  const distLeadToZjd = Math.hypot(dp.leadTrack[0][0] - stZjd.coord[0], dp.leadTrack[0][1] - stZjd.coord[1]);
  assert.ok(distLeadToZjd < 0.0005, `dp-zhujing leadTrack must start at 朱泾东, dist=${distLeadToZjd}`);
  const maxLeadLon = Math.max(...dp.leadTrack.map(pt => pt[0]));
  assert.ok(maxLeadLon > 121.227, `A112: dp-zhujing leadTrack must model the official east-end 180-deg loop west of 张泾河, maxLon=${maxLeadLon}`);

  // Zero non-station middle-dots in construction_progress.json
  const rawCp = JSON.stringify(data);
  const allowedDots = ['一大会址·黄陂南路', '一大会址·新天地', '蟠祥路·国家会计学院'];
  let cleaned = rawCp;
  for (const nm of allowedDots) cleaned = cleaned.split(nm).join('');
  assert.strictEqual(cleaned.includes('·'), false, 'construction_progress.json must not contain non-station middle-dots');
});

test('A113: All 15 Shanghai under-construction depots sit in verified 2024-2026 official parcels with smooth curved leadTracks', () => {
  const shanghaiDepotBounds = {
    'dp-chengjiang':  [121.445, 121.454, 31.080, 31.085],
    'dp-tieshan':     [121.443, 121.452, 31.380, 31.386], // 2024-07-25 relocated SW of 铁山路/宝杨路
    'dp-zhenru':      [121.407, 121.414, 31.256, 31.262], // south of Line 20 (府村路以西/礼泉路以北)
    'dp-huadong':     [121.641, 121.650, 31.314, 31.321], // 沪府规划〔2024〕131号 华东路以北/集海路以东
    'dp-liuchen':     [121.701, 121.709, 31.152, 31.158], // 南六公路以东/川沙路以西/六陈路以北
    'dp-dongjing':    [121.640, 121.648, 31.292, 31.297],
    'dp-chenjiazhen': [121.844, 121.854, 31.542, 31.551], // NW of 裕安站
    'dp-beizhai':     [121.336, 121.343, 31.228, 31.234], // west of S20 (北翟路1350号)
    'dp-dongjing12':  [121.239, 121.246, 31.088, 31.093], // 沪府规划〔2025〕171号 沈砖公路/刘五公路西南
    'dp-huanchengbei':[121.472, 121.481, 30.963, 30.970], // east of 望园路 / south of S324
    'dp-madong':      [121.289, 121.298, 31.366, 31.374], // 沪府规划〔2025〕199号 G1503以南/澄浏中路以东
    'dp-shenkun':     [121.324, 121.331, 31.170, 31.178], // SSE of Hongqiao T2
    'dp-xiayan':      [121.787, 121.795, 31.062, 31.071], // east of G1503 / north of 拱极东路
    'dp-qingpu':      [121.102, 121.111, 31.130, 31.138], // QPC10007 TOD parcel NE of 青浦新城南
    'dp-zhujing':     [121.211, 121.222, 30.892, 30.897], // 沪府规划〔2026〕165号 south of 亭枫公路
    'dp-taicang':     [121.178, 121.189, 31.518, 31.527], // A115: NW of 太仓站, west of 沪苏通铁路
    'dp-hongqiao':    [120.015, 120.030, 31.000, 31.013], // A115: 长兴县洪桥镇东侧
  };
  assert.strictEqual(data.depots.length, 17, `Expected all 17 depots audited, got ${data.depots.length}`);
  for (const [id, [minLon, maxLon, minLat, maxLat]] of Object.entries(shanghaiDepotBounds)) {
    const dp = data.depots.find(d => d.id === id);
    assert.ok(dp, `Missing Shanghai depot ${id}`);
    const [lon, lat] = dp.coord;
    assert.ok(lon >= minLon && lon <= maxLon && lat >= minLat && lat <= maxLat,
      `${id} coord [${lon}, ${lat}] outside verified parcel [${minLon}..${maxLon}, ${minLat}..${maxLat}]`);
    assert.ok(Array.isArray(dp.leadTrack) && dp.leadTrack.length >= 10,
      `${id} must have smooth multi-vertex curved leadTrack (>=10 pts), got ${dp.leadTrack && dp.leadTrack.length}`);
    const minDistToCoordM = Math.min(...dp.leadTrack.map(pt =>
      Math.hypot((pt[0] - lon) * 95500, (pt[1] - lat) * 111100)
    ));
    assert.ok(minDistToCoordM < 30, `${id} leadTrack must pass through depot coord (<30m), got ${minDistToCoordM.toFixed(1)}m`);
  }
});

console.log(`All ${passed} construction_core & JCYChart tests PASSED.`);
