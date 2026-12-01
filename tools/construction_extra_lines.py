#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
历史已开通线路（2022–2025在建并已通车）与环沪已开工城际线路
- 嘉枫线 / 西塘线 / 如通苏湖（南浔至长兴段、苏州北至苏州东段） / 水乡旅游线（江苏已开工段）：
  全部严格按用户提供的 4 份真实 KMZ 折线（data/kmz_surrounding_tracks.json，WGS84）投影对齐并裁切曲线区间，零直线拉连；
- 苏锡常城际铁路（太仓先导段）：
  直接沿用上海底图 docs/net/lines.geojson 中 l0056（嘉闵线北延伸）既有精确曲线线型（SEG 01/02/03），与嘉闵线北延无缝衔接。
"""

import json
import math
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
KMZ_TRACKS_PATH = ROOT / "data" / "kmz_surrounding_tracks.json"

SNAP10 = [
    "2022-06", "2022-12", "2023-06", "2023-12",
    "2024-06", "2024-12", "2025-06", "2025-12",
    "2026-06", "2026-11",
]


def _dist(a, b):
    return math.hypot(a[0] - b[0], a[1] - b[1])


def _r5(p):
    return [round(p[0], 5), round(p[1], 5)]


def _cum_lengths(poly):
    out = [0.0]
    for i in range(1, len(poly)):
        out.append(out[-1] + _dist(poly[i - 1], poly[i]))
    return out


def _project_pt(poly, pt):
    """将参考点垂直投影到折线上，返回 (dist, seg_idx, t, proj_pt, cum_len)。"""
    best = (1e9, 0, 0.0, _r5(poly[0]), 0.0)
    cum = 0.0
    for i in range(len(poly) - 1):
        a, b = poly[i], poly[i + 1]
        dx, dy = b[0] - a[0], b[1] - a[1]
        l2 = dx * dx + dy * dy
        seg_l = math.hypot(dx, dy)
        t = 0.0 if l2 == 0 else max(0.0, min(1.0, ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / l2))
        px, py = a[0] + t * dx, a[1] + t * dy
        d = math.hypot(pt[0] - px, pt[1] - py)
        if d < best[0]:
            best = (d, i, t, [round(px, 5), round(py, 5)], cum + t * seg_l)
        cum += seg_l
    return best


def _pt_at_cum(poly, cums, target_d):
    target_d = max(0.0, min(cums[-1], target_d))
    for i in range(1, len(cums)):
        if cums[i] >= target_d:
            seg_l = cums[i] - cums[i - 1]
            t = 0.0 if seg_l == 0 else (target_d - cums[i - 1]) / seg_l
            a, b = poly[i - 1], poly[i]
            return [round(a[0] + t * (b[0] - a[0]), 5), round(a[1] + t * (b[1] - a[1]), 5)]
    return _r5(poly[-1])


def _slice_poly_by_cum(poly, cums, d0, d1):
    """沿折线精确裁切累积长度区间 [d0, d1]，保留全部真实弯曲折点。"""
    reverse = d0 > d1
    lo, hi = (d1, d0) if reverse else (d0, d1)
    p_start = _pt_at_cum(poly, cums, lo)
    p_end = _pt_at_cum(poly, cums, hi)
    pts = [p_start]
    for i in range(len(poly)):
        if lo < cums[i] < hi:
            p = _r5(poly[i])
            if _dist(pts[-1], p) > 1e-5:
                pts.append(p)
    if _dist(pts[-1], p_end) > 1e-5 or len(pts) < 2:
        pts.append(p_end)
    if reverse:
        pts.reverse()
    return pts


def _align_stations_on_kmz(raw_poly, raw_station_specs):
    """
    将站点列表投影吸附到真实 KMZ 折线上，并裁切相邻站之间的精确弯曲区间折线。
    raw_station_specs 各项可为：
      - {"ref": [lon, lat]}：投影吸附到折线最近点
      - {"mid_of": (idx_a, idx_b, frac)}：取两已投影站点之间沿折线里程的 frac 分位点（如漾南、洪桥）
    返回 (snapped_coords, interval_polylines)
    """
    poly = [_r5(p) for p in raw_poly]
    # 判断首尾方向，若首站里程大于尾站则自动翻转折线
    first_ref = next(s["ref"] for s in raw_station_specs if "ref" in s)
    last_ref = next(s["ref"] for s in reversed(raw_station_specs) if "ref" in s)
    if _project_pt(poly, first_ref)[4] > _project_pt(poly, last_ref)[4]:
        poly = list(reversed(poly))
    cums = _cum_lengths(poly)

    proj_cums = [None] * len(raw_station_specs)
    snapped = [None] * len(raw_station_specs)
    for i, sp in enumerate(raw_station_specs):
        if "ref" in sp:
            _, _, _, pr, cl = _project_pt(poly, sp["ref"])
            proj_cums[i] = cl
            snapped[i] = pr
    for i, sp in enumerate(raw_station_specs):
        if "mid_of" in sp:
            ia, ib, frac = sp["mid_of"]
            cl = proj_cums[ia] + (proj_cums[ib] - proj_cums[ia]) * frac
            proj_cums[i] = cl
            snapped[i] = _pt_at_cum(poly, cums, cl)

    iv_tracks = []
    for i in range(len(raw_station_specs) - 1):
        iv_tracks.append(_slice_poly_by_cum(poly, cums, proj_cums[i], proj_cums[i + 1]))
    return snapped, iv_tracks


def _st10(sid_id, name, coord, stype, seq10, bid="", note="", extra=None):
    assert len(seq10) == 10, f"seq10 length mismatch on {sid_id}"
    obj = {
        "id": sid_id,
        "name": name,
        "coord": _r5(coord),
        "stationType": stype,
        "bid": bid,
        "history": {SNAP10[i]: seq10[i] for i in range(10)},
        "note": note,
    }
    if extra:
        obj.update(extra)
    return obj


def _iv10(iid, name, from_name, to_name, coords, bore_type, seq10, bid="", note="", tbm=None):
    assert len(seq10) == 10, f"seq10 length mismatch on {iid}"
    hist = {}
    for i, item in enumerate(seq10):
        if isinstance(item, tuple):
            hist[SNAP10[i]] = {"up": item[0], "down": item[1]}
        else:
            hist[SNAP10[i]] = {"up": item, "down": item}
    obj = {
        "id": iid,
        "name": name,
        "from": from_name,
        "to": to_name,
        "boreType": bore_type,
        "bid": bid,
        "note": note,
        "coords": [_r5(c) for c in coords],
        "history": hist,
    }
    if tbm:
        obj["tbm"] = tbm
    return obj


def build_extra_lines(segs, stops_by_idx, get_seg, slice_polyline, point_on_polyline):
    kmz_tracks = json.loads(KMZ_TRACKS_PATH.read_text(encoding="utf-8"))
    extra_lines = []
    extra_depots = []
    extra_rs = []

    def sc(lid, idx):
        return stops_by_idx[(lid, idx)]["coord"]

    # =========================================================================
    # A. 历史在建并已开通上海线路（4条）—— 使其在2022–2025施工期完整可见
    # =========================================================================

    # 1) 18号线二期 (l0033 s25..s31, 2025.12.27开通, 江杨南路暂缓开通)
    c18 = {i: sc("l0033", i) for i in range(25, 32)}
    extra_lines.append({
        "id": "line18p2",
        "name": "18号线二期（已开通）",
        "shortName": "18号线二期",
        "baseLineId": "l0033",
        "category": "市区地铁",
        "color": "#C4994F",
        "openedDate": "2025.12.27",
        "investment": "约82.7亿元",
        "lengthKm": 8.1,
        "speedKmh": 80,
        "trainSpec": "6A-80 全自动运行（增购6列，中车株机）",
        "expectedOpen": {
            "2022-06": "2026.06", "2022-12": "2025.12", "2023-06": "2025.12",
            "2023-12": "2025.12", "2024-06": "2025.12", "2024-12": "2025.12",
            "2025-06": "2025.12", "2025-12": "2025.12.27 已开通",
            "2026-06": "2025.12.27 已开通", "2026-11": "2025.12.27 已开通",
        },
        "latestMilestone": "2025.12.27开通初期运营（江杨南路站因衔接19号线暂缓开通）；2024.09.21全线6座车站封顶，2025.04.25全线电通",
        "opsPrep": {
            "2025-12": {"结构贯通": "2024.11 全线洞通", "轨道": "2025.01 长轨通", "供电": "2025.04.25 全线电通", "安全评估": "2025.12.11 通过", "初期运营": "2025.12.27 开通"},
            "2026-06": {"初期运营": "2025.12.27 已开通运营（江杨南路暂缓）"},
            "2026-11": {"初期运营": "常态运营（江杨南路随19号线北段投用）"},
        },
        "wikiSummary": "维基百科记录：上海轨道交通18号线二期起自长江南路站至康文路站（原大康路站），全长8.1公里，设6座地下车站，于2025年12月27日开通初期运营（江杨南路站暂缓开通）。",
        "stations": [
            _st10("l18p2-st0", "长江南路（既有接轨）", c18[25], "underground", ["operating"] * 10, "既有18号线一期", "一期终点站接轨"),
            _st10("l18p2-st1", "通南路", c18[26], "underground", ["site_prep", "enclosure", "enclosure", "excavation", "capped", "capped", "fitout", "operating", "operating", "operating"], "1标 中铁一局", "2023.09基坑开挖；2024.01.31主体封顶；2025.12.27开通"),
            _st10("l18p2-st2", "长江西路", c18[27], "underground", ["excavation", "backfill", "capped", "capped", "capped", "fitout", "prep_ops", "operating", "operating", "operating"], "1标 中铁一局", "2022.02.22全线首站开挖；2022.07封底；2025.12.27开通"),
            _st10("l18p2-st3", "江杨南路（暂缓开通）", c18[28], "underground", ["enclosure", "backfill", "capped", "capped", "capped", "fitout", "fitout", "prep_ops", "prep_ops", "prep_ops"], "2标 中铁上海局", "2022.07地墙开工、2022.12封底；因衔接19号线施工暂缓开通"),
            _st10("l18p2-st4", "爱辉路", c18[29], "underground", ["site_prep", "enclosure", "excavation", "backfill", "capped", "fitout", "prep_ops", "operating", "operating", "operating"], "2标 中铁上海局", "2022.12.26首幅地墙开工；2025.12.27开通"),
            _st10("l18p2-st5", "呼兰路", c18[30], "underground", ["site_prep", "enclosure", "excavation", "backfill", "capped", "fitout", "prep_ops", "operating", "operating", "operating"], "3标 上海建工", "换乘1号线；2025.12.27同步启用换乘通道"),
            _st10("l18p2-st6", "康文路（大康路）", c18[31], "underground", ["site_prep", "enclosure", "excavation", "backfill", "backfill", "capped", "prep_ops", "operating", "operating", "operating"], "3标 上海建工", "2024.09.21封顶标志着全线6站全部封顶；2025.12.27开通"),
        ],
        "intervals": [
            _iv10("l18p2-iv1", "长江南路—通南路", "长江南路", "通南路", get_seg(segs, "l0033", 25, c18[25], c18[26]), "twin",
                  ["not_started", "not_started", "not_started", "shaft_ready", ("boring", "boring"), "breakthrough", "energized", "operating", "operating", "operating"],
                  "1标 中铁一局", "2024.05.16下行始发（采用预埋承插式管片），2024.11双线贯通"),
            _iv10("l18p2-iv2", "通南路—长江西路", "通南路", "长江西路", get_seg(segs, "l0033", 26, c18[26], c18[27]), "twin",
                  ["not_started", "not_started", "shaft_ready", "boring", "breakthrough", "breakthrough", "energized", "operating", "operating", "operating"],
                  "1标 中铁一局", "2024双线贯通，2025.04.25电通"),
            _iv10("l18p2-iv3", "长江西路—江杨南路", "长江西路", "江杨南路", get_seg(segs, "l0033", 27, c18[27], c18[28]), "twin",
                  ["not_started", "shaft_ready", ("shaft_ready", "boring"), ("boring", "breakthrough"), "breakthrough", "track_laid", "energized", "operating", "operating", "operating"],
                  "1标 中铁一局", "2023.05.05全线首台盾构中铁203号始发，2023.09首个区间贯通",
                  tbm={"down": {"tbm": "中铁203号", "launch": "2023.05.05", "breakthrough": "2023.09"}, "up": {"launch": "2023.09", "breakthrough": "2024.03"}}),
            _iv10("l18p2-iv4", "江杨南路—爱辉路", "江杨南路", "爱辉路", get_seg(segs, "l0033", 28, c18[28], c18[29]), "twin",
                  ["not_started", "not_started", "shaft_ready", ("boring", "boring"), "breakthrough", "track_laid", "energized", "operating", "operating", "operating"],
                  "2标 中铁上海局", "下行申承一号、上行SMSC58，2023.09下井始发",
                  tbm={"down": {"tbm": "申承一号", "launch": "2023.10"}, "up": {"tbm": "SMSC58", "entry": "2023.09"}}),
            _iv10("l18p2-iv5", "爱辉路—呼兰路", "爱辉路", "呼兰路", get_seg(segs, "l0033", 29, c18[29], c18[30]), "twin",
                  ["not_started", "not_started", "not_started", "shaft_ready", "boring", "breakthrough", "energized", "operating", "operating", "operating"],
                  "2/3标", "2024双线贯通，2025.04.25全线电通"),
            _iv10("l18p2-iv6", "呼兰路—康文路", "呼兰路", "康文路", get_seg(segs, "l0033", 30, c18[30], c18[31]), "twin",
                  ["not_started", "not_started", "not_started", "shaft_ready", "boring", "breakthrough", "energized", "operating", "operating", "operating"],
                  "3标 上海建工", "2024.11全线洞通，2025.12.27开通运营"),
        ],
    })

    # 2) 市域机场联络线（首通段） (l0011 s00..s06, 2024.12.27开通)
    cjcl = {i: sc("l0011", i) for i in range(0, 7)}
    extra_lines.append({
        "id": "jcl_p1",
        "name": "市域机场联络线（首通段 已开通）",
        "shortName": "机场联络线首通段",
        "baseLineId": "l0011",
        "category": "市域铁路",
        "color": "#1F6990",
        "openedDate": "2024.12.27",
        "investment": "439.11亿元（全线）",
        "lengthKm": 58.5,
        "speedKmh": 160,
        "trainSpec": "4C/8C 市域C型车 160km/h（CRH6F改，2025.11起开行4+4重联）",
        "expectedOpen": {
            "2022-06": "2024.12", "2022-12": "2024.12", "2023-06": "2024.12",
            "2023-12": "2024.12", "2024-06": "2024.12", "2024-12": "2024.12.27 已开通",
            "2025-06": "2024.12.27 已开通", "2025-12": "2024.12.27 已开通",
            "2026-06": "2024.12.27 已开通", "2026-11": "2024.12.27 已开通",
        },
        "latestMilestone": "2024.12.27开通初期运营（虹桥T2至浦东T1/T2 40分钟直达）；2025.11.19开行4+4重联增能",
        "opsPrep": {
            "2025-12": {"结构贯通": "2024.01 全线封顶洞通", "安全评估": "2024.12.14 通过", "初期运营": "2024.12.27 开通", "增能": "2025.11.19 4+4重联上线"},
            "2026-06": {"初期运营": "2024.12.27 已开通运营"},
            "2026-11": {"初期运营": "常态运营（待浦东T3/上海东站后通段接入）"},
        },
        "wikiSummary": "维基百科记录：上海市域机场线（机场联络线）首通段西起虹桥2号航站楼站，东至浦东1号2号航站楼站，全长58.5公里，设7座车站，设计时速160公里，于2024年12月27日开通初期运营。",
        "stations": [
            _st10("jcl1-st0", "虹桥2号航站楼", cjcl[0], "ground", ["backfill", "capped", "capped", "fitout", "prep_ops", "operating", "operating", "operating", "operating", "operating"], "1标", "地面既有预留站场改造，2024.12.27开通"),
            _st10("jcl1-st1", "中春路", cjcl[1], "ground", ["backfill", "capped", "capped", "fitout", "prep_ops", "operating", "operating", "operating", "operating", "operating"], "2标", "换乘9号线，2024.12.27开通"),
            _st10("jcl1-st2", "景洪路（华泾）", cjcl[2], "underground", ["excavation", "backfill", "backfill", "capped", "fitout", "operating", "operating", "operating", "operating", "operating"], "4标 上海隧道", "44米超深基坑；2022.08东端头井封顶；2024.01.19主体封顶"),
            _st10("jcl1-st3", "三林南", cjcl[3], "underground", ["excavation", "excavation", "backfill", "capped", "fitout", "operating", "operating", "operating", "operating", "operating"], "5标", "2024.01.19与华泾站同步封顶（首通段全线封顶）"),
            _st10("jcl1-st4", "康桥东（张江）", cjcl[4], "underground", ["backfill", "capped", "capped", "fitout", "prep_ops", "operating", "operating", "operating", "operating", "operating"], "8标", "换乘在建21号线，2024.12.27开通"),
            _st10("jcl1-st5", "上海国际旅游度假区", cjcl[5], "underground", ["backfill", "capped", "capped", "fitout", "prep_ops", "operating", "operating", "operating", "operating", "operating"], "10标", "2024.12.27开通"),
            _st10("jcl1-st6", "浦东1号2号航站楼", cjcl[6], "underground", ["excavation", "backfill", "capped", "fitout", "prep_ops", "operating", "operating", "operating", "operating", "operating"], "13标", "2024.12.27开通，东延衔接T3与上海东站"),
        ],
        "intervals": [
            _iv10("jcl1-iv1", "虹桥2号航站楼—中春路", "虹桥2号航站楼", "中春路", get_seg(segs, "l0011", 0, cjcl[0], cjcl[1]), "elevated",
                  ["boring", "breakthrough", "breakthrough", "track_laid", "energized", "operating", "operating", "operating", "operating", "operating"],
                  "1/2标", "2022.10沪渝高速特大桥结构贯通，首通段高架区间全线贯通"),
            _iv10("jcl1-iv2", "中春路—景洪路（梅富路大盾构）", "中春路", "景洪路", get_seg(segs, "l0011", 1, cjcl[1], cjcl[2]), "single_bore_double",
                  ["breakthrough", "breakthrough", "breakthrough", "track_laid", "energized", "operating", "operating", "operating", "operating", "operating"],
                  "3/4标 上海隧道", "14m级超大盾构「骐跃号」2022.03贯通全线首个盾构区间",
                  tbm={"up": {"tbm": "骐跃号", "breakthrough": "2022.03"}, "down": {"tbm": "骐跃号", "breakthrough": "2022.03"}}),
            _iv10("jcl1-iv3", "景洪路—三林南（黄浦江越江）", "景洪路", "三林南", get_seg(segs, "l0011", 2, cjcl[2], cjcl[3]), "single_bore_double",
                  ["boring", "boring", "breakthrough", "track_laid", "energized", "operating", "operating", "operating", "operating", "operating"],
                  "4/5标", "14m级大盾构穿越黄浦江，2023贯通"),
            _iv10("jcl1-iv4", "三林南—康桥东", "三林南", "康桥东", get_seg(segs, "l0011", 3, cjcl[3], cjcl[4]), "single_bore_double",
                  ["shaft_ready", "boring", "boring", "breakthrough", "energized", "operating", "operating", "operating", "operating", "operating"],
                  "7/8标", "超大直径盾构掘进，2023.12贯通"),
            _iv10("jcl1-iv5", "康桥东—度假区", "康桥东", "上海国际旅游度假区", get_seg(segs, "l0011", 4, cjcl[4], cjcl[5]), "twin",
                  ["shaft_ready", "boring", "boring", "breakthrough", "energized", "operating", "operating", "operating", "operating", "operating"],
                  "9/10标", "双线9m大盾构区间，2023底全线洞通"),
            _iv10("jcl1-iv6", "度假区—浦东1号2号航站楼（智驭号）", "上海国际旅游度假区", "浦东1号2号航站楼", get_seg(segs, "l0011", 5, cjcl[5], cjcl[6]), "twin",
                  ["boring", "boring", ("breakthrough", "boring"), "breakthrough", "energized", "operating", "operating", "operating", "operating", "operating"],
                  "11/12标", "最长盾构区间5695m，「智驭号」2023.06.06右线贯通",
                  tbm={"up": {"tbm": "智驭号", "breakthrough": "2023.06.06"}, "down": {"breakthrough": "2023.11"}}),
        ],
    })

    # 3) 2号线西延伸 (l0016 s00..s01, 2025.11.01开通)
    c2w_px = sc("l0016", 0)
    c2w_gj = sc("l0016", 1)
    extra_lines.append({
        "id": "line2w",
        "name": "2号线西延伸（已开通）",
        "shortName": "2号线西延",
        "baseLineId": "l0016",
        "category": "市区地铁",
        "color": "#8CC220",
        "openedDate": "2025.11.01",
        "investment": "约17.6亿元",
        "lengthKm": 1.7,
        "speedKmh": 80,
        "trainSpec": "8A-80（贯通既有2号线运营）",
        "expectedOpen": {
            "2022-06": "2024.12", "2022-12": "2025.12", "2023-06": "2025.12",
            "2023-12": "2025.12", "2024-06": "2025.11", "2024-12": "2025.11",
            "2025-06": "2025.11", "2025-12": "2025.11.01 已开通",
            "2026-06": "2025.11.01 已开通", "2026-11": "2025.11.01 已开通",
        },
        "latestMilestone": "2025.11.01开通初期运营（蟠祥路站正式投用，接入2号线既有正线）",
        "opsPrep": {
            "2025-12": {"结构贯通": "2024.06 洞通封顶", "初期运营": "2025.11.01 正式开通运营"},
            "2026-06": {"初期运营": "2025.11.01 已开通运营"},
            "2026-11": {"初期运营": "常态运营"},
        },
        "wikiSummary": "维基百科记录：上海轨道交通2号线西延伸自既有国家会展中心站（原徐泾东站）向西延伸1站至蟠祥路（国家会计学院）站，全长约1.7公里，于2025年11月1日开通运营。",
        "stations": [
            _st10("l2w-st1", "蟠祥路（国家会计学院）", c2w_px, "underground", ["site_prep", "excavation", "backfill", "backfill", "capped", "fitout", "prep_ops", "operating", "operating", "operating"], "西延伸总承包", "2022.07地墙开工；2022.12.19 D区封底；2024.03 A区封顶；2025.11.01开通"),
            _st10("l2w-st2", "国家会展中心（既有接轨）", c2w_gj, "underground", ["operating"] * 10, "既有2号线", "原徐泾东站既有接轨"),
        ],
        "intervals": [
            _iv10("l2w-iv1", "蟠祥路—国家会展中心", "蟠祥路（国家会计学院）", "国家会展中心", get_seg(segs, "l0016", 0, c2w_px, c2w_gj), "twin",
                  ["not_started", "shaft_ready", ("shaft_ready", "boring"), "boring", "breakthrough", "energized", "energized", "operating", "operating", "operating"],
                  "西延伸标", "2023.06下行盾构「蟠祥号」始发，2024双线贯通，2025.11.01开通",
                  tbm={"down": {"tbm": "蟠祥号", "launch": "2023.06", "breakthrough": "2024.03"}, "up": {"breakthrough": "2024.06"}}),
        ],
    })

    # 4) 17号线西延伸 (l0032 s12..s13, 2024.11.30开通)
    c17_df = sc("l0032", 12)
    c17_xc = sc("l0032", 13)
    extra_lines.append({
        "id": "line17w",
        "name": "17号线西延伸（已开通）",
        "shortName": "17号线西延",
        "baseLineId": "l0032",
        "category": "市域铁路",
        "color": "#BC796F",
        "openedDate": "2024.11.30",
        "investment": "36.84亿元",
        "lengthKm": 6.6,
        "speedKmh": 100,
        "trainSpec": "6A-100（延伸既有17号线，接驳西岑科创中心）",
        "expectedOpen": {
            "2022-06": "2024.12", "2022-12": "2024.12", "2023-06": "2024.12",
            "2023-12": "2024.12", "2024-06": "2024.11", "2024-12": "2024.11.30 已开通",
            "2025-06": "2024.11.30 已开通", "2025-12": "2024.11.30 已开通",
            "2026-06": "2024.11.30 已开通", "2026-11": "2024.11.30 已开通",
        },
        "latestMilestone": "2024.11.30开通初期运营；2024.01主体结构贯通，2024.06.13受电热滑上线调试",
        "opsPrep": {
            "2025-12": {"结构贯通": "2024.01 主体贯通", "热滑": "2024.06.13 热滑上线调试", "初期运营": "2024.11.30 正式开通运营"},
            "2026-06": {"初期运营": "2024.11.30 已开通运营"},
            "2026-11": {"初期运营": "常态运营（西岑站正与示范区线衔接换乘）"},
        },
        "wikiSummary": "维基百科记录：上海轨道交通17号线西延伸全长6.6公里，全高架敷设，自既有东方绿舟站延伸至西岑站（服务华为练秋湖研发中心），于2024年11月30日开通运营。",
        "stations": [
            _st10("l17w-st1", "东方绿舟（既有接轨）", c17_df, "elevated", ["operating"] * 10, "既有17号线", "既有高架终点接轨"),
            _st10("l17w-st2", "西岑", c17_xc, "elevated", ["enclosure", "excavation", "backfill", "capped", "prep_ops", "operating", "operating", "operating", "operating", "operating"], "西延伸标", "2022.03桩基施工；2024.01主体贯通；2024.11.30开通"),
        ],
        "intervals": [
            _iv10("l17w-iv1", "东方绿舟—西岑（跨拦路港大桥）", "东方绿舟", "西岑", get_seg(segs, "l0032", 12, c17_df, c17_xc), "elevated",
                  ["shaft_ready", "boring", "boring", "breakthrough", "energized", "operating", "operating", "operating", "operating", "operating"],
                  "西延伸标", "全高架6.6km含跨拦路港大桥连续梁，2024.01贯通、2024.06.13受电热滑"),
        ],
    })

    # =========================================================================
    # B. 环沪已开工城际线路（6条，全部严格匹配真实 KMZ / 上海底图 l0056 弯曲折线，零直线！）
    # =========================================================================

    # 5) 嘉枫线（嘉兴至枫南市域铁路）—— 严格匹配《嘉兴-枫南线.kmz》(103 pts)
    jf_coords, jf_ivs = _align_stations_on_kmz(kmz_tracks["jiafeng"], [
        {"ref": [120.79403, 30.69586]},  # 嘉兴南
        {"ref": [120.81817, 30.70474]},  # 曹庄
        {"ref": [120.82289, 30.73895]},  # 嘉兴科技城
        {"ref": [120.82074, 30.77554]},  # 湘家荡南
        {"ref": [120.83296, 30.80538]},  # 七星
        {"ref": [120.86850, 30.82731]},  # 归谷
        {"ref": [120.90756, 30.85115]},  # 嘉善
        {"ref": [120.97706, 30.87305]},  # 枫南
    ])
    jf_meta = [
        ("jf-st1", "嘉兴南", "underground", ["site_prep", "enclosure", "excavation", "backfill", "backfill", "capped", "capped", "capped", "fitout", "fitout"], "先开段", "2022.05率先开工，2024.09地下主体封顶，2026.11全线装饰安装招标"),
        ("jf-st2", "曹庄", "underground", ["unstarted", "unstarted", "site_prep", "enclosure", "excavation", "excavation", "backfill", "backfill", "capped", "capped"], "SG1标", "全国首座连续沉井地下站（7节沉井），2024.06始沉、2025.06完成6座终沉、2026封顶"),
        ("jf-st3", "嘉兴科技城", "underground", ["unstarted", "unstarted", "unstarted", "site_prep", "site_prep", "enclosure", "excavation", "backfill", "capped", "capped"], "SG2标", "2024.11.15首幅地墙开工；2026.05.08一期封顶；2026.10.19二期地墙完工"),
        ("jf-st4", "湘家荡南", "elevated", ["unstarted", "unstarted", "unstarted", "site_prep", "enclosure", "excavation", "backfill", "capped", "capped", "fitout"], "SG3标", "高架站主体成型，2026.11.09湘家荡特大桥跨七大公路连续梁合龙"),
        ("jf-st5", "七星", "elevated", ["unstarted", "unstarted", "unstarted", "site_prep", "enclosure", "excavation", "backfill", "backfill", "capped", "capped"], "SG3标", "高架站结构推进，七星—归谷涉铁段2025.06开工"),
        ("jf-st6", "归谷", "elevated", ["unstarted", "unstarted", "unstarted", "unstarted", "site_prep", "enclosure", "excavation", "backfill", "capped", "capped"], "SG4标", "高架段推进中"),
        ("jf-st7", "嘉善", "elevated", ["unstarted", "unstarted", "unstarted", "unstarted", "site_prep", "site_prep", "site_prep", "site_prep", "enclosure", "excavation"], "沪昆改造共建段", "2026.08.26沪昆铁路嘉善段高架新线拨接完成，老线拆除移交市域施工；西塘线换乘站"),
        ("jf-st8", "枫南", "elevated", ["unstarted", "unstarted", "unstarted", "unstarted", "site_prep", "enclosure", "excavation", "backfill", "capped", "capped"], "SG5标", "浙沪省界衔接上海南枫线（枫泾站）"),
    ]
    extra_lines.append({
        "id": "jiafeng",
        "name": "嘉枫线（嘉兴至枫南市域铁路）",
        "shortName": "嘉枫线",
        "baseLineId": "kmz-jiafeng",
        "category": "环沪城际",
        "color": "#D96B27",
        "investment": "约206亿元",
        "lengthKm": 35.1,
        "speedKmh": 160,
        "trainSpec": "市域C型车 160km/h（与西塘线/南枫线互联互通）",
        "expectedOpen": {
            "2022-06": "2027年", "2022-12": "2027年", "2023-06": "2028年",
            "2023-12": "2028年", "2024-06": "2028年", "2024-12": "2028年",
            "2025-06": "2028年", "2025-12": "2028年", "2026-06": "2028年", "2026-11": "2028年",
        },
        "latestMilestone": "2026.11.23车站装饰安装施工1标招标；11.09湘家荡特大桥连续梁合龙；10.19嘉兴科技城站二期地墙完工",
        "opsPrep": {
            "2026-11": {"装饰安装": "2026.11.23 施工1标招标", "涉铁工程": "2026.08.26 沪昆嘉善段拨接完成", "初期运营": "预计2028年"},
        },
        "wikiSummary": "线路起自高铁嘉兴南站，经曹庄、嘉兴科技城、湘家荡南、七星、归谷、嘉善至枫南，全长35.136公里，向东衔接上海南枫线、在嘉善站分叉衔接西塘线（线型源自嘉兴-枫南线.kmz）。",
        "stations": [_st10(m[0], m[1], jf_coords[i], m[2], m[3], m[4], m[5]) for i, m in enumerate(jf_meta)],
        "intervals": [
            _iv10("jf-iv1", "嘉兴南—曹庄", "嘉兴南", "曹庄", jf_ivs[0], "twin",
                  ["not_started", "not_started", "not_started", "not_started", "shaft_ready", "shaft_ready", "boring", "boring", "breakthrough", "breakthrough"],
                  "SG1标", "2025.03.16左线盾构始发，1标四台盾构推进贯通"),
            _iv10("jf-iv2", "曹庄—嘉兴科技城", "曹庄", "嘉兴科技城", jf_ivs[1], "twin",
                  ["not_started", "not_started", "not_started", "not_started", "not_started", "shaft_ready", "boring", "boring", "boring", "breakthrough"],
                  "SG1/SG2标", "1标双盾构推进，2026.10嘉善塘特大桥连续梁0号块浇筑"),
            _iv10("jf-iv3", "嘉兴科技城—湘家荡南", "嘉兴科技城", "湘家荡南", jf_ivs[2], "open_cut",
                  ["not_started", "not_started", "not_started", "not_started", "not_started", "shaft_ready", "boring", "breakthrough", "breakthrough", "breakthrough"],
                  "SG2标", "2025.11.12明挖段主体结构封顶"),
            _iv10("jf-iv4", "湘家荡南—七星", "湘家荡南", "七星", jf_ivs[3], "elevated",
                  ["not_started", "not_started", "not_started", "not_started", "shaft_ready", "boring", "boring", "boring", "boring", "breakthrough"],
                  "SG3标", "2026.11.09湘家荡左右线特大桥跨七大公路连续梁合龙"),
            _iv10("jf-iv5", "七星—归谷", "七星", "归谷", jf_ivs[4], "elevated",
                  ["not_started", "not_started", "not_started", "not_started", "not_started", "shaft_ready", "boring", "boring", "boring", "boring"],
                  "SG3/SG4标", "2025.06七星—归谷涉铁段开工"),
            _iv10("jf-iv6", "归谷—嘉善", "归谷", "嘉善", jf_ivs[5], "elevated",
                  ["not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "shaft_ready", "shaft_ready", "boring", "boring"],
                  "涉铁改造段", "2026.08.26沪昆嘉善段拨接完成，老线腾地移交施工"),
            _iv10("jf-iv7", "嘉善—枫南", "嘉善", "枫南", jf_ivs[6], "elevated",
                  ["not_started", "not_started", "not_started", "not_started", "not_started", "shaft_ready", "boring", "boring", "boring", "boring"],
                  "SG5标", "高架桥墩与箱梁架设推进，省界预留接南枫线"),
        ],
    })

    # 6) 西塘线（嘉善至西塘市域铁路）—— 严格匹配《西塘-嘉善.kmz》(52 pts)
    xt_coords, xt_ivs = _align_stations_on_kmz(kmz_tracks["xitang"], [
        {"ref": [120.90783, 30.85123]},  # 嘉善
        {"ref": [120.93211, 30.89401]},  # 中新产业园
        {"ref": [120.93477, 30.91680]},  # 姚庄
        {"ref": [120.91086, 30.95048]},  # 西塘
        {"ref": [120.90487, 30.98086]},  # 祥符荡
        {"ref": [120.90850, 31.02945]},  # 水乡客厅（KMZ北端省界接示范区线）
    ])
    xt_meta = [
        ("xt-st1", "嘉善（共站）", "elevated", ["unstarted", "site_prep", "site_prep", "site_prep", "site_prep", "site_prep", "site_prep", "site_prep", "enclosure", "excavation"], "与嘉枫线共站", "2026.08.26沪昆嘉善段拨接完成，移交市域站房施工"),
        ("xt-st2", "中新产业园", "elevated", ["unstarted", "unstarted", "site_prep", "enclosure", "excavation", "backfill", "backfill", "capped", "capped", "fitout"], "SG2/SG3标", "2025.03.31全线征拆清零，高架车站主体结构封顶"),
        ("xt-st3", "姚庄", "elevated", ["unstarted", "unstarted", "site_prep", "enclosure", "excavation", "backfill", "backfill", "backfill", "capped", "fitout"], "SG3标", "2026.02.03姚庄站主体结构封顶（浙段第3座封顶近零碳车站）"),
        ("xt-st4", "西塘", "elevated", ["unstarted", "unstarted", "site_prep", "enclosure", "excavation", "backfill", "capped", "capped", "fitout", "fitout"], "SG4标", "沪苏嘉浙段率先封顶高架车站之一，2026.09.30装饰安装招标"),
        ("xt-st5", "祥符荡（北祥符荡）", "elevated", ["unstarted", "unstarted", "unstarted", "site_prep", "enclosure", "excavation", "backfill", "backfill", "capped", "capped"], "SG5标", "2024.09祥符荡特大桥桩基开工；北侧接省界盾构井"),
        ("xt-st6", "水乡客厅（衔接示范区线）", "underground", ["unstarted", "unstarted", "unstarted", "site_prep", "enclosure", "enclosure", "excavation", "backfill", "backfill", "capped"], "省界联通段", "沪苏嘉城际三线交汇核心枢纽，对接示范区线与水乡旅游线"),
    ]
    extra_lines.append({
        "id": "xitang",
        "name": "西塘线（嘉善至西塘市域铁路）",
        "shortName": "西塘线",
        "baseLineId": "kmz-xitang",
        "category": "环沪城际",
        "color": "#008B8B",
        "investment": "约132亿元",
        "lengthKm": 20.4,
        "speedKmh": 160,
        "trainSpec": "市域C型车 160km/h（贯通示范区线与嘉枫线）",
        "expectedOpen": {
            "2022-06": "2028年", "2022-12": "2028年", "2023-06": "2028年",
            "2023-12": "2028年", "2024-06": "2028年", "2024-12": "2028年",
            "2025-06": "2028年", "2025-12": "2028年", "2026-06": "2028.12", "2026-11": "2028.12",
        },
        "latestMilestone": "2026.11.03干窑特大桥合龙（SG4标线下完工）；09.30装饰安装招标；05.21祥符荡—水乡客厅双线盾构始发",
        "opsPrep": {
            "2026-11": {"装饰安装": "2026.09.30 施工1标/监理招标", "强电": "2025.09.17 强电施工招标", "初期运营": "预计2028年底"},
        },
        "wikiSummary": "嘉善至西塘市域铁路全长20.4公里，南起嘉枫线嘉善站，经中新产业园、姚庄、西塘、祥符荡跨越浙沪省界接入水乡客厅站（线型源自西塘-嘉善.kmz）。",
        "stations": [_st10(m[0], m[1], xt_coords[i], m[2], m[3], m[4], m[5]) for i, m in enumerate(xt_meta)],
        "intervals": [
            _iv10("xt-iv1", "嘉善—中新产业园", "嘉善（共站）", "中新产业园", xt_ivs[0], "open_cut",
                  ["not_started", "not_started", "shaft_ready", "boring", "boring", "boring", "breakthrough", "breakthrough", "breakthrough", "breakthrough"],
                  "SG2标", "2023.06.25地墙开工；2025.04 SG2标明挖过渡段主体结构封顶"),
            _iv10("xt-iv2", "中新产业园—姚庄", "中新产业园", "姚庄", xt_ivs[1], "elevated",
                  ["not_started", "not_started", "not_started", "shaft_ready", "boring", "boring", "boring", "boring", "breakthrough", "breakthrough"],
                  "SG3标", "高架桥梁上部结构贯通"),
            _iv10("xt-iv3", "姚庄—西塘", "姚庄", "西塘", xt_ivs[2], "elevated",
                  ["not_started", "not_started", "not_started", "shaft_ready", "boring", "boring", "boring", "boring", "boring", "breakthrough"],
                  "SG4标", "2026.11.03干窑特大桥跨幸福河连续梁合龙，SG4标线下结构全部完工"),
            _iv10("xt-iv4", "西塘—祥符荡", "西塘", "祥符荡（北祥符荡）", xt_ivs[3], "elevated",
                  ["not_started", "not_started", "not_started", "not_started", "shaft_ready", "boring", "boring", "boring", "boring", "boring"],
                  "SG5标", "2024.09承台与祥符荡特大桥桩基开工，架梁推进"),
            _iv10("xt-iv5", "祥符荡—水乡客厅（浙沪省界盾构）", "祥符荡（北祥符荡）", "水乡客厅（衔接示范区线）", xt_ivs[4], "twin",
                  ["not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "shaft_ready", "shaft_ready", "boring", "boring"],
                  "省界联通段", "2026.05.21浙沪省界段双线盾构顺利始发掘进"),
        ],
    })

    # 7) 苏锡常城际铁路（太仓先导段）—— 直接匹配上海地图 l0056（嘉闵线北延伸）精确曲线 SEG 01/02/03！
    c_tc = sc("l0056", 1)     # 太仓 [121.19295, 31.51237]
    c_byd = sc("l0056", 2)    # 白云渡路 [121.16794, 31.48374]
    c_sbg = sc("l0056", 3)    # 十八港路 [121.15697, 31.45850]
    c_bh = sc("l0056", 4)     # 北和公路 [121.18142, 31.43738]
    seg_tc_byd = get_seg(segs, "l0056", 1, c_tc, c_byd)       # 39 pts
    seg_byd_sbg = get_seg(segs, "l0056", 2, c_byd, c_sbg)     # 52 pts
    seg_sbg_bh = get_seg(segs, "l0056", 3, c_sbg, c_bh)       # 36 pts
    c_shjs = point_on_polyline(seg_sbg_bh, 0.56)              # 沪苏省界（沿 l0056 SEG 03 精确截取）
    seg_sbg_border = slice_polyline(seg_sbg_bh, 0.0, 0.56)

    extra_lines.append({
        "id": "sxc_tc",
        "name": "苏锡常城际（太仓先导段）",
        "shortName": "苏锡常太仓段",
        "baseLineId": "l0056",
        "category": "环沪城际",
        "color": "#2E7D32",
        "investment": "约94亿元",
        "lengthKm": 10.3,
        "speedKmh": 160,
        "trainSpec": "8C-160 市域C型车（3列已由中车浦镇中标，与嘉闵线北延伸同线贯通）",
        "expectedOpen": {
            "2022-06": "2026年", "2022-12": "2027年", "2023-06": "2027年",
            "2023-12": "2028年", "2024-06": "2028年", "2024-12": "2028年",
            "2025-06": "2028年", "2025-12": "2028年", "2026-06": "2028年", "2026-11": "2028~2030年（待嘉闵北延同步）",
        },
        "latestMilestone": "2026.11.02白十区间跨十八港河连续梁0号块浇筑；10.16超大盾构「苏铁鸿途号」下线；10.14太仓站2标基坑封底",
        "opsPrep": {
            "2026-11": {"车辆": "3列8C 中车浦镇中标", "车辆段": "太仓车辆段2026.03开工、08.30出入线首块顶板封顶", "省界衔接": "嘉闵线北延伸上海段2026.11.19土建1标中标"},
        },
        "wikiSummary": "沪苏锡常城际铁路太仓先导段全长10.3公里，设太仓、白云渡路、十八港路3座车站及太仓车辆段，沿嘉闵线北延伸线型南至沪苏省界与上海嘉闵线北延伸贯通运营。",
        "stations": [
            _st10("sxc-st1", "太仓", c_tc, "underground",
                  ["enclosure", "excavation", "excavation", "excavation", "excavation", "excavation", "excavation", "excavation", "excavation", "backfill"],
                  "SG2标", "1标(半站)2021年底开工已竣工；2标2025.04.26地墙开工，2026.10.14基坑封底"),
            _st10("sxc-st2", "白云渡路", c_byd, "underground",
                  ["unstarted", "unstarted", "unstarted", "unstarted", "unstarted", "unstarted", "site_prep", "site_prep", "enclosure", "excavation"],
                  "SG2标", "2025年底实质进场围护，2026基坑开挖推进"),
            _st10("sxc-st3", "十八港路", c_sbg, "elevated",
                  ["unstarted", "unstarted", "unstarted", "unstarted", "unstarted", "site_prep", "enclosure", "excavation", "backfill", "backfill"],
                  "SG1标", "2026.05.29十八港路站桩基完工，墩身及主体推进"),
            _st10("sxc-st4", "沪苏省界（接嘉闵线北延）", c_shjs, "reserved",
                  ["unstarted", "unstarted", "unstarted", "unstarted", "unstarted", "unstarted", "site_prep", "site_prep", "site_prep", "site_prep"],
                  "省界接口", "2026.11.19上海嘉闵线北延伸1标中标，同线贯通"),
        ],
        "intervals": [
            _iv10("sxc-iv1", "太仓—白云渡路（苏铁先锋号/启航号）", "太仓", "白云渡路", seg_tc_byd, "twin",
                  ["not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "shaft_ready", "shaft_ready", "boring", "boring"],
                  "SG2标", "2025.09首台盾构下井，「苏铁先锋号」「启航号」双机始发掘进",
                  tbm={"up": {"tbm": "苏铁先锋号", "entry": "2025.09", "launch": "2026.01"}, "down": {"tbm": "启航号", "launch": "2026.04"}}),
            _iv10("sxc-iv2", "白云渡路—十八港路（苏铁鸿途号/特大桥）", "白云渡路", "十八港路", seg_byd_sbg, "single_bore_double",
                  ["not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "shaft_ready", "shaft_ready", "boring", "boring"],
                  "SG1标", "2026.10.16超大直径盾构「苏铁鸿途号」下线；11.02跨十八港河连续梁0号块浇筑",
                  tbm={"up": {"tbm": "苏铁鸿途号", "entry": "2026.10.16"}, "down": {"tbm": "苏铁鸿途号", "entry": "2026.10.16"}}),
            _iv10("sxc-iv3", "十八港路—沪苏省界", "十八港路", "沪苏省界（接嘉闵线北延）", seg_sbg_border, "elevated",
                  ["not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "shaft_ready", "boring", "boring"],
                  "SG1标", "高架桥梁区段桩基及墩身施工，沿嘉闵线北延伸线型直抵省界"),
        ],
    })
    def _smooth_lead(ctrl_pts, n_per_seg=4):
        if len(ctrl_pts) < 3:
            return [[round(p[0], 5), round(p[1], 5)] for p in ctrl_pts]
        out = []
        ext = [ctrl_pts[0]] + list(ctrl_pts) + [ctrl_pts[-1]]
        for i in range(len(ctrl_pts) - 1):
            p0, p1, p2, p3 = ext[i], ext[i + 1], ext[i + 2], ext[i + 3]
            for k in range(n_per_seg):
                t = k / n_per_seg
                t2 = t * t
                t3 = t2 * t
                x = 0.5 * ((2 * p1[0]) + (-p0[0] + p2[0]) * t + (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 + (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3)
                y = 0.5 * ((2 * p1[1]) + (-p0[1] + p2[1]) * t + (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 + (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3)
                out.append([round(x, 5), round(y, 5)])
        out.append([round(ctrl_pts[-1][0], 5), round(ctrl_pts[-1][1], 5)])
        return out

    extra_depots.append({
        "id": "dp-taicang",
        "name": "太仓车辆段（苏锡常先导段）",
        "lineIds": ["sxc_tc"],
        "lineLabel": "苏锡常太仓先导段",
        "type": "市域城际车辆段",
        "coord": [121.18320, 31.52220],
        "connectStation": "太仓",
        "leadTrack": _smooth_lead([
            _r5(c_tc), [121.19050, 31.51520], [121.18720, 31.51860], [121.18320, 31.52220],
        ]),
        "area": "太仓市铁路太仓站西北侧、沪苏通铁路西侧（站前大道北端出入线接入，含太仓牵引变电所）",
        "bid": "SG2标(出入线) / SG6-1标(房建及主变)",
        "history": {
            "2022-06": "unstarted", "2022-12": "unstarted", "2023-06": "unstarted", "2023-12": "unstarted",
            "2024-06": "unstarted", "2024-12": "unstarted", "2025-06": "site_prep", "2025-12": "enclosure",
            "2026-06": "excavation", "2026-11": "backfill",
        },
        "note": "2021.10太仓站初设批复北端站后双折返线兼出入段线接轨；2025.09.01明挖段开工，2026.03.10房建及主变开工，2026.08.30首块顶板封顶。",
    })
    extra_rs.append({
        "id": "rs-sxc-tc", "lineId": "sxc_tc", "lineName": "苏锡常太仓先导段", "category": "环沪城际",
        "qty": 3, "spec": "8C-160（市域C型，与嘉闵线同型）", "unitPriceWan": None, "manufacturer": "中车浦镇",
        "note": "JCY 2026披露中车浦镇中标苏锡常太仓先导段3列8C型市域动车组。",
        "history": {
            "2022-06": {"stage": "planned", "delivered": 0, "total": 3, "label": "尚未招标"},
            "2022-12": {"stage": "planned", "delivered": 0, "total": 3, "label": "尚未招标"},
            "2023-06": {"stage": "planned", "delivered": 0, "total": 3, "label": "尚未招标"},
            "2023-12": {"stage": "planned", "delivered": 0, "total": 3, "label": "尚未招标"},
            "2024-06": {"stage": "planned", "delivered": 0, "total": 3, "label": "尚未招标"},
            "2024-12": {"stage": "planned", "delivered": 0, "total": 3, "label": "先导段全线开工"},
            "2025-06": {"stage": "planned", "delivered": 0, "total": 3, "label": "招标准备"},
            "2025-12": {"stage": "bidding", "delivered": 0, "total": 3, "label": "车辆招标推进"},
            "2026-06": {"stage": "awarded", "delivered": 0, "total": 3, "label": "中车浦镇中标（3列8C）"},
            "2026-11": {"stage": "manufacturing", "delivered": 0, "total": 3, "label": "设计制造推进中"},
        },
    })

    # 8) 如通苏湖城际铁路（南浔至长兴段，已开工段）—— 严格截取《如苏通湖城际.kmz》湖州弯曲段
    rt_hz_coords, rt_hz_ivs = _align_stations_on_kmz(kmz_tracks["rtsh"], [
        {"ref": [120.40619, 30.83389]},        # 0 南浔
        {"mid_of": (0, 2, 0.45)},              # 1 漾南（沿KMZ折线内插）
        {"ref": [120.24880, 30.85106]},        # 2 织里
        {"ref": [120.20809, 30.85832]},        # 3 八里店
        {"ref": [120.20476, 30.88010]},        # 4 桥南村
        {"ref": [120.14690, 30.93129]},        # 5 银山二路
        {"ref": [120.13496, 30.93989]},        # 6 银山一路
        {"ref": [120.10767, 30.94121]},        # 7 太湖路
        {"ref": [120.04570, 30.94584]},        # 8 图影
        {"mid_of": (8, 10, 0.52)},             # 9 洪桥（沿KMZ折线内插）
        {"ref": [119.97073, 31.04408]},        # 10 长兴
    ])
    rt_hz_meta = [
        ("rtsh-st1", "南浔", "elevated", ["unstarted", "unstarted", "site_prep", "enclosure", "excavation", "backfill", "backfill", "capped", "capped", "capped"], "1标", "如通苏湖湖州已开工段起点"),
        ("rtsh-st2", "漾南", "elevated", ["unstarted", "unstarted", "site_prep", "enclosure", "excavation", "backfill", "backfill", "capped", "capped", "capped"], "2标", "漾南—织里跨长湖申运河节点2023.09进场"),
        ("rtsh-st3", "织里", "elevated", ["unstarted", "unstarted", "site_prep", "enclosure", "excavation", "backfill", "capped", "capped", "capped", "fitout"], "3标", "2025.03.06织里—八里店明挖段封顶；2025.12.27跨湖织大道连续梁合龙"),
        ("rtsh-st4", "八里店", "underground", ["unstarted", "unstarted", "site_prep", "enclosure", "excavation", "backfill", "capped", "capped", "capped", "fitout"], "3标", "全线4座地下站之一，2025.07.28主体结构封顶"),
        ("rtsh-st5", "桥南村", "underground", ["unstarted", "unstarted", "site_prep", "enclosure", "excavation", "backfill", "backfill", "capped", "capped", "fitout"], "3/4标", "2026.11.26桥南村→八里店盾构区间右线贯通"),
        ("rtsh-st6", "银山二路", "underground", ["unstarted", "unstarted", "unstarted", "enclosure", "excavation", "backfill", "capped", "capped", "capped", "fitout"], "4标", "2023.08.01 4标开工；2024.12.09全线首台盾构「天空壹号跃」由此始发"),
        ("rtsh-st7", "银山一路", "underground", ["unstarted", "unstarted", "unstarted", "site_prep", "enclosure", "excavation", "backfill", "capped", "capped", "capped"], "4/5标", "地下车站主体封顶"),
        ("rtsh-st8", "太湖路", "elevated", ["unstarted", "unstarted", "unstarted", "unstarted", "site_prep", "enclosure", "excavation", "backfill", "backfill", "capped"], "5标", "因生态用地前期较晚进场，2024起全面施工"),
        ("rtsh-st9", "图影", "elevated", ["unstarted", "unstarted", "site_prep", "enclosure", "excavation", "backfill", "backfill", "capped", "capped", "capped"], "6标", "图影隧道2025.11阶段贯通"),
        ("rtsh-st10", "洪桥", "elevated", ["unstarted", "unstarted", "site_prep", "enclosure", "excavation", "backfill", "backfill", "capped", "capped", "capped"], "7标", "2024.09.05 7标首榀箱梁浇筑，旁设洪桥镇车辆段"),
        ("rtsh-st11", "长兴", "elevated", ["unstarted", "unstarted", "site_prep", "enclosure", "excavation", "backfill", "backfill", "capped", "capped", "capped"], "8标", "南浔至长兴段终点站"),
    ]
    extra_lines.append({
        "id": "rtsh_hz",
        "name": "如通苏湖城际（南浔至长兴段）",
        "shortName": "如通苏湖湖州段",
        "baseLineId": "kmz-rtsh-hz",
        "category": "环沪城际",
        "color": "#6A5ACD",
        "investment": "275亿元",
        "lengthKm": 64.8,
        "speedKmh": 160,
        "trainSpec": "市域城际动车组 160km/h（设洪桥镇车辆段）",
        "expectedOpen": {
            "2022-06": "2027年", "2022-12": "2027年", "2023-06": "2027年",
            "2023-12": "2027年", "2024-06": "2027年", "2024-12": "2027年",
            "2025-06": "2027年", "2025-12": "2027年", "2026-06": "2027~2028年", "2026-11": "2027~2028年",
        },
        "latestMilestone": "2026.11.26桥南村→八里店盾构右线贯通；全线多座地下/高架站封顶，洪桥镇车辆段房建推进",
        "opsPrep": {
            "2026-11": {"盾构": "2026.11.26 桥南村→八里店右线贯通", "车辆段": "洪桥镇车辆段2025.05.29首栋封顶", "初期运营": "预计2027~2028年"},
        },
        "wikiSummary": "如通苏湖城际铁路已开工湖州段（南浔至长兴段）全长64.8公里，设11座车站（含4座地下站）及洪桥镇车辆段（线型严格截取自如苏通湖城际.kmz）。",
        "stations": [_st10(m[0], m[1], rt_hz_coords[i], m[2], m[3], m[4], m[5]) for i, m in enumerate(rt_hz_meta)],
        "intervals": [
            _iv10("rtsh-iv1", "南浔—漾南", "南浔", "漾南", rt_hz_ivs[0], "elevated",
                  ["not_started", "not_started", "not_started", "shaft_ready", "boring", "boring", "boring", "boring", "breakthrough", "breakthrough"], "1/2标", "高架桥梁架设推进"),
            _iv10("rtsh-iv2", "漾南—织里", "漾南", "织里", rt_hz_ivs[1], "elevated",
                  ["not_started", "not_started", "not_started", "shaft_ready", "boring", "boring", "boring", "breakthrough", "breakthrough", "breakthrough"], "2/3标", "跨长湖申运河节点及2025.12.27跨湖织大道连续梁合龙"),
            _iv10("rtsh-iv3", "织里—八里店", "织里", "八里店", rt_hz_ivs[2], "open_cut",
                  ["not_started", "not_started", "not_started", "shaft_ready", "boring", "boring", "breakthrough", "breakthrough", "breakthrough", "breakthrough"], "3标", "2025.03.06织里—八里店明挖区间主体结构封顶"),
            _iv10("rtsh-iv4", "八里店—桥南村", "八里店", "桥南村", rt_hz_ivs[3], "twin",
                  ["not_started", "not_started", "not_started", "not_started", "shaft_ready", "shaft_ready", "boring", "boring", "boring", ("breakthrough", "boring")], "3/4标",
                  "2025.04.10明挖段封顶；2026.11.26桥南村→八里店盾构右线贯通",
                  tbm={"up": {"breakthrough": "2026.11.26"}, "down": {}}),
            _iv10("rtsh-iv5", "桥南村—银山二路（天空壹号跃）", "桥南村", "银山二路", rt_hz_ivs[4], "twin",
                  ["not_started", "not_started", "not_started", "not_started", "shaft_ready", ("boring", "shaft_ready"), "boring", "boring", "breakthrough", "breakthrough"], "4标",
                  "2024.12.09湖州首台城际盾构「天空壹号跃」始发",
                  tbm={"up": {"tbm": "天空壹号跃", "launch": "2024.12.09"}, "down": {}}),
            _iv10("rtsh-iv6", "银山二路—银山一路", "银山二路", "银山一路", rt_hz_ivs[5], "twin",
                  ["not_started", "not_started", "not_started", "not_started", "not_started", "shaft_ready", "boring", "boring", "boring", "breakthrough"], "4/5标", "地下盾构区间掘进"),
            _iv10("rtsh-iv7", "银山一路—太湖路", "银山一路", "太湖路", rt_hz_ivs[6], "open_cut",
                  ["not_started", "not_started", "not_started", "not_started", "not_started", "shaft_ready", "boring", "boring", "boring", "boring"], "5标", "地下转高架过渡段"),
            _iv10("rtsh-iv8", "太湖路—图影（图影隧道）", "太湖路", "图影", rt_hz_ivs[7], "single_bore_double",
                  ["not_started", "not_started", "not_started", "shaft_ready", "boring", "boring", "boring", "breakthrough", "breakthrough", "breakthrough"], "6标", "图影山岭隧道掘进贯通"),
            _iv10("rtsh-iv9", "图影—洪桥", "图影", "洪桥", rt_hz_ivs[8], "elevated",
                  ["not_started", "not_started", "not_started", "shaft_ready", "boring", "boring", "boring", "boring", "breakthrough", "breakthrough"], "7标", "2024.09.05首榀34.9m箱梁浇筑"),
            _iv10("rtsh-iv10", "洪桥—长兴", "洪桥", "长兴", rt_hz_ivs[9], "elevated",
                  ["not_started", "not_started", "not_started", "shaft_ready", "boring", "boring", "boring", "boring", "boring", "breakthrough"], "7/8标", "高架桥梁上部结构推进"),
        ],
    })
    c_hq_snap = rt_hz_coords[9]
    extra_depots.append({
        "id": "dp-hongqiao",
        "name": "洪桥镇车辆段（如通苏湖湖州段）",
        "lineIds": ["rtsh_hz"],
        "lineLabel": "如通苏湖（南浔至长兴段）",
        "type": "城际铁路车辆段（4.04万㎡）",
        "coord": [120.0220, 31.0065],
        "connectStation": "洪桥",
        "leadTrack": _smooth_lead([
            _r5(c_hq_snap),
            [round(c_hq_snap[0] + 0.0020, 5), round(c_hq_snap[1] + 0.0070, 5)],
            [round(c_hq_snap[0] + 0.0090, 5), round(c_hq_snap[1] + 0.0155, 5)],
            [120.0220, 31.0065],
        ]),
        "area": "长兴县洪桥镇东侧（设轨道车库等17个单体建筑）",
        "bid": "湖州段7标",
        "history": {
            "2022-06": "unstarted", "2022-12": "unstarted", "2023-06": "unstarted", "2023-12": "site_prep",
            "2024-06": "enclosure", "2024-12": "excavation", "2025-06": "capped", "2025-12": "capped",
            "2026-06": "fitout", "2026-11": "fitout",
        },
        "note": "2025.05.29洪桥镇车辆段房建工程首栋单体封顶，站场房建全面推进。",
    })

    # 9) 如通苏湖城际铁路（苏州北至苏州东段，已开工段）—— 严格截取《如苏通湖城际.kmz》苏州弯曲段
    rt_sz_coords, rt_sz_ivs = _align_stations_on_kmz(kmz_tracks["rtsh"], [
        {"ref": [120.63755, 31.42524]},  # 高铁苏州北站
        {"ref": [120.77055, 31.34391]},  # 苏州园区
        {"ref": [120.78120, 31.25737]},  # 苏州东站
    ])
    extra_lines.append({
        "id": "rtsh_sz",
        "name": "如通苏湖城际（苏州北至苏州东段）",
        "shortName": "如通苏湖苏州段",
        "baseLineId": "kmz-rtsh-sz",
        "category": "环沪城际",
        "color": "#7B68EE",
        "investment": "先期实施段推进中",
        "lengthKm": 24.0,
        "speedKmh": 160,
        "trainSpec": "城际动车组 160km/h（新建苏州北城际动车所）",
        "expectedOpen": {
            "2022-06": "规划研究", "2022-12": "2027~2028年", "2023-06": "2028年",
            "2023-12": "2028年", "2024-06": "2028年", "2024-12": "2028年",
            "2025-06": "2028~2029年", "2025-12": "2029年", "2026-06": "2029年", "2026-11": "2029年",
        },
        "latestMilestone": "2026.10.18苏州北动车所土建招标；10.10苏州东站S4区封底；09.03 S7区封顶；09.20施工3标中标",
        "opsPrep": {
            "2026-11": {"动车所": "2026.10.18 苏州北动车所土建招标", "隧道盾构": "2026.02 苏州东隧道首台盾构下线"},
        },
        "wikiSummary": "如通苏湖城际铁路已开工苏州段（苏州北至苏州东先期实施段），串联高铁苏州北站、苏州园区与地下苏州东站（线型严格截取自如苏通湖城际.kmz，未开工区段不绘制）。",
        "stations": [
            _st10("rtshsz-st1", "高铁苏州北站", rt_sz_coords[0], "underground",
                  ["unstarted", "unstarted", "unstarted", "unstarted", "site_prep", "enclosure", "enclosure", "excavation", "excavation", "backfill"],
                  "苏州北站枢纽标", "随高铁苏州北站扩建推进，2026.10.18动车所土建招标"),
            _st10("rtshsz-st2", "苏州园区", rt_sz_coords[1], "underground",
                  ["unstarted", "unstarted", "unstarted", "unstarted", "unstarted", "unstarted", "site_prep", "site_prep", "enclosure", "enclosure"],
                  "先期实施段", "2026.02土建施工2标中标"),
            _st10("rtshsz-st3", "苏州东站（共站苏淀沪）", rt_sz_coords[2], "underground",
                  ["unstarted", "site_prep", "enclosure", "enclosure", "excavation", "excavation", "excavation", "backfill", "backfill", "capped"],
                  "苏州东站枢纽标", "江苏省首座地下高铁城际枢纽；2026.09.03 S7区封顶、10.10 S4区封底"),
        ],
        "intervals": [
            _iv10("rtshsz-iv1", "苏州北—苏州园区", "高铁苏州北站", "苏州园区", rt_sz_ivs[0], "twin",
                  ["not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "shaft_ready", "shaft_ready"],
                  "施工2/3标", "2026.09.20施工3标中标，先期实施段与动走线推进"),
            _iv10("rtshsz-iv2", "苏州园区—苏州东（苏州东隧道）", "苏州园区", "苏州东站（共站苏淀沪）", rt_sz_ivs[1], "twin",
                  ["not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "shaft_ready", "shaft_ready", "boring"],
                  "苏州东隧道标", "2026.02苏州东隧道首台盾构下线，盾构进场掘进"),
        ],
    })

    # 10) 水乡旅游线城际铁路（江苏已开工段：水乡客厅—八坼）—— 严格截取《水乡旅游线.kmz》[0..63]
    sx_coords, sx_ivs = _align_stations_on_kmz(kmz_tracks["sxly"], [
        {"ref": [120.91061, 31.03498]},  # 水乡客厅（KMZ东端起点）
        {"ref": [120.85426, 31.05058]},  # 汾湖
        {"ref": [120.79568, 31.06464]},  # 苏州南站
        {"ref": [120.61335, 31.04542]},  # 八坼（江苏已开工段终点，以南浙江未开工段不绘制）
    ])
    extra_lines.append({
        "id": "sxly_js",
        "name": "水乡旅游线城际铁路（江苏段）",
        "shortName": "水乡旅游线",
        "baseLineId": "kmz-sxly-js",
        "category": "环沪城际",
        "color": "#00897B",
        "investment": "约120亿元（江苏段）",
        "lengthKm": 28.5,
        "speedKmh": 160,
        "trainSpec": "市域城际动车组 160km/h（衔接示范区线与如通苏湖）",
        "expectedOpen": {
            "2022-06": "2028年", "2022-12": "2028年", "2023-06": "2028年",
            "2023-12": "2028年", "2024-06": "2028年", "2024-12": "2028年",
            "2025-06": "2028.12", "2025-12": "2028.12", "2026-06": "2028.12", "2026-11": "2028~2029年",
        },
        "latestMilestone": "2026.10.28江苏段首台盾构「吴江力达号」始发；2026.07.04第二批施工2~5标中标；苏州南站预埋早已封顶",
        "opsPrep": {
            "2026-11": {"盾构": "2026.10.28 「吴江力达号」始发（苏州南隧道3460m）", "招标": "2026.07.04 SG02~05标中标"},
        },
        "wikiSummary": "水乡旅游线城际铁路江苏已开工段（水乡客厅—汾湖—苏州南站—八坼），线型严格截取自水乡旅游线.kmz（以南未开工区段不绘制）。",
        "stations": [
            _st10("sxly-st1", "水乡客厅（衔接示范区线）", sx_coords[0], "underground",
                  ["unstarted", "unstarted", "unstarted", "site_prep", "enclosure", "enclosure", "excavation", "backfill", "backfill", "capped"],
                  "省界共用枢纽", "与上海示范区线、西塘线三线同站换乘"),
            _st10("sxly-st2", "汾湖", sx_coords[1], "elevated",
                  ["unstarted", "unstarted", "unstarted", "unstarted", "unstarted", "unstarted", "unstarted", "unstarted", "site_prep", "enclosure"],
                  "SG02/03标", "2026.07.04第二批施工标段中标进场"),
            _st10("sxly-st3", "苏州南站（预埋已封顶）", sx_coords[2], "underground",
                  ["unstarted", "enclosure", "capped", "capped", "capped", "capped", "capped", "capped", "capped", "capped"],
                  "预埋1/2标 中铁十四局/三局", "2022.08.17首幅地墙开工；2023.06.29预埋主体封顶"),
            _st10("sxly-st4", "八坼", sx_coords[3], "elevated",
                  ["unstarted", "unstarted", "unstarted", "unstarted", "unstarted", "unstarted", "unstarted", "site_prep", "site_prep", "enclosure"],
                  "SG04/05标", "江苏已开工段终点，衔接如通苏湖吴江南向通道"),
        ],
        "intervals": [
            _iv10("sxly-iv1", "水乡客厅—汾湖", "水乡客厅（衔接示范区线）", "汾湖", sx_ivs[0], "elevated",
                  ["not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "shaft_ready"],
                  "SG02标 中铁大桥局", "2026.07.04中标，高架区间进场筹备"),
            _iv10("sxly-iv2", "汾湖—苏州南站", "汾湖", "苏州南站（预埋已封顶）", sx_ivs[1], "elevated",
                  ["not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "shaft_ready"],
                  "SG03标", "2026.07.04中标，高架与明挖过渡段进场"),
            _iv10("sxly-iv3", "苏州南站—八坼（苏州南隧道 吴江力达号）", "苏州南站（预埋已封顶）", "八坼", sx_ivs[2], "twin",
                  ["not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "shaft_ready", "shaft_ready", ("boring", "shaft_ready")],
                  "SG01标", "2025.12.28始发井地墙开工；2026.10.16明挖段封顶；2026.10.28首台盾构「吴江力达号」始发",
                  tbm={"up": {"tbm": "吴江力达号", "entry": "2026.10.16", "launch": "2026.10.28"}, "down": {}}),
        ],
    })

    return extra_lines, extra_depots, extra_rs
