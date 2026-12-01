'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const V = require('../src/viewer_core.js');

const ROOT = path.resolve(__dirname, '..');
const linesFC = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/net/lines.geojson'), 'utf8'));
const stopsFC = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/net/stops.geojson'), 'utf8'));
const idxRaw = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/net/index.json'), 'utf8'));
const timeline = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/net/timeline.json'), 'utf8'));

// 1. Geodesic & polyline slicing contracts
const d = V.haversineKm([121.4737, 31.2304], [121.4837, 31.2304]);
assert(d > 0.9 && d < 1.05, '1/100 deg lon at Shanghai lat should be ~0.95 km, got ' + d);

const poly = [[121.40, 31.20], [121.45, 31.20], [121.50, 31.20]];
const cum = V.polylineCumDistKm(poly);
const tot = cum[cum.length - 1];
assert(Math.abs(tot - V.polylineLengthKm(poly)) < 1e-9);
const half = V.slicePolylineByRatio(poly, cum, tot, 0.5);
assert(half && Math.abs(half.tip[0] - 121.45) < 1e-4, 'midpoint tip should be near 121.45');
const quarter = V.slicePolylineByRatio(poly, cum, tot, 0.25);
assert(quarter && Math.abs(quarter.tip[0] - 121.425) < 1e-4, 'quarter tip should be near 121.425');
assert.strictEqual(V.slicePolylineByRatio(poly, cum, tot, 0), null, 'ratio=0 yields null');

// 2. Real Shanghai dataset integration: line metrics, network metrics, station metrics, timeline coverage
const parsedIdx = V.parseNetIndex(idxRaw);
const linesMap = V.normalizeLines(linesFC);
const stops = V.stopList(stopsFC);
const lineGroups = V.buildLineGroups(linesMap, parsedIdx.lineGroups || []);
const groupTree = V.buildGroupTree(parsedIdx.stationGroups, stops);
const view = V.buildStopView(stops, { linesMap, lineGroups, tree: groupTree });

// Line 1 metrics (authoritative researched mileage, zero chord estimation)
const m1 = V.computeLineMetrics('l0015', linesMap, stops, lineGroups, timeline);
assert.strictEqual(m1.totalKm, undefined, 'Raw chord totalKm field must stay removed');
assert.strictEqual(m1.avgSpacingKm, undefined);
assert.strictEqual(m1.officialKm, 36.9, 'Line 1 officialKm expected 36.9, got ' + m1.officialKm);
assert.strictEqual(m1.existingKm, 36.9);
assert.strictEqual(m1.approvedKm, 0);
assert.strictEqual(m1.stopCount, 29, 'Line 1 stopCount expected 29, got ' + m1.stopCount);
assert.strictEqual(m1.firstOpen, '1993-05-28');
assert(m1.stages.length >= 5, 'Line 1 should have >=5 chronological stages');
assert(m1.stages.filter((s) => s.stage === 'opened').every((s) => Number.isFinite(s.km) && s.km > 0), 'Opened stages must carry authoritative km');
assert(m1.stages.filter((s) => s.stage === 'future').every((s) => s.km === null), 'Unapproved future stages must have km=null');

// Authoritative cross-line / shared-track / handover mileage contracts
const m2 = V.computeLineMetrics('l0016', linesMap, stops, lineGroups, timeline);
assert.strictEqual(m2.existingKm, 65.5);
assert.strictEqual(m2.approvedKm, 3.6);
assert.strictEqual(m2.officialKm, 69.1);
const m4 = V.computeLineMetrics('l0018', linesMap, stops, lineGroups, timeline);
assert.strictEqual(m4.officialKm, 33.7, 'Line 4 loop operating mileage should be 33.7 km');
assert(m4.kmNote.includes('22.0'), 'Line 4 kmNote should document 22.0 km independent track');
const m5 = V.computeLineMetrics('l0019', linesMap, stops, lineGroups, timeline);
assert.strictEqual(m5.officialKm, 37.4, 'Line 5 current operating mileage incl. branch should be 37.4 km');
const m19 = V.computeLineMetrics('l0034', linesMap, stops, lineGroups, timeline);
assert.strictEqual(m19.officialKm, 46.2);
const m23 = V.computeLineMetrics('l0038', linesMap, stops, lineGroups, timeline);
assert.strictEqual(m23.officialKm, 28.6);
const mSfq = V.computeLineMetrics('l0067', linesMap, stops, lineGroups, timeline);
assert.strictEqual(mSfq.officialKm, 52.4);
const mNf = V.computeLineMetrics('l0062', linesMap, stops, lineGroups, timeline);
assert.strictEqual(mNf.officialKm, 95.6);
const mNh = V.computeLineMetrics('l0065', linesMap, stops, lineGroups, timeline);
assert.strictEqual(mNh.officialKm, 34.9);
const m26 = V.computeLineMetrics('l0001', linesMap, stops, lineGroups, timeline);
assert.strictEqual(m26.officialKm, null, 'Unapproved future Line 26 must not fabricate mileage');

// Grouped line (Line 10 = main + branch)
const m10 = V.computeLineMetrics('l0025', linesMap, stops, lineGroups, timeline);
assert(m10.memberIds.length === 2 && m10.stopCount > 30 && m10.officialKm === 46.0, 'Line 10 grouped metrics should aggregate main + branch stops and 46.0 km');

// Network metrics (authoritative deduplicated mileage + physical station & line counts)
const netAll = V.computeNetworkMetrics(linesMap, stops, lineGroups, view, { phaseActive: false }, timeline);
const netEx = V.computeNetworkMetrics(linesMap, stops, lineGroups, view, { phaseActive: true, phases: new Set(['existing']) }, timeline);
const netAp = V.computeNetworkMetrics(linesMap, stops, lineGroups, view, { phaseActive: true, phases: new Set(['approved']) }, timeline);
const netFut = V.computeNetworkMetrics(linesMap, stops, lineGroups, view, { phaseActive: true, phases: new Set(['future']) }, timeline);
assert.strictEqual(netAll.total.km, undefined, 'Legacy chord total.km must stay absent');
assert.strictEqual(netAll.mileage.existing, 961.6, 'Deduplicated existing network mileage must be 961.6 km');
assert.strictEqual(netAll.mileage.metroOnlyExisting, 905.2, 'Metro-only (excl. Jinshan) existing mileage must be 905.2 km');
assert.strictEqual(netAll.mileage.approved, 599.4, 'Approved + near-term mileage must be 599.4 km');
assert.strictEqual(netAll.mileage.total, 1561.0, 'Total authoritative mileage must be 1561.0 km');
assert.strictEqual(netEx.mileage.active, 961.6);
assert.strictEqual(netAp.mileage.active, 599.4);
assert.strictEqual(netFut.mileage.active, null, 'Unapproved future phase must not display fabricated km');
assert(netAll.total.stations > 700, 'Physical stations expected >700, got ' + netAll.total.stations);
assert(netEx.active.stations > 350 && netEx.active.stations < netAll.total.stations);

// Station metrics on People's Square (g0023 or similar multi-line station)
const peoplesSqPin = view.pins.find((p) => p.name === '人民广场') || (view.pills.find((pl) => pl.pin && pl.pin.name === '人民广场') || {}).pin;
assert(peoplesSqPin, 'People Square pin should exist');
const stFocus = V.stationFocusOf(peoplesSqPin, linesMap, lineGroups, groupTree, parsedIdx.indexOrder);
const stMetrics = V.computeStationMetrics(stFocus, peoplesSqPin, linesMap, stops, lineGroups, groupTree, timeline);
assert(stMetrics.lineDetails.length >= 3, 'People Square should have >=3 lines');
assert(stMetrics.transferLabel.includes('换乘站'));
assert(stMetrics.earliestOpen.startsWith('1995'), 'People Square opened 1995, got ' + stMetrics.earliestOpen);
assert(stMetrics.lineDetails.every((d) => d.cumKm === undefined && d.totalKm === undefined && d.prev && d.next && d.prev.km === undefined && d.next.km === undefined));

// UI cutover contract: authoritative #nsKm & #tlKm restored, while chord inter-station distances & cluttered build/approve km remain absent
const htmlSrc = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const viewerSrc = fs.readFileSync(path.join(ROOT, 'src/viewer.js'), 'utf8');
assert.strictEqual(typeof V.formatKm, 'function', 'formatKm must be exported from viewer_core');
assert.strictEqual(V.formatKm(961.6), '961.6');
assert.strictEqual(V.formatKm(null), '—');
assert(htmlSrc.includes('id="nsKm"') && htmlSrc.includes('id="tlKm"'), 'Authoritative mileage elements #nsKm and #tlKm must exist in index.html');
for (const forbidden of ['id="tlApproveKm"', 'id="tlBuildKm"', 'lp-seg-dist']) {
  assert(!htmlSrc.includes(forbidden), 'index.html must not contain removed chord/clutter token: ' + forbidden);
  assert(!viewerSrc.includes(forbidden), 'src/viewer.js must not contain removed chord/clutter token: ' + forbidden);
}

// Timeline milestone resolution
assert.strictEqual(V.timelineMilestoneAt(timeline, 1993.41).title, '1号线南段通车');
assert(V.timelineMilestoneAt(timeline, 2025.99).title.includes('18号线二期'));
assert(V.timelineMilestoneAt(timeline, 2039.5).stage === 'corridor');

// Historical station name changes & line-scoped disambiguation (4号线 vs 6号线 浦电路)
assert.strictEqual(V.stationNameAt(timeline, '锦江乐园', ['l0015'], 1995.0), '虹梅路');
assert.strictEqual(V.stationNameAt(timeline, '锦江乐园', ['l0015'], 2002.0), '锦江乐园');
assert.strictEqual(V.stationNameAt(timeline, '世纪大道', ['l0016'], 2002.0), '东方路');
assert.strictEqual(V.stationNameAt(timeline, '世纪大道', ['l0016', 'l0018'], 2007.0), '世纪大道');
assert.strictEqual(V.stationNameAt(timeline, '浦东南路', ['l0016'], 2015.0), '东昌路');
assert.strictEqual(V.stationNameAt(timeline, '浦东南路', ['l0016', 'l0030'], 2024.8), '浦东南路');
assert.strictEqual(V.stationNameAt(timeline, '国家会展中心', ['l0016'], 2012.0), '徐泾东');
assert.strictEqual(V.stationNameAt(timeline, '国家会展中心', ['l0016', 'l0032'], 2020.0), '徐泾东 / 诸光路');
assert.strictEqual(V.stationNameAt(timeline, '国家会展中心', ['l0016', 'l0032'], 2025.0), '国家会展中心');
assert.strictEqual(V.stationNameAt(timeline, '浦电路', ['l0018'], 2010.0), '浦电路');
assert.strictEqual(V.stationNameAt(timeline, '浦电路', ['l0018'], 2025.0), '向城路');
assert.strictEqual(V.stationNameAt(timeline, '浦电路', ['l0020'], 2025.0), '浦电路');
assert.strictEqual(V.stationNameAt(timeline, '人民广场', ['l0015'], 1995.0), '人民广场');
assert.strictEqual(V.stationNameAt(timeline, '人民广场', ['l0016'], 2000.5), '人民公园');
assert.strictEqual(V.stationNameAt(timeline, '人民广场', ['l0016'], 2000.7), '人民广场');
assert.strictEqual(V.stationNameAt(timeline, '上海科技馆', ['l0033'], 2022.5), '迎春路');
assert.strictEqual(V.stationNameAt(timeline, '上海科技馆', ['l0016'], 2022.5), '上海科技馆');

// Line 5 branch -> Line 23 handover metadata, groundbreaking buildTime, and unapproved future/corridor ordering
const segL5Branch = V.segmentOpenMeta(timeline, 'l0038', 18);
assert(segL5Branch.handover && segL5Branch.handover.mainId === 'l0019' && segL5Branch.handover.beforeTime === 2028.95,
  'Line 5 branch (l0038 seg 18) should hand over from l0019 at 2028.95');
assert.strictEqual(segL5Branch.handover.color, '#944D9A');
assert.strictEqual(V.segmentOpenMeta(timeline, 'l0015', 20).buildTime, 1990.18, 'Line 1 groundbreaking should be 1990.18');
assert.strictEqual(V.segmentOpenMeta(timeline, 'l0015', 20).approveTime, 1986.62, 'Line 1 approval should be 1986.62');
assert.strictEqual(V.segmentOpenMeta(timeline, 'l0036', 6).buildTime, 2022.02, 'Line 21 groundbreaking should be 2022.02');
assert.strictEqual(V.segmentOpenMeta(timeline, 'l0036', 6).approveTime, 2018.95, 'Line 21 NDRC 3rd-round approval should be 2018.95');
assert.strictEqual(V.segmentOpenMeta(timeline, 'l0067', 0).approveTime, 2021.43, 'Shifanqu line approval should be 2021.43');
const seg20Mid = V.segmentOpenMeta(timeline, 'l0035', 10);
const seg26 = V.segmentOpenMeta(timeline, 'l0001', 0);
assert.strictEqual(seg20Mid.open, '预计2032-12');
assert.strictEqual(seg26.open, '远期规划', 'Line 26 should be 远期规划 without fabricated completion year');
assert.strictEqual(seg26.stage, 'future');
assert.strictEqual(seg26.approveTime, null, 'Unapproved Line 26 must not have an approveTime');
assert.strictEqual(seg26.buildTime, null, 'Unstarted Line 26 must not have a buildTime');
assert(seg26.time > seg20Mid.time, 'Line 26 must come strictly after all under-construction lines (20中段)');

// Plan approvals, near-term undated zone, deferred stations, and chronological key events contracts
assert(Array.isArray(timeline.planApprovals) && timeline.planApprovals.length >= 7, 'Should include all major construction plan approvals including 3rd-round re-adjustment');
assert(timeline.planApprovals.some((p) => p.title === '《上海轨道交通第三期建设规划》（2018年~2023年）'), 'Should include 3rd construction plan banner title');
assert(timeline.planApprovals.some((p) => p.title === '《上海轨道交通第三期建设规划再调整》（2018年~2032年）'), 'Should include 3rd construction plan re-adjustment (2018-2032)');
// Near-term undated planning zone strictly between 2032-12 (2032.95) and 远期规划 (2035.0)
for (const [lid, si, desc] of [
  ['l0016', 30, '2号线南延伸（T1/T2—T3）'],
  ['l0056', 22, '嘉闵线南延伸（银都路—旗忠网球中心）'],
  ['l0064', 2, '浦南线（上海科技馆—国际创新协同区）'],
  ['l0012', 0, '机场联络线南站支线（三林南—上海南站）'],
  ['l0051', 4, '奉贤线一期'],
  ['l0062', 0, '南枫线 亭林—四团段'],
  ['l0065', 5, '南枫线 四团—滴水湖北段'],
]) {
  const sm = V.segmentOpenMeta(timeline, lid, si);
  assert.strictEqual(sm.stage, 'near_term', `${desc} should be in near_term stage`);
  assert.strictEqual(sm.open, '近期规划', `${desc} should display 近期规划`);
  assert(sm.time > seg20Mid.time && sm.time < seg26.time, `${desc} (${sm.time}) must be strictly between 2032-12 and 远期规划`);
}
// Updated A68 schedules: 南枫线金山段 (2027开工, 2031通车), 示范区线全线 (2029-12), 19号线 (北2027-12 / 南2028-12 / 中2031-12), 20号线 (西东2030-12 / 中2032-12), 23号线 (2028-12)
const segNfJs = V.segmentOpenMeta(timeline, 'l0062', 7);
assert.strictEqual(segNfJs.stage, 'approved');
assert.strictEqual(segNfJs.buildTime, 2027.05, '南枫线金山段 buildTime should be 2027.05');
assert.strictEqual(segNfJs.open, '预计2031-12', '南枫线金山段 open should be 预计2031-12');
assert(timeline.keyEvents.some((e) => e.id === 'gb-2027-nfjs' && e.time === 2027.05), 'Should emit gb-2027-nfjs groundbreaking event');
for (const sfqId of ['l0067', 'l0068', 'l0069']) {
  const sfqMeta = V.segmentOpenMeta(timeline, sfqId, 0);
  assert.strictEqual(sfqMeta.open, '预计2029-12', `${sfqId} should open 预计2029-12`);
  assert.strictEqual(sfqMeta.stage, 'approved');
}
const l67 = linesMap.get('l0067');
assert(l67 && l67.segments.every((s) => s.segStatus === 'approved'), 'All segments of l0067 (示范区线) must be segStatus=approved');
assert.strictEqual(V.segmentOpenMeta(timeline, 'l0035', 2).open, '预计2030-12');
assert.strictEqual(V.segmentOpenMeta(timeline, 'l0035', 13).open, '预计2030-12');
assert.strictEqual(V.segmentOpenMeta(timeline, 'l0035', 8).open, '预计2032-12');
assert.strictEqual(V.segmentOpenMeta(timeline, 'l0038', 0).open, '预计2028-12');
// Airport Link South Station branch (l0012) must be segStatus=approved and approved in 2018-12
const l12 = linesMap.get('l0012');
assert(l12 && l12.segments.length === 1 && l12.segments[0].segStatus === 'approved', 'l0012 segStatus must be approved');
assert.strictEqual(V.segmentOpenMeta(timeline, 'l0012', 0).approveTime, 2018.95);

// Coincident 3-line stations 镇坪路 (g0052) and 金沙江路 (g0095) must render as big circle pins (not dropped into degenerate zero-length pills)
for (const [gid, nm] of [['g0052', '镇坪路'], ['g0095', '金沙江路']]) {
  const pin = view.pins.find((p) => p.groupId === gid);
  assert(pin && pin.big === true && pin.groupType === 'same-station' && pin.name === nm,
    `${nm} (${gid}) must exist in view.pins as a clickable big transfer circle`);
  assert(!view.pills.some((p) => p.groupId === gid), `${nm} (${gid}) must not emit a zero-length pill`);
}

// 潘广路 (g0343) must be a 2-line same-station transfer between 7号线 (l0021) and future 宝嘉线 (l0047)
const pgPin = view.pins.find((p) => p.name === '潘广路' && p.groupType === 'same-station');
assert(pgPin && pgPin.groupId === 'g0343' && pgPin.big === true, '潘广路 must be a same-station transfer pin (g0343)');
assert(pgPin.lineIds.includes('l0021') && pgPin.lineIds.includes('l0047'), '潘广路 must link 7号线 (l0021) and 宝嘉线 (l0047)');
const pgFocus = V.stationFocusOf(pgPin, linesMap, lineGroups, groupTree, parsedIdx.indexOrder);
const pgMetrics = V.computeStationMetrics(pgFocus, pgPin, linesMap, stops, lineGroups, groupTree, timeline);
assert.strictEqual(pgMetrics.lineDetails.length, 2, '潘广路 station page must list 2 lines');
assert(pgMetrics.lineDetails.some((d) => d.name === '7号线') && pgMetrics.lineDetails.some((d) => d.name === '宝嘉线'),
  '潘广路 station page must list both 7号线 and 宝嘉线');
assert.strictEqual(pgMetrics.earliestOpen, '2010-12-28');
assert(timeline.deferredStations && timeline.deferredStations['l0030-s08'] && timeline.deferredStations['l0026-s06'] && timeline.deferredStations['l0013-s32'],
  'Should include real deferred stations (14号线龙居路, 11号线陈翔公路, 15号线桂林路)');
// Line 19 updated schedule: 北段 2027-12, 南段 2028-12, 中段 2031-12; 18号线江杨南路同步 2027-12
assert.strictEqual(V.segmentOpenMeta(timeline, 'l0034', 28).open, '预计2027-12', 'Line 19 北段 should open 预计2027-12');
assert.strictEqual(V.segmentOpenMeta(timeline, 'l0034', 34).open, '预计2027-12', 'Line 19 北段 end should open 预计2027-12');
assert.strictEqual(V.segmentOpenMeta(timeline, 'l0034', 2).open, '预计2028-12', 'Line 19 南段 should open 预计2028-12');
assert.strictEqual(V.segmentOpenMeta(timeline, 'l0034', 15).open, '预计2031-12', 'Line 19 中段 should open 预计2031-12');
assert.strictEqual(timeline.deferredStations['l0033-s29'].openTime, 2027.95, '18号线江杨南路 should open 2027.95 with 19北段');
for (const sid of ['l0034-s35', 'l0034-s36', 'l0034-s37', 'l0034-s38']) {
  assert(!timeline.deferredStations[sid], `Obsolete deferred station ${sid} must be removed`);
}
// Line 13 West -> Line 29 handover on l0044 seg 8..10
const seg13West = V.segmentOpenMeta(timeline, 'l0044', 8);
assert.strictEqual(seg13West.open, '预计2027-10', 'l0044 seg 8 (前湾公园—国家会展中心) should first open 2027-10 as 13西延');
assert(seg13West.handover && seg13West.handover.mainId === 'l0029' && seg13West.handover.beforeLineId === 'l0044' && seg13West.handover.color === '#E999C0',
  'l0044 seg 8 must carry Line 13 handover metadata before Line 29 opens');
// Line 20 北新园路—高东东 (l0035 seg 22) must be unapproved 远期规划
const seg20East = V.segmentOpenMeta(timeline, 'l0035', 22);
assert.strictEqual(seg20East.open, '远期规划', 'Line 20 北新园路—高东东 must be 远期规划');
assert.strictEqual(seg20East.approveTime, null, 'Line 20 北新园路—高东东 must not have approveTime');
assert.strictEqual(seg20East.buildTime, null, 'Line 20 北新园路—高东东 must not have buildTime');
// Key events: rename & deferred station openings must include close-up coords & pauseMs >= 1200
assert(Array.isArray(timeline.keyEvents) && timeline.keyEvents.length >= 60, 'Should generate rich chronological keyEvents feed');
const renameEvents = timeline.keyEvents.filter((e) => e.type === 'rename');
const stationEvents = timeline.keyEvents.filter((e) => e.type === 'station');
assert(renameEvents.length >= 10, 'Should emit individual station rename events');
assert(stationEvents.length >= 10, 'Should emit individual deferred-station opening events');
for (const e of renameEvents.concat(stationEvents)) {
  assert(Array.isArray(e.coord) && e.coord.length === 2 && Number.isFinite(e.coord[0]) && Number.isFinite(e.coord[1]),
    `Event ${e.id} must carry valid WGS84 coord for close-up focus`);
  assert(e.pauseMs >= 2000, `Event ${e.id} must carry pauseMs >= 2000 for 5-phase fade transition`);
}
for (const e of stationEvents) {
  assert(typeof e.sid === 'string' && e.sid.length > 0, `Station event ${e.id} must carry sid`);
}
for (let i = 1; i < timeline.keyEvents.length; i++) {
  assert(timeline.keyEvents[i].time >= timeline.keyEvents[i - 1].time, 'keyEvents must be sorted chronologically');
}
// Zero non-station-name middle-dot (·) in timeline.json
const rawTl = JSON.stringify(timeline);
const allowedDotNames = ['一大会址·黄陂南路', '一大会址·新天地', '蟠祥路·国家会计学院'];
let cleanedTl = rawTl;
for (const nm of allowedDotNames) cleanedTl = cleanedTl.split(nm).join('');
assert(!cleanedTl.includes('·'), 'timeline.json must not contain any non-station-name middle-dot (·)');

// Basemap menu opacity regression guard (A70) & V1.0b complete real-track / platform / construction alignment contract (A71-A74)
assert(htmlSrc.includes('background: rgba(255, 255, 255, 0.98);'), 'index.html #basemapMenu must use high-opacity background to prevent underlying line list text bleed');
const realLabels = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/net/real_labels.json'), 'utf8'));
assert(realLabels.calibration && realLabels.calibration.medianErrorM < 30, 'V1.0b PDF georeferencing median error must be <30m, got ' + (realLabels.calibration && realLabels.calibration.medianErrorM));
assert(realLabels.counts && realLabels.counts.pdfTracks > 10000 && realLabels.counts.fallbackExistingGapFills === 0, 'V1.0b PDF must provide complete existing tracks with 0 missing existing gap fills');
assert(realLabels.counts.platforms > 1000 && realLabels.counts.clippedDualPlatforms >= 40 && realLabels.counts.discardedStripeArtifacts >= 5000, 'Striped pattern artifacts must be replaced by crisp clipped real-scale platforms');
const realPlats = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/net/real_platforms.geojson'), 'utf8'));
for (const pf of realPlats.features) {
  const ring = pf.geometry.coordinates[0];
  let minLon = Infinity, maxLon = -Infinity, minLat = Infinity, maxLat = -Infinity;
  for (const c of ring) {
    if (c[0] < minLon) minLon = c[0]; if (c[0] > maxLon) maxLon = c[0];
    if (c[1] < minLat) minLat = c[1]; if (c[1] > maxLat) maxLat = c[1];
  }
  const spanM = Math.max((maxLon - minLon) * 95100, (maxLat - minLat) * 111320);
  assert(spanM < 600, `Platform artifact oversized (${spanM.toFixed(1)}m) on ${pf.properties.lid}`);
}
const realConGeom = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/net/real_construction_geom.json'), 'utf8'));
const conData = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/net/construction_progress.json'), 'utf8'));
for (const ln of conData.lines) {
  for (const st of ln.stations) {
    const g = realConGeom.stations[st.id];
    assert(g && Array.isArray(g.polygons) && g.polygons.length >= 1 && g.polygons[0].length >= 4, `Construction station ${st.id} must carry real-scale polygon(s)`);
  }
  for (const iv of ln.intervals) {
    const g = realConGeom.intervals[iv.id];
    assert(g && Array.isArray(g.up) && g.up.length >= 2 && Array.isArray(g.down) && g.down.length >= 2, `Construction interval ${iv.id} must carry aligned separated track geometry`);
  }
}
assert(realLabels.counts.constructionStationsPdf >= 150 && realLabels.counts.constructionIntervalsPdfTwin >= 90, 'Majority of Shanghai construction stations & twin intervals must align directly to V1.0b PDF');
assert(Array.isArray(realLabels.timelineBatches) && realLabels.timelineBatches.length >= 80, 'real_labels.json must include exact index.html timelineBatches opening order');
// Verify exact opening order matches index.html (Line 1 south 1993.41 -> Line 1 north 1995.28 -> Line 2 phase 1 1999.72)
assert(realLabels.timelineBatches[0].lineName === '1号线' && realLabels.timelineBatches[0].openTime < 1994, 'First opening batch must be 1993 Line 1 South matching index.html');
assert(fs.existsSync(path.join(ROOT, 'docs/trackmap.html')) && fs.existsSync(path.join(ROOT, 'docs/src/trackmap.js')), 'Parallel trackmap.html and src/trackmap.js must exist in docs/');

// A86-A106 QA overhaul regression contracts
assert(!htmlSrc.includes('class="cycle-link" href="construction.html"'), 'A86: duplicate 在建进度 button must be removed from #cycleBar');
assert(realLabels.counts.depotSheds >= 70 && realLabels.counts.fallbackPlatforms >= 100, 'A88/A91: depotSheds and fallbackPlatforms must be populated');
assert(realPlats.features.some((f) => f.properties.kind === 'depot_shed'), 'A88: depot_shed polygons must be tagged separately');
assert(realPlats.features.some((f) => f.properties.src === 'fallback' && f.properties.kind === 'platform'), 'A91: planned/fallback stations must have real-scale platforms');
const realTracks = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/net/real_tracks.geojson'), 'utf8'));
const l5PingzhuangTracks = realTracks.features.filter((f) => f.properties.lid === 'l0019' && f.geometry.coordinates[0][1] < 30.914 && f.geometry.coordinates[0][1] >= 30.865);
assert(l5PingzhuangTracks.length >= 20 && l5PingzhuangTracks.every((f) => f.properties.st === 'opened' && f.properties.ot < 2020), 'A91: Line 5 平庄公路 & depot tracks must be opened (<2020)');
const plan2 = timeline.keyEvents.find((e) => e.id === 'plan-2');
assert(plan2 && Array.isArray(plan2.targets) && !plan2.targets.some((t) => t[0] === 'l0009'), 'A98: plan-2 must explicitly exclude 金山线 (l0009)');
const gb2014 = timeline.keyEvents.find((e) => e.id === 'gb-2014-l14l17');
assert(gb2014 && Array.isArray(gb2014.targets) && ['l0032', 'l0019', 'l0030'].every((id) => gb2014.targets.some((t) => t[0] === id)), 'A100: gb-2014-l14l17 must target 17号线, 5南延, and 14号线');
const gbL4 = timeline.keyEvents.find((e) => e.id === 'gb-2000-l4');
const gbL5 = timeline.keyEvents.find((e) => e.id === 'gb-2000-l5');
assert(gbL4 && gbL5 && gbL4.targets.some((t) => t[0] === 'l0018') && gbL5.targets.some((t) => t[0] === 'l0019'), 'A97: Line 4 and Line 5 groundbreaking events must be distinct and targeted');
const plan3Adj2 = timeline.planApprovals.find((p) => p.id === 'plan-3-adj2');
assert(plan3Adj2 && plan3Adj2.time === 2026.78 && plan3Adj2.date === '2026年10月', 'A104: plan-3-adj2 (三调调) must be at 2026.78 (2026年10月)');
const planYrd = timeline.keyEvents.find((e) => e.id === 'plan-yrd');
assert(planYrd && planYrd.targets.some((t) => t[0] === 'l0051'), 'A105: plan-yrd must explicitly target 奉贤线 (l0051)');

// A107-A109: 南枫线金山段 沪府规划〔2026〕165号 选线专项规划局部调整
const stJsb = stopsFC.features.find((f) => f.properties.sid === 'l0062-s10');
const stZjd = stopsFC.features.find((f) => f.properties.sid === 'l0062-s08');
const stZjd57 = stopsFC.features.find((f) => f.properties.sid === 'l0057-s12');
assert(stJsb && stJsb.geometry.coordinates[1] < 30.892 && stJsb.geometry.coordinates[1] > 30.889 && stJsb.geometry.coordinates[0] > 121.086 && stJsb.geometry.coordinates[0] < 121.095,
  `A107: 南枫线金山北站 must be relocated south to 兴豪路以东/乐缤路以北 (Legoland north), got ${JSON.stringify(stJsb && stJsb.geometry.coordinates)}`);
assert(stZjd && stZjd.geometry.coordinates[0] > 121.212 && stZjd.geometry.coordinates[0] < 121.2155,
  `A112: 南枫线朱泾东站 must sit east of G1503 and west of 鸿尊路 per official Sheet 5, got ${JSON.stringify(stZjd && stZjd.geometry.coordinates)}`);
assert(stZjd57 && Math.hypot(stZjd57.geometry.coordinates[0] - stZjd.geometry.coordinates[0], stZjd57.geometry.coordinates[1] - stZjd.geometry.coordinates[1]) < 0.0001,
  'A107: 嘉青松金线朱泾东站 (g0333) must stay co-located with 南枫线朱泾东站');
const nfJsbGeom = realConGeom.stations['nf-st2'];
assert(nfJsbGeom && nfJsbGeom.polygons && nfJsbGeom.polygons[0][0][1] < 30.892,
  'A109: trackmap real_construction_geom nf-st2 (金山北站) must reflect relocated Legoland-north site');
const nfFallbackPlats = realPlats.features.filter((f) => f.properties.lid === 'l0062');
assert(nfFallbackPlats.some((f) => {
  const c = f.geometry.coordinates[0][0];
  return Math.abs(c[0] - stJsb.geometry.coordinates[0]) < 0.003 && Math.abs(c[1] - stJsb.geometry.coordinates[1]) < 0.002;
}), 'A109: real_platforms.geojson must include a real-scale platform at the relocated 金山北站');

// A110, A114, A115: Refined mainline segments must be dense C2-smooth curves (< 6 deg/vertex)
const smoothChecks = [
  ['l0062', 7], ['l0062', 8], ['l0062', 9], ['l0062', 10], ['l0062', 11],
  ['l0033', 28], ['l0013', 32], ['l0056', 21], ['l0057', 13], ['l0065', 4],
];
for (const [lid, si] of smoothChecks) {
  const segF = linesFC.features.find((f) => f.properties.lineId === lid && f.properties.segIndex === si);
  assert(segF, `${lid} seg ${si} must exist`);
  const pts = segF.geometry.coordinates;
  assert(pts.length >= 15, `${lid} seg ${si} must be a refined multi-vertex curve (>=15 pts), got ${pts.length}`);
  for (let i = 1; i < pts.length - 1; i++) {
    const b1 = Math.atan2((pts[i][0] - pts[i - 1][0]) * 95600, (pts[i][1] - pts[i - 1][1]) * 111100) * 180 / Math.PI;
    const b2 = Math.atan2((pts[i + 1][0] - pts[i][0]) * 95600, (pts[i + 1][1] - pts[i][1]) * 111100) * 180 / Math.PI;
    const turn = Math.abs(((b2 - b1 + 540) % 360) - 180);
    assert(turn < 6.0, `Abrupt kink (${turn.toFixed(2)} deg) on ${lid} seg ${si} idx ${i} at ${JSON.stringify(pts[i])}`);
  }
}

console.log('ALL ENHANCEMENT TESTS PASSED!');
console.log(JSON.stringify({
  physicalStations: netAll.total.stations,
  existingStations: netEx.active.stations,
  totalLines: netAll.total.lines,
  existingLines: netEx.active.lines,
}, null, 2));
