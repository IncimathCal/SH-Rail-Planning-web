#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
生成上海轨道交通在建线路、车辆基地、车辆采购及既有线改造进度空间数据
输出：data/construction_progress.json 与 docs/net/construction_progress.json

数据来源：
  - 主权威源：微博 @J_C_Y114 (UID 7312394339) 2025.12 / 2026.06 建设进度简报、
    车辆采购进度表、运营筹备进度表、前期工作进度表，以及 2026.07–2026.11.28 全量单条动态；
  - 补充参考源：中文维基百科各上海轨道交通/市域铁路词条（2026年8–11月修订版）；
  - 冲突裁决规则：凡维基百科与 @J_C_Y114 微博存在信息冲突（如开通时间、购车数量、施工节点），
    一律以 @J_C_Y114 微博最新披露为准，并在 conflicts 字段中完整记录。
  - 空间几何映射：直接复用本项目已标定的 WGS84 线网几何 docs/net/lines.geojson 与
    docs/net/stops.geojson，结合车辆基地实测四至 WGS84 坐标与接轨出入线生成空间要素。
"""

import json
import math
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from construction_extra_lines import build_extra_lines

ROOT = Path(__file__).resolve().parent.parent
LINES_PATH = ROOT / "docs" / "net" / "lines.geojson"
STOPS_PATH = ROOT / "docs" / "net" / "stops.geojson"
OUT_DATA = ROOT / "data" / "construction_progress.json"
OUT_DOCS = ROOT / "docs" / "net" / "construction_progress.json"
HIST_OVERLAY_PATH = ROOT / "data" / "construction_history_2022_2025.json"
TBM_OVERLAY_PATH = ROOT / "data" / "construction_interval_tbm.json"
EVENTS_OVERLAY_PATH = ROOT / "data" / "construction_events.json"
OUT_EXISTING_LIGHT = ROOT / "docs" / "net" / "existing_lines_light.geojson"
PROVINCES_PATH = ROOT / "docs" / "basemap" / "provinces-wgs84.json"
OUT_PROVINCES_LIGHT = ROOT / "docs" / "basemap" / "provinces-light.json"


# ---- 几何提取辅助 ----

def load_base_geo():
    lines_fc = json.loads(LINES_PATH.read_text(encoding="utf-8"))
    stops_fc = json.loads(STOPS_PATH.read_text(encoding="utf-8"))
    segs = {}
    for f in lines_fc["features"]:
        p = f["properties"]
        segs[(p["lineId"], p["segIndex"])] = f["geometry"]["coordinates"]
    stops = {}
    stops_by_idx = {}
    for f in stops_fc["features"]:
        p = f["properties"]
        stops[p["sid"]] = {
            "sid": p["sid"],
            "name": p["name"],
            "lineId": p["lineId"],
            "lineName": p["lineName"],
            "stopIndex": p["stopIndex"],
            "coord": f["geometry"]["coordinates"],
        }
        stops_by_idx[(p["lineId"], p["stopIndex"])] = stops[p["sid"]]
    return segs, stops, stops_by_idx


def r5(coord):
    return [round(coord[0], 5), round(coord[1], 5)]


def dist_deg(a, b):
    return math.hypot(a[0] - b[0], a[1] - b[1])


def concat_polylines(polylines):
    """拼接多段折线并自动处理方向衔接与端点去重。"""
    out = []
    for pl in polylines:
        if not pl:
            continue
        pts = [r5(c) for c in pl]
        if not out:
            out.extend(pts)
        else:
            if dist_deg(out[-1], pts[0]) <= dist_deg(out[-1], pts[-1]):
                if dist_deg(out[-1], pts[0]) < 1e-4:
                    out.extend(pts[1:])
                else:
                    out.extend(pts)
            else:
                pts.reverse()
                if dist_deg(out[-1], pts[0]) < 1e-4:
                    out.extend(pts[1:])
                else:
                    out.extend(pts)
    return out


def orient_coords(coords, start_pt, end_pt):
    """保证折线从 start_pt 指向 end_pt。"""
    pts = [r5(c) for c in coords]
    d_fwd = dist_deg(pts[0], start_pt) + dist_deg(pts[-1], end_pt)
    d_rev = dist_deg(pts[-1], start_pt) + dist_deg(pts[0], end_pt)
    if d_rev < d_fwd:
        pts.reverse()
    return pts


def slice_polyline(coords, t0, t1):
    """按累积长度比例 [t0, t1] 裁剪折线。"""
    if not coords or len(coords) < 2:
        return coords
    lens = [0.0]
    for i in range(1, len(coords)):
        lens.append(lens[-1] + dist_deg(coords[i - 1], coords[i]))
    total = lens[-1]
    if total == 0:
        return [r5(coords[0]), r5(coords[-1])]
    d0 = max(0.0, min(total, t0 * total))
    d1 = max(0.0, min(total, t1 * total))

    def pt_at(d):
        for i in range(1, len(lens)):
            if lens[i] >= d:
                seg_l = lens[i] - lens[i - 1]
                f = 0.0 if seg_l == 0 else (d - lens[i - 1]) / seg_l
                return r5([
                    coords[i - 1][0] + f * (coords[i][0] - coords[i - 1][0]),
                    coords[i - 1][1] + f * (coords[i][1] - coords[i - 1][1]),
                ])
        return r5(coords[-1])

    out = [pt_at(d0)]
    for i in range(1, len(coords) - 1):
        if d0 < lens[i] < d1:
            out.append(r5(coords[i]))
    out.append(pt_at(d1))
    return out


def point_on_polyline(coords, t):
    return slice_polyline(coords, t, t)[0]


def get_seg(segs, line_id, seg_idx, start_pt=None, end_pt=None):
    c = segs[(line_id, seg_idx)]
    if start_pt is not None and end_pt is not None:
        return orient_coords(c, start_pt, end_pt)
    return [r5(p) for p in c]


def st_coord(stops, sid):
    return r5(stops[sid]["coord"])


# ---- 通用状态简写 ----
# 车站/车辆基地阶段 (严格沿用 J_C_Y114 图例 6 阶 + 站后/运营):
#   unstarted   未进场 / 规划前期
#   site_prep   进场（开始围挡~围护/桩基开工）
#   enclosure   围护 / 桩基（地墙开工~基坑开挖 / 桩基~结构）
#   excavation  开挖 / 上部结构（基坑开挖~封底 / 主体结构施工）
#   backfill    回筑（基坑封底~主体结构封顶）
#   capped      封顶 / 附属（主体结构封顶~土建贯通）
#   fitout      机电装修（进入站后装饰安装/铺轨/供电）
#   prep_ops    运营筹备（热滑/联调联试/三权移交/试运行）
#   operating   已开通运营
#
# 区间单线/双线阶段 (严格沿用 J_C_Y114 图例 4 阶 + 站后):
#   not_started 未始发 / 未开工
#   shaft_ready 下井 / 进场（盾构吊装下井~始发；高架桩基/墩台）
#   boring      掘进 / 架梁中（盾构掘进~接收；高架连续梁/架梁）
#   breakthrough 贯通（盾构接收/架梁贯通）
#   track_laid  轨通（短轨通/长轨通）
#   energized   电通/热滑（环网电通/接触网热滑/联调联试）
#   operating   已开通运营


def S(s25, s26, s2611, note=""):
    return {"2025-12": s25, "2026-06": s26, "2026-11": s2611, "note": note}


def T(bore_type, up25, dn25, up26, dn26, up11, dn11, bid="", note=""):
    """构造区间各历史快照的上/下行独立状态；single_bore_double/elevated/open_cut 时 up==dn。"""
    return {
        "boreType": bore_type,  # twin | single_bore_double | elevated | open_cut
        "bid": bid,
        "note": note,
        "history": {
            "2025-12": {"up": up25, "down": dn25},
            "2026-06": {"up": up26, "down": dn26},
            "2026-11": {"up": up11, "down": dn11},
        },
    }


def make_station(sid_id, name, coord, stype, status_obj, bid="", extra=None):
    obj = {
        "id": sid_id,
        "name": name,
        "coord": r5(coord),
        "stationType": stype,  # underground | elevated | shaft | reserved
        "bid": bid,
        "history": {
            "2025-12": status_obj["2025-12"],
            "2026-06": status_obj["2026-06"],
            "2026-11": status_obj["2026-11"],
        },
        "note": status_obj.get("note", ""),
    }
    if extra:
        obj.update(extra)
    return obj


def make_interval(iid, name, from_name, to_name, coords, t_obj):
    return {
        "id": iid,
        "name": name,
        "from": from_name,
        "to": to_name,
        "boreType": t_obj["boreType"],
        "bid": t_obj["bid"],
        "note": t_obj["note"],
        "coords": coords,
        "history": t_obj["history"],
    }


def build_dataset():
    segs, stops, stops_by_idx = load_base_geo()

    lines = []

    # =========================================================================
    # 1. 22号线（崇明线） — l0037 (segs 1..7, 金吉路 s08 -> 裕安 s01)
    # 2025.12 已全线结构贯通(完结撒花); 2026.04.21 全线长轨通; 2026.06.23 全线热滑;
    # 2026.06.25 全线启动联调联试+行车临管; 2026.08 列车上线调试; 预计 2026.12 开通
    # =========================================================================
    c22 = {k: st_coord(stops, f"l0037-s{k:02d}") for k in range(1, 9)}
    # 南港越江 (凌空北路 s05 -> 长兴岛 s04, seg 4) 含浦东转换井与1#转换井(单洞双线申通号)
    seg22_ng = get_seg(segs, "l0037", 4, c22[5], c22[4])
    p22_pd_shaft = point_on_polyline(seg22_ng, 0.22)
    p22_1_shaft = point_on_polyline(seg22_ng, 0.78)
    # 北港越江 (长兴岛 s04 -> 陈家镇 s03, seg 3) 含2#转换井与3#转换井(单洞双线申崇号)
    seg22_bg = get_seg(segs, "l0037", 3, c22[4], c22[3])
    p22_2_shaft = point_on_polyline(seg22_bg, 0.20)
    p22_3_shaft = point_on_polyline(seg22_bg, 0.80)

    lines.append({
        "id": "line22",
        "name": "22号线（崇明线）",
        "shortName": "22号线",
        "baseLineId": "l0037",
        "category": "市区地铁",
        "color": "#5F376F",
        "investment": "262.22亿元",
        "lengthKm": 42.3,
        "speedKmh": 120,
        "trainSpec": "3A/6A灵活编组 120km/h GoA4全自动在线重联",
        "expectedOpen": {"2025-12": "2026.12", "2026-06": "2026.12", "2026-11": "2026.12"},
        "latestMilestone": "全线长轨通(2026.04)、热滑(2026.06)、行车临管与列车上线调试中，冲刺2026年底初期运营",
        "opsPrep": {
            "2025-12": {"装饰安装": "首件验收 2025.11", "结构贯通": "2025.10.26", "轨道": "开工 2025.07", "供电": "环网敷设", "车辆": "中标", "热滑": "待开展", "联调联试": "待开展", "三权移交": "待开展", "初期运营": "预计2026.12"},
            "2026-06": {"装饰安装": "首件验收 2025.11", "结构贯通": "2025.10.26", "轨道": "全线长轨通 2026.04.21", "供电": "环网电通 2026.06", "车辆": "交付 8/40列", "热滑": "全线热滑 2026.06.23", "联调联试": "全线启动 2026.06.25", "三权移交": "行车临管 2026.06.25", "初期运营": "预计2026.12"},
            "2026-11": {"装饰安装": "收尾/裕安站效果公示", "结构贯通": "2025.10.26", "轨道": "全线长轨通 2026.04.21", "供电": "全线主变受电/电通", "车辆": "交付推进，上线调试中", "热滑": "全线热滑 2026.06.23", "联调联试": "列车上线联调中", "三权移交": "行车临管+安全评估推进", "初期运营": "冲刺2026.12"},
        },
        "wikiSummary": "维基百科记录：上海轨道交通22号线（原称崇明线）是中国首条穿越长江的轨道交通线路，南起浦东金吉路站，经长兴岛至崇明岛裕安站，全长42.3公里，设8座地下车站及东靖路车辆段、陈家镇停车场。",
        "stations": [
            make_station("l22-st1", "金吉路", c22[8], "underground", S("capped", "fitout", "prep_ops", "3区2025.12全封顶"), "101标 中铁四局"),
            make_station("l22-st2", "申江路", c22[7], "underground", S("capped", "fitout", "prep_ops", "2024.09封顶"), "102标 上海建工四建"),
            make_station("l22-st3", "高宝路", c22[6], "underground", S("capped", "fitout", "prep_ops", "2023.09封顶"), "103标 宏润建设"),
            make_station("l22-st4", "凌空北路", c22[5], "underground", S("capped", "fitout", "prep_ops", "2024.10封顶"), "107标 中建八局"),
            make_station("l22-sh1", "浦东转换井", p22_pd_shaft, "shaft", S("capped", "fitout", "prep_ops", "南港越江大盾构始发井，2024.04封顶"), "108标 上海隧道"),
            make_station("l22-sh2", "1#转换井", p22_1_shaft, "shaft", S("capped", "fitout", "prep_ops", "南港越江接收井，2022.06封顶"), "108标 上海隧道"),
            make_station("l22-st5", "长兴岛", c22[4], "underground", S("capped", "fitout", "prep_ops", "A~D区2024.08全封顶"), "109标 上海机施"),
            make_station("l22-sh3", "2#转换井", p22_2_shaft, "shaft", S("capped", "fitout", "prep_ops", "北港越江大盾构始发井"), "111标 上海隧道"),
            make_station("l22-sh4", "3#转换井", p22_3_shaft, "shaft", S("capped", "fitout", "prep_ops", "北港越江接收井，2025.01封顶"), "117标 上海隧道"),
            make_station("l22-st6", "陈家镇", c22[3], "underground", S("capped", "fitout", "prep_ops", "2025.05封顶"), "18标 腾达建设"),
            make_station("l22-st7", "东滩", c22[2], "underground", S("capped", "fitout", "prep_ops", "2024.10封顶"), "20标 中铁十二局"),
            make_station("l22-st8", "裕安", c22[1], "underground", S("capped", "fitout", "prep_ops", "2区2025.09封顶；2026.09站内效果图公布"), "21标 上海路桥"),
        ],
        "intervals": [
            make_interval("l22-iv1", "金吉路—申江路", "金吉路", "申江路", get_seg(segs, "l0037", 7, c22[8], c22[7]), T("twin", "breakthrough", "breakthrough", "energized", "energized", "energized", "energized", "101/102标", "沪越号/中铁1434#，2025.02双线贯通，2026.06电通热滑")),
            make_interval("l22-iv2", "申江路—高宝路", "申江路", "高宝路", get_seg(segs, "l0037", 6, c22[7], c22[6]), T("twin", "breakthrough", "breakthrough", "energized", "energized", "energized", "energized", "102/103标", "宏润42#/43#，2024.12双线贯通")),
            make_interval("l22-iv3", "高宝路—凌空北路", "高宝路", "凌空北路", get_seg(segs, "l0037", 5, c22[6], c22[5]), T("twin", "breakthrough", "breakthrough", "energized", "energized", "energized", "energized", "103/105标", "经高凌风井，2025.08双线贯通")),
            make_interval("l22-iv4a", "凌空北路—浦东转换井", "凌空北路", "浦东转换井", slice_polyline(seg22_ng, 0.0, 0.22), T("twin", "breakthrough", "breakthrough", "energized", "energized", "energized", "energized", "107标", "八局113#/114#，2025.08双线贯通")),
            make_interval("l22-iv4b", "浦东转换井—1#转换井（南港越江大盾构）", "浦东转换井", "1#转换井", slice_polyline(seg22_ng, 0.22, 0.78), T("single_bore_double", "breakthrough", "breakthrough", "energized", "energized", "energized", "energized", "108标 上海隧道", "单洞双线13.5m超大盾构「申通号」，2024.09.09贯通")),
            make_interval("l22-iv4c", "1#转换井—长兴岛", "1#转换井", "长兴岛", slice_polyline(seg22_ng, 0.78, 1.0), T("twin", "breakthrough", "breakthrough", "energized", "energized", "energized", "energized", "109标", "SMSC77#/80#，2025.05双线贯通")),
            make_interval("l22-iv5a", "长兴岛—2#转换井", "长兴岛", "2#转换井", slice_polyline(seg22_bg, 0.0, 0.20), T("twin", "breakthrough", "breakthrough", "energized", "energized", "energized", "energized", "109/111标", "SMSC77/80，2024.01双线贯通")),
            make_interval("l22-iv5b", "2#转换井—3#转换井（北港越江大盾构）", "2#转换井", "3#转换井", slice_polyline(seg22_bg, 0.20, 0.80), T("single_bore_double", "breakthrough", "breakthrough", "energized", "energized", "energized", "energized", "117标 上海隧道", "单洞双线超大盾构「申崇号」，2025.03.13贯通")),
            make_interval("l22-iv5c", "3#转换井—陈家镇", "3#转换井", "陈家镇", slice_polyline(seg22_bg, 0.80, 1.0), T("twin", "breakthrough", "breakthrough", "energized", "energized", "energized", "energized", "18标", "2025.10双线贯通")),
            make_interval("l22-iv6", "陈家镇—东滩", "陈家镇", "东滩", get_seg(segs, "l0037", 2, c22[3], c22[2]), T("twin", "breakthrough", "breakthrough", "energized", "energized", "energized", "energized", "19标 宏润建设", "经陈东风井，2025.10双线贯通")),
            make_interval("l22-iv7", "东滩—裕安", "东滩", "裕安", get_seg(segs, "l0037", 1, c22[2], c22[1]), T("twin", "breakthrough", "breakthrough", "energized", "energized", "energized", "energized", "20/21标", "2025.10全线最后盾构区间贯通")),
        ],
    })

    # =========================================================================
    # 2A. 13号线西延伸 — l0029 (seg 32,33) + l0044 (seg 8,9,10)
    # 2B. 13号线东延伸 — l0029 (seg 0,1)
    # 拆分为两条独立线路，使西延8站7区间、东延4站3区间与站序1:1严格对齐（彻底修复东延区间漏显问题）
    # =========================================================================
    c13_dg = st_coord(stops, "l0029-s01")  # 丹桂路
    c13_gk = st_coord(stops, "l0029-s02")  # 高科中路
    c13_zj = st_coord(stops, "l0029-s03")  # 张江路
    c13_jy = st_coord(stops, "l0029-s33")  # 金运路
    c13_jz = st_coord(stops, "l0029-s34")  # 纪翟路
    c13_fl = st_coord(stops, "l0029-s35")  # 芳乐路(前湾公园)
    c13_jl = st_coord(stops, "l0044-s10")  # 季乐路
    c13_yl = st_coord(stops, "l0044-s11")  # 运乐路
    c13_zg = st_coord(stops, "l0044-s21")  # 诸光路(国家会展中心)
    seg13_jz_jy = get_seg(segs, "l0029", 32, c13_jz, c13_jy)
    p13_hw = point_on_polyline(seg13_jz_jy, 0.32)  # 红卫河风井
    p13_fb = point_on_polyline(seg13_jz_jy, 0.65)  # 封浜风井
    seg13_zj_gk = get_seg(segs, "l0029", 1, c13_zj, c13_gk)
    p13_wjb = point_on_polyline(seg13_zj_gk, 0.50)  # 王家浜风井

    lines.append({
        "id": "line13w",
        "name": "13号线西延伸",
        "shortName": "13号线西延",
        "baseLineId": "l0029",
        "category": "市区地铁",
        "color": "#E999C0",
        "investment": "125.11亿元",
        "lengthKm": 9.47,
        "speedKmh": 80,
        "trainSpec": "6A-80 (13A03型，JCY披露西/东延合计减购11列)",
        "expectedOpen": {"2025-12": "2026.12", "2026-06": "2027.05", "2026-11": "2027.05"},
        "latestMilestone": "全线结构贯通(2025.12.19)，2026.05主变送电短轨通，2026.09高压环网电通+限界检测完成，13A03首列车13063上线试运营",
        "opsPrep": {
            "2025-12": {"装饰安装": "首件验收", "结构贯通": "2025.12.19 全线贯通", "轨道": "开工 2025.07", "供电": "首件验收", "车辆": "交付12/24", "初期运营": "预计2026.12"},
            "2026-06": {"装饰安装": "全面推进", "结构贯通": "全面贯通", "轨道": "短轨通 2026.05", "供电": "主变送电 2026.05.15", "车辆": "交付13/24", "初期运营": "调整为2027.05"},
            "2026-11": {"装饰安装": "出入口公示/站后安装", "结构贯通": "全面贯通", "轨道": "限界检测完成 2026.09.21", "供电": "高压环网电通 2026.09", "车辆": "13A03首列车13063上线(减购11列)", "初期运营": "预计2027.05"},
        },
        "wikiSummary": "维基百科记录：13号线西延伸起自诸光路（国家会展中心）站至既有金运路站，全长9.47公里，设5座地下车站及红卫河/封浜风井，同步扩建北翟路停车场。",
        "stations": [
            make_station("l13w-st1", "诸光路（国家会展中心）", c13_zg, "underground", S("capped", "fitout", "prep_ops", "2025.12.19全封顶"), "西延104标 上海基础"),
            make_station("l13w-st2", "运乐路", c13_yl, "underground", S("capped", "fitout", "prep_ops", "4区2025.10全封顶"), "西延103标 上海隧道"),
            make_station("l13w-st3", "季乐路", c13_jl, "underground", S("capped", "fitout", "prep_ops", "2025.03封顶"), "西延103标 上海隧道"),
            make_station("l13w-st4", "芳乐路（前湾公园）", c13_fl, "underground", S("capped", "fitout", "prep_ops", "5区2025.09全封顶"), "西延102标 城建市政"),
            make_station("l13w-st5", "纪翟路", c13_jz, "underground", S("capped", "fitout", "prep_ops", "2022.09封顶"), "西延101标 中铁二局"),
            make_station("l13w-sh1", "红卫河风井", p13_hw, "shaft", S("capped", "fitout", "prep_ops", "已封顶"), "西延101标"),
            make_station("l13w-sh2", "封浜风井", p13_fb, "shaft", S("capped", "fitout", "prep_ops", "2024.06封底并封顶"), "西延101标"),
            make_station("l13w-st6", "金运路（既有接轨）", c13_jy, "underground", S("operating", "operating", "operating", "既有13号线终点站"), "既有线"),
        ],
        "intervals": [
            make_interval("l13w-iv1", "诸光路—运乐路", "诸光路（国家会展中心）", "运乐路", get_seg(segs, "l0044", 10, c13_zg, c13_yl), T("twin", "breakthrough", "breakthrough", "track_laid", "track_laid", "energized", "energized", "西延104标", "2025.12双线贯通，2026.09电通限界检测完成")),
            make_interval("l13w-iv2", "运乐路—季乐路", "运乐路", "季乐路", get_seg(segs, "l0044", 9, c13_yl, c13_jl), T("twin", "breakthrough", "breakthrough", "track_laid", "track_laid", "energized", "energized", "西延103标", "含北青/幸乐逃生井，2025.10双线贯通")),
            make_interval("l13w-iv3", "季乐路—芳乐路", "季乐路", "芳乐路（前湾公园）", get_seg(segs, "l0044", 8, c13_jl, c13_fl), T("twin", "breakthrough", "breakthrough", "track_laid", "track_laid", "energized", "energized", "西延103标", "2025.07双线贯通")),
            make_interval("l13w-iv4", "芳乐路—纪翟路", "芳乐路（前湾公园）", "纪翟路", get_seg(segs, "l0029", 33, c13_fl, c13_jz), T("twin", "breakthrough", "breakthrough", "track_laid", "track_laid", "energized", "energized", "西延102标", "力行18/19号，2025.09双线贯通")),
            make_interval("l13w-iv5a", "纪翟路—红卫河风井", "纪翟路", "红卫河风井", slice_polyline(seg13_jz_jy, 0.0, 0.32), T("twin", "breakthrough", "breakthrough", "track_laid", "track_laid", "energized", "energized", "西延101标", "纪翟路—红卫河风井盾构双线贯通")),
            make_interval("l13w-iv5b", "红卫河风井—封浜风井", "红卫河风井", "封浜风井", slice_polyline(seg13_jz_jy, 0.32, 0.65), T("twin", "breakthrough", "breakthrough", "track_laid", "track_laid", "energized", "energized", "西延101标", "红卫河风井—封浜风井盾构双线贯通")),
            make_interval("l13w-iv5c", "封浜风井—金运路", "封浜风井", "金运路（既有接轨）", slice_polyline(seg13_jz_jy, 0.65, 1.0), T("twin", "breakthrough", "breakthrough", "track_laid", "track_laid", "energized", "energized", "西延101标", "2025.12双线贯通接轨金运路站")),
        ],
    })

    lines.append({
        "id": "line13e",
        "name": "13号线东延伸",
        "shortName": "13号线东延",
        "baseLineId": "l0029",
        "category": "市区地铁",
        "color": "#E999C0",
        "investment": "31.96亿元",
        "lengthKm": 4.52,
        "speedKmh": 80,
        "trainSpec": "6A-80 (13A03型，东延伸6列13087~13092全交付)",
        "expectedOpen": {"2025-12": "2026.12", "2026-06": "2027.05", "2026-11": "2027.05"},
        "latestMilestone": "2025.12.11全线洞通封顶；2026.05东延伸6列车全部交付；2026.10变电所受电及中压环网电通",
        "opsPrep": {
            "2025-12": {"装饰安装": "EPC总承包推进", "结构贯通": "2025.12.11 丹桂路封顶/全线贯通", "车辆": "制造中", "初期运营": "预计2026.12"},
            "2026-06": {"装饰安装": "机电安装全面开展", "轨道": "铺轨施工推进", "车辆": "6/6 全交付(2026.05.24)", "初期运营": "调整为2027.05"},
            "2026-11": {"装饰安装": "高科中路1号口/丹桂路出入口公示", "供电": "2026.10变电所受电/中压环网电通", "车辆": "6/6 全交付配合联调", "初期运营": "预计2027.05"},
        },
        "wikiSummary": "维基百科记录：13号线东延伸起自既有张江路站，经王家浜风井、高科中路站至丹桂路站，全长4.52公里，设2座地下车站，由上海隧道EPC总承包建设。",
        "stations": [
            make_station("l13e-st1", "张江路（既有接轨）", c13_zj, "underground", S("operating", "operating", "operating", "既有13号线终点站"), "既有线"),
            make_station("l13e-sh1", "王家浜风井", p13_wjb, "shaft", S("capped", "fitout", "prep_ops", "2025.01封顶"), "东延总承包 上海隧道"),
            make_station("l13e-st2", "高科中路", c13_gk, "underground", S("capped", "fitout", "prep_ops", "2025.05封顶；2026.10 1号口方案调整公示"), "东延总承包 上海隧道"),
            make_station("l13e-st3", "丹桂路", c13_dg, "underground", S("capped", "fitout", "prep_ops", "4区2025.12.11封顶；2026.08 2B/3号口公示"), "东延总承包 上海隧道"),
        ],
        "intervals": [
            make_interval("l13e-iv1a", "张江路—王家浜风井", "张江路（既有接轨）", "王家浜风井", slice_polyline(seg13_zj_gk, 0.0, 0.50), T("twin", "breakthrough", "breakthrough", "track_laid", "track_laid", "energized", "energized", "东延总承包", "2025.12双线贯通，2026.10中压环网电通")),
            make_interval("l13e-iv1b", "王家浜风井—高科中路", "王家浜风井", "高科中路", slice_polyline(seg13_zj_gk, 0.50, 1.0), T("twin", "breakthrough", "breakthrough", "track_laid", "track_laid", "energized", "energized", "东延总承包", "经王家浜风井盾构双线贯通，2026.10电通")),
            make_interval("l13e-iv2", "高科中路—丹桂路", "高科中路", "丹桂路", get_seg(segs, "l0029", 0, c13_gk, c13_dg), T("twin", "breakthrough", "breakthrough", "track_laid", "track_laid", "energized", "energized", "东延总承包", "2025.12双线贯通，2026.10变电所受电")),
        ],
    })

    # =========================================================================
    # 3. 21号线一期及东延伸 — l0036 (segs 1..23, 浦东3号航站楼 s02 -> 东靖路 s24)
    # 2025.12: 48/58封顶, 38/52贯通; 2026.06: 上海东站~东靖路全线结构贯通(完结撒花), 21001首列车抵段;
    # 2026.10: 六陈路~东靖路热滑+行车指挥权临管; 2026.11.05: 上海东站~东靖路长轨贯通 + T3西段封顶
    # =========================================================================
    l21_order = [
        ("l0036-s02", "浦东3号航站楼", "浦东机场南区枢纽"),
        ("l0036-s03", "上海东站", "上海东站标"),
        ("l0036-s04", "金闻路", "东延3标 上海基础"),
        ("l0036-s05", "闻居路", "东延2标 上海路桥"),
        ("l0036-s06", "施新路", "东延2标 上海路桥"),
        ("l0036-s07", "六团", "东延1标 城建市政"),
        ("l0036-s08", "六陈路", "1标 上海机施"),
        ("l0036-s09", "唐黄路", "1标 上海机施"),
        ("l0036-s10", "迪士尼", "2标 上海基础"),
        ("l0036-s11", "申江南路", "2标 上海基础"),
        ("l0036-s31", "张江（康桥东）", "3标 中铁四局"),
        ("l0036-s12", "康南路", "3标 中铁四局"),
        ("l0036-s13", "军民路", "4标 上海路桥"),
        ("l0036-s14", "学林路", "4标 上海路桥"),
        ("l0036-s15", "张衡路", "5标 上海机施"),
        ("l0036-s16", "高斯路", "5标 上海机施"),
        ("l0036-s17", "广兰路", "广兰路站 中建八局"),
        ("l0036-s18", "龙东大道", "6标 上海隧道"),
        ("l0036-s19", "浦东足球场", "7标 宏润建设"),
        ("l0036-s20", "云桥路", "7标 宏润建设"),
        ("l0036-s21", "金桥", "8标 上海机施"),
        ("l0036-s22", "凌河路", "9标 上海隧道"),
        ("l0036-s23", "杨高北路", "9标 上海隧道"),
        ("l0036-s24", "东靖路", "10标 腾达建设"),
    ]
    l21_stations = []
    for i, (sid, sname, bid) in enumerate(l21_order):
        c = st_coord(stops, sid)
        if i == 0:  # T3航站楼机场段 (2028同步T3)
            st_obj = S("excavation", "backfill", "capped", "2026.11.05 T3西段主体结构封顶，预计2028年随T3同步开通")
        elif i == 1:  # 上海东站
            st_obj = S("backfill", "capped", "fitout", "地下工程2025.05全面封顶，与上海东站同步建设")
        elif i == 3:  # 闻居路
            st_obj = S("backfill", "capped", "fitout", "2026.04封顶")
        elif i == 13:  # 学林路
            st_obj = S("excavation", "capped", "prep_ops", "2026.02封顶，2026.10行车临管区段")
        elif i == 14:  # 张衡路
            st_obj = S("excavation", "capped", "prep_ops", "中区2026封顶，2026.10行车临管区段")
        elif i == 17:  # 龙东大道
            st_obj = S("backfill", "capped", "prep_ops", "B区2026.01封顶，2026.10行车临管区段")
        elif i >= 6:  # 六陈路~东靖路 (已热滑+临管)
            st_obj = S("capped", "fitout", "prep_ops", "2026.09环网电通、10.22热滑、10.26行车指挥权临管")
        else:  # 金闻路/施新路/六团
            st_obj = S("capped", "capped", "fitout", "2026.06结构贯通、2026.11.05长轨贯通")
        l21_stations.append(make_station(f"l21-st{i+1}", sname, c, "underground", st_obj, bid))

    l21_intervals = []
    for i in range(len(l21_order) - 1):
        sid_a, na, bid_a = l21_order[i]
        sid_b, nb, _ = l21_order[i + 1]
        ca, cb = st_coord(stops, sid_a), st_coord(stops, sid_b)
        seg_idx = i + 1  # seg[1] is s02->s03 ... seg[23] is s23->s24
        coords = get_seg(segs, "l0036", seg_idx, ca, cb)
        if i == 0:  # T3~上海东站 (机场段未始发)
            t_obj = T("twin", "not_started", "not_started", "not_started", "not_started", "shaft_ready", "shaft_ready", "东延3标", "机场段随T3航站楼2028年同步开通")
        elif i == 1:  # 上海东站~金闻路
            t_obj = T("twin", "shaft_ready", "boring", "breakthrough", "breakthrough", "track_laid", "track_laid", "东延3标", "2026.06.24双线贯通，2026.11.05长轨贯通")
        elif i == 2:  # 金闻路~闻居路
            t_obj = T("twin", "boring", "boring", "breakthrough", "breakthrough", "track_laid", "track_laid", "东延3标", "2026.06双线贯通，2026.11.05长轨贯通")
        elif i == 3:  # 闻居路~施新路
            t_obj = T("twin", "boring", "boring", "breakthrough", "breakthrough", "track_laid", "track_laid", "东延2标", "2026.01双线贯通，2026.11.05长轨贯通")
        elif i == 4:  # 施新路~六团
            t_obj = T("twin", "boring", "boring", "breakthrough", "breakthrough", "track_laid", "track_laid", "东延1标", "经施六风井，2026.06双线贯通，2026.11.05长轨贯通")
        elif i == 5:  # 六团~六陈路
            t_obj = T("twin", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "track_laid", "track_laid", "东延1标", "2025.07双线贯通，2026.11.05长轨贯通")
        elif i == 13:  # 学林路~张衡路
            t_obj = T("twin", "breakthrough", "shaft_ready", "breakthrough", "breakthrough", "energized", "energized", "4/5标", "2026上半年双线贯通，2026.10.22热滑完成")
        else:  # 六陈路~东靖路一期全线
            t_obj = T("twin", "breakthrough", "breakthrough", "track_laid", "track_laid", "energized", "energized", bid_a, "2026.07长轨通、09.24环网电通、10.22热滑、10.26临管")
        l21_intervals.append(make_interval(f"l21-iv{i+1}", f"{na}—{nb}", na, nb, coords, t_obj))

    lines.append({
        "id": "line21",
        "name": "21号线一期及东延伸",
        "shortName": "21号线",
        "baseLineId": "l0036",
        "category": "市区地铁",
        "color": "#F7AF00",
        "investment": "一期281.94亿 + 东延110.24亿",
        "lengthKm": 42.0,
        "speedKmh": 100,
        "trainSpec": "6A-100 (43列，浦镇/上阿，首列21001已于2026.06.30抵段)",
        "expectedOpen": {"2025-12": "2027.06", "2026-06": "2027.07（T3段2028）", "2026-11": "2027.07（T3段2028）"},
        "latestMilestone": "2026.11.05东靖路~上海东站长轨贯通+T3西段封顶；六陈路~东靖路已完成热滑并行车指挥权临管",
        "opsPrep": {
            "2025-12": {"装饰安装": "中标 2025.08", "结构贯通": "明挖48/58，盾构38/52", "轨道": "筹备中", "供电": "东延中标", "车辆": "制造中", "初期运营": "预计2027.06"},
            "2026-06": {"装饰安装": "全面进场", "结构贯通": "东靖路~上海东站全贯通 2026.06", "轨道": "一期短轨通 2026.07", "供电": "环网开工 2026.05", "车辆": "首列21001交付 2026.06.30", "初期运营": "预计2027.07"},
            "2026-11": {"装饰安装": "高斯路等效果图公示，全面装修", "结构贯通": "T3西段封顶 2026.11.05", "轨道": "上海东站~东靖路长轨贯通 2026.11.05", "供电": "六陈路~东靖路环网电通 2026.09.24", "车辆": "持续交付，车辆段热滑 2026.10.10", "热滑": "六陈路~东靖路热滑 2026.10.22", "三权移交": "六陈路~东靖路行车临管 2026.10.26", "初期运营": "预计2027.07"},
        },
        "wikiSummary": "维基百科记录：21号线一期及东延伸纵贯浦东新区，起自东靖路站经金桥、张江、迪士尼、川沙至上海东站及浦东3号航站楼，全长约42公里，采用6节A型车、最高时速100km/h，设六陈路车辆段。",
        "stations": l21_stations,
        "intervals": l21_intervals,
    })

    # =========================================================================
    # 4. 南汇支线（两港快线）+ 机场联络线后通段 — l0011(seg 6,7) + l0065(seg 0..5) + l0066(seg 0)
    # 2026.08.03 主线长轨贯通; 2026.08.26 全线架梁完成主体结构全面贯通;
    # 2026.09.03 变电所受电启动; 2026.10 国庆期间接触网热滑完成; 2026.11.25 下盐路车辆段调整公示
    # =========================================================================
    c_jcl_t12 = st_coord(stops, "l0011-s07")  # 浦东1号2号航站楼
    c_jcl_t3 = st_coord(stops, "l0011-s08")   # 浦东3号航站楼
    c_jcl_sd = st_coord(stops, "l0011-s09")   # 上海东站
    c_nh_t3 = st_coord(stops, "l0065-s01")
    c_nh_xy = st_coord(stops, "l0065-s02")    # 下盐路(鹏翔路)
    c_nh_dd = st_coord(stops, "l0065-s03")    # 东大公路(滨海森林公园)
    c_nh_zh = st_coord(stops, "l0065-s04")    # 临港综合区(星海湾路)
    c_nh_kf = st_coord(stops, "l0065-s05")    # 临港开放区(滴水湖北)
    c_nh_sd = st_coord(stops, "l0066-s01")    # 上海东站(南汇支线)
    seg_nh_0 = get_seg(segs, "l0065", 0, c_nh_t3, [121.82854, 31.09518])
    seg_nh_1 = get_seg(segs, "l0065", 1, [121.82854, 31.09518], c_nh_xy)
    p_nh_junc = [121.82854, 31.09518]

    lines.append({
        "id": "nanhui_jcl",
        "name": "南汇支线（两港快线）& 机场联络线后通段",
        "shortName": "南汇支线/机场线",
        "baseLineId": "l0065",
        "category": "市域铁路",
        "color": "#1F6990",
        "investment": "南汇支线161.33亿元",
        "lengthKm": 34.86,
        "speedKmh": 160,
        "trainSpec": "4C-160 市域C型车（8列，上海长客）",
        "expectedOpen": {"2025-12": "2027.06", "2026-06": "2027.07", "2026-11": "2027.07"},
        "latestMilestone": "2026.08主线长轨通+全线架梁贯通，09.03变电所受电，2026.10国庆完成接触网热滑，转入联调联试",
        "opsPrep": {
            "2025-12": {"装饰安装": "中标 2025.04", "结构贯通": "主线贯通/东站支线连续梁", "轨道": "筹备中", "供电": "招标", "车辆": "中标 2025.01", "初期运营": "预计2027.06"},
            "2026-06": {"装饰安装": "中标进场", "结构贯通": "东站支线开始架梁 2026.05", "轨道": "长轨焊接 2026.01", "供电": "环网割接 2026.07.10", "车辆": "预计2026.07首列", "初期运营": "预计2027.07"},
            "2026-11": {"装饰安装": "过渡段附属方案公示 2026.09", "结构贯通": "全线架梁贯通 2026.08.26", "轨道": "主线长轨贯通 2026.08.03", "供电": "变电所受电 2026.09.03", "热滑": "接触网热滑完成 2026.10", "联调联试": "服务招标完成，转入联调", "初期运营": "预计2027.07"},
        },
        "wikiSummary": "维基百科记录：市域南汇支线（两港市域铁路）全长34.86公里，设计时速160km/h，分为浦东T3主线与上海东站支线，与机场联络线贯通运营并共用下盐路车辆基地。",
        "stations": [
            make_station("nh-st1", "浦东1号2号航站楼（既有）", c_jcl_t12, "underground", S("operating", "operating", "operating", "机场联络线已运营终点"), "既有"),
            make_station("nh-st2", "浦东3号航站楼", c_jcl_t3, "underground", S("capped", "capped", "fitout", "浦东机场南区枢纽地下结构已封顶"), "南区枢纽 上海建工"),
            make_station("nh-st3", "上海东站", c_jcl_sd, "elevated", S("excavation", "backfill", "fitout", "2025.11混凝土封顶，2026.05钢屋盖提升完成"), "SHDDSSG-1/2/3标"),
            make_station("nh-sh1", "下盐路盾构井（T3/东站合流）", p_nh_junc, "shaft", S("capped", "capped", "prep_ops", "申阳号大盾构接收/合流节点"), "NHSG-1标 上海隧道"),
            make_station("nh-st4", "下盐路", c_nh_xy, "elevated", S("capped", "fitout", "prep_ops", "高架站，主体封顶，2026.10已完成热滑"), "NHSG-1/10标"),
            make_station("nh-st5", "东大公路", c_nh_dd, "elevated", S("capped", "fitout", "prep_ops", "高架站，主体封顶，2026.10已完成热滑"), "NHSG-4标 城建市政"),
            make_station("nh-st6", "临港综合区", c_nh_zh, "underground", S("capped", "fitout", "prep_ops", "2024.12封顶，2026.10已完成热滑"), "NHSG-6标 上海路桥"),
            make_station("nh-st7", "临港开放区", c_nh_kf, "underground", S("capped", "fitout", "prep_ops", "2025.04封顶，2026.10已完成热滑"), "NHSG-8标 上海建工"),
        ],
        "intervals": [
            make_interval("jcl-iv1", "浦东T1/T2—浦东T3（机场联络线后通段）", "浦东1号2号航站楼", "浦东3号航站楼", get_seg(segs, "l0011", 6, c_jcl_t12, c_jcl_t3), T("twin", "breakthrough", "breakthrough", "track_laid", "track_laid", "energized", "energized", "JCXSG-13标", "建顺/建晟号2025.01贯通，2026.10热滑")),
            make_interval("jcl-iv2", "浦东T3—上海东站（机场联络线后通段）", "浦东3号航站楼", "上海东站", get_seg(segs, "l0011", 7, c_jcl_t3, c_jcl_sd), T("twin", "breakthrough", "breakthrough", "track_laid", "track_laid", "energized", "energized", "JCXSG-13/14标", "经祝桥工作井，2024.11双线贯通，2026.10热滑")),
            make_interval("nh-iv1", "浦东T3—盾构井（单洞双线大盾构）", "浦东3号航站楼", "下盐路盾构井", seg_nh_0, T("single_bore_double", "breakthrough", "breakthrough", "track_laid", "track_laid", "energized", "energized", "NHSG-1标 上海隧道", "单洞双线大盾构「申阳号」，2025.10.15贯通，2026.10热滑")),
            make_interval("nh-iv2", "盾构井—下盐路（明挖过渡段）", "下盐路盾构井", "下盐路", seg_nh_1, T("open_cut", "breakthrough", "breakthrough", "track_laid", "track_laid", "energized", "energized", "NHSG-1标", "明挖过渡段，2026.08长轨通、10月热滑")),
            make_interval("nh-iv3", "上海东站—下盐路（东站支线高架）", "上海东站", "下盐路", get_seg(segs, "l0066", 0, c_nh_sd, p_nh_junc), T("elevated", "shaft_ready", "shaft_ready", "boring", "boring", "breakthrough", "breakthrough", "NHSG-9/10标", "2026.05开始架梁，2026.08.26全线架梁贯通")),
            make_interval("nh-iv4", "下盐路—东大公路（高架区间）", "下盐路", "东大公路", get_seg(segs, "l0065", 2, c_nh_xy, c_nh_dd), T("elevated", "breakthrough", "breakthrough", "track_laid", "track_laid", "energized", "energized", "NHSG-2/3标", "2026.08.03长轨通，2026.10接触网热滑完成")),
            make_interval("nh-iv5", "东大公路—临港综合区（高架转地下）", "东大公路", "临港综合区", get_seg(segs, "l0065", 3, c_nh_dd, c_nh_zh), T("twin", "breakthrough", "breakthrough", "track_laid", "track_laid", "energized", "energized", "NHSG-5标", "东临1/2号双线贯通，2026.10热滑")),
            make_interval("nh-iv6", "临港综合区—临港开放区", "临港综合区", "临港开放区", get_seg(segs, "l0065", 4, c_nh_zh, c_nh_kf), T("twin", "breakthrough", "breakthrough", "track_laid", "track_laid", "energized", "energized", "NHSG-7标", "2025.09双线贯通，2026.08长轨通、10月热滑")),
        ],
    })

    # =========================================================================
    # 5. 12号线西延伸 — l0028 (segs 31..36, 七莘路 s32 -> 洞泾 s38)
    # 2025.12: 明挖9/17封顶, 盾构3/21贯通; 2026.06: 明挖14/18封顶, 盾构8/21贯通;
    # 2026.07-11: 场七->七莘下行始发(07.22), 沪科2#->科技园双线贯通(08.20/10.16),
    # 沪科1#->沪科2#双线贯通(09.09/11.04), 洞泾2区封底(10.16), 场西->场东下行始发(10.22),
    # 科技园封顶(11.06), 洞泾停车场土建招标(09.11), 轨道/供电招标, 计划2028.06开通
    # =========================================================================
    c12 = {i: st_coord(stops, f"l0028-s{i}") for i in range(32, 39)}
    seg12_q_cd = get_seg(segs, "l0028", 31, c12[32], c12[33])  # 七莘路->场东路
    p12_cq_sh = point_on_polyline(seg12_q_cd, 0.35)            # 场七风井
    seg12_kj_hs = get_seg(segs, "l0028", 34, c12[35], c12[36]) # 科技园->沪松公路
    p12_hk2 = point_on_polyline(seg12_kj_hs, 0.33)             # 沪科2#风井
    p12_hk1 = point_on_polyline(seg12_kj_hs, 0.67)             # 沪科1#风井

    lines.append({
        "id": "line12w",
        "name": "12号线西延伸",
        "shortName": "12号线西延",
        "baseLineId": "l0028",
        "category": "市区地铁",
        "color": "#007B61",
        "investment": "160.24亿元",
        "lengthKm": 17.27,
        "speedKmh": 100,
        "trainSpec": "6A-100（原18列中12列转配11号线，本线6列，长客阿尔斯通）",
        "expectedOpen": {"2025-12": "2027.12", "2026-06": "2027.12", "2026-11": "2028.06"},
        "latestMilestone": "科技园站封顶(2026.11.06)，沪科1#↔2#及2#↔科技园双线贯通，洞泾停车场/轨道/供电招标，客流预测公告计划2028.06开通",
        "wikiSummary": "维基百科记录：12号线西延伸自七莘路站向西延伸至松江洞泾站（换乘9号线），全长17.27公里，全地下敷设，设6座新车站与洞泾停车场。",
        "stations": [
            make_station("l12w-st1", "七莘路（既有接轨）", c12[32], "underground", S("operating", "operating", "operating", "既有12号线西端终点站"), "既有"),
            make_station("l12w-sh1", "场七风井", p12_cq_sh, "shaft", S("capped", "capped", "capped", "主体封顶"), "6标 中铁七局"),
            make_station("l12w-st2", "场东路", c12[33], "underground", S("excavation", "capped", "capped", "2026上半年封顶"), "5标 上海基础"),
            make_station("l12w-st3", "场西路", c12[34], "underground", S("capped", "capped", "capped", "已封顶"), "5标 上海基础"),
            make_station("l12w-st4", "科技园（千帆路）", c12[35], "underground", S("enclosure", "backfill", "capped", "2区2026.07封底，2026.11.06主体结构全封顶"), "4标 上海基础"),
            make_station("l12w-sh2", "沪科2#风井", p12_hk2, "shaft", S("capped", "capped", "capped", "2025.07封顶"), "3标 中交隧道"),
            make_station("l12w-sh3", "沪科1#风井", p12_hk1, "shaft", S("capped", "capped", "capped", "2025.07封顶"), "3标 中交隧道"),
            make_station("l12w-st5", "沪松公路（同乐路）", c12[36], "underground", S("capped", "capped", "capped", "2024.11封顶"), "3标 中交隧道"),
            make_station("l12w-st6", "刘五公路", c12[37], "underground", S("capped", "capped", "capped", "2024.11封顶"), "2标 中铁上海局"),
            make_station("l12w-st7", "洞泾", c12[38], "underground", S("enclosure", "excavation", "backfill", "1/3a/3b区封顶/回筑，2区2026.07开挖、10.16基坑封底"), "1标 上海隧道"),
        ],
        "intervals": [
            make_interval("l12w-iv1a", "七莘路—场七风井", "七莘路", "场七风井", slice_polyline(seg12_q_cd, 0.0, 0.35), T("twin", "not_started", "not_started", "shaft_ready", "not_started", "boring", "boring", "6标 中铁七局", "2026.07.22场七→七莘下行始发")),
            make_interval("l12w-iv1b", "场七风井—场东路", "场七风井", "场东路", slice_polyline(seg12_q_cd, 0.35, 1.0), T("twin", "boring", "boring", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "6标 中铁七局", "泰龙35#/36#，2026.04/06双线贯通")),
            make_interval("l12w-iv2", "场东路—场西路", "场东路", "场西路", get_seg(segs, "l0028", 32, c12[33], c12[34]), T("twin", "not_started", "not_started", "shaft_ready", "not_started", "boring", "boring", "5标 上海基础", "2026.06上行始发，2026.10.22下行盾构始发")),
            make_interval("l12w-iv3", "场西路—科技园", "场西路", "科技园", get_seg(segs, "l0028", 33, c12[34], c12[35]), T("twin", "boring", "boring", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "4标 上海基础", "2026.03/04双线贯通")),
            make_interval("l12w-iv4a", "科技园—沪科2#风井", "科技园", "沪科2#风井", slice_polyline(seg12_kj_hs, 0.0, 0.33), T("twin", "shaft_ready", "boring", "boring", "boring", "breakthrough", "breakthrough", "3/4标", "2026.08.20上行贯通、10.16双线贯通")),
            make_interval("l12w-iv4b", "沪科2#风井—沪科1#风井", "沪科2#风井", "沪科1#风井", slice_polyline(seg12_kj_hs, 0.33, 0.67), T("twin", "not_started", "shaft_ready", "boring", "boring", "breakthrough", "breakthrough", "3标 中交隧道", "2026.09.09上行贯通、11.04双线贯通")),
            make_interval("l12w-iv4c", "沪科1#风井—沪松公路", "沪科1#风井", "沪松公路", slice_polyline(seg12_kj_hs, 0.67, 1.0), T("twin", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "3标 中交隧道", "2025.09/10双线贯通")),
            make_interval("l12w-iv5", "沪松公路—刘五公路", "沪松公路", "刘五公路", get_seg(segs, "l0028", 35, c12[36], c12[37]), T("twin", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "2标 中铁上海局", "洞泾1/2号，2025.07/08双线贯通")),
            make_interval("l12w-iv6", "刘五公路—洞泾", "刘五公路", "洞泾", get_seg(segs, "l0028", 36, c12[37], c12[38]), T("twin", "not_started", "not_started", "boring", "boring", "boring", "boring", "1/2标", "2026.05/07.05双线盾构始发掘进中")),
        ],
    })

    # =========================================================================
    # 6. 15号线南延伸 — l0013 (segs 29..33, 紫竹高新区 s26 -> 望园路 s25)
    # 2025.12: 0贯通/3下井; 2026.06: 3贯通/3掘进/1下井;
    # 2026.07.29 西闸公路->紫光路双线贯通; 08.06 轨道施工招标;
    # 2026.09.29/11.04 紫光路->紫竹高新区双线始发; 2026.11.27 计划2028.06开通
    # =========================================================================
    c15_zz = st_coord(stops, "l0013-s26")  # 紫竹高新区
    c15_zg = st_coord(stops, "l0013-s18")  # 紫光路(兰香湖南路)
    c15_xz = st_coord(stops, "l0013-s19")  # 西闸公路(预留)
    c15_hc = st_coord(stops, "l0013-s20")  # 环城北路(汇丰北路)
    c15_df = st_coord(stops, "l0013-s21")  # 东方美谷大道
    c15_wy = st_coord(stops, "l0013-s25")  # 望园路
    seg15_xz_hc = get_seg(segs, "l0013", 31, c15_xz, c15_hc)
    p15_jz = point_on_polyline(seg15_xz_hc, 0.45)  # 金庄公路风井

    lines.append({
        "id": "line15s",
        "name": "15号线南延伸",
        "shortName": "15号线南延",
        "baseLineId": "l0013",
        "category": "市区地铁",
        "color": "#BCA887",
        "investment": "106.04亿元",
        "lengthKm": 10.26,
        "speedKmh": 80,
        "trainSpec": "6A-80 全自动（12列，长客中标，JCY披露购车减半）",
        "expectedOpen": {"2025-12": "2027.12", "2026-06": "2027.12", "2026-11": "2028.06"},
        "latestMilestone": "西闸→紫光双线贯通(2026.07)，紫光→紫竹双线盾构始发(2026.09/11)，轨道施工招标，计划2028.06开通",
        "wikiSummary": "维基百科记录：15号线南延伸起自紫竹高新区站南延过黄浦江至奉贤望园路站（换乘5号线），全长约10.26公里，设4座新车站及1座预留站（西闸公路站）与环城北路停车场。",
        "stations": [
            make_station("l15s-st1", "紫竹高新区（既有接轨）", c15_zz, "underground", S("operating", "operating", "operating", "既有15号线南端终点"), "既有"),
            make_station("l15s-st2", "紫光路（兰香湖南路）", c15_zg, "underground", S("backfill", "capped", "capped", "2026.02主体结构封顶；2026.09 2A/3号口公示"), "1标 上海隧道"),
            make_station("l15s-st3", "西闸公路（预留站）", c15_xz, "reserved", S("capped", "capped", "capped", "主体结构已封顶；2026.08明确预留站开通工作原则"), "2标 宏润建设"),
            make_station("l15s-sh1", "金庄公路风井", p15_jz, "shaft", S("excavation", "capped", "capped", "2026上半年封顶"), "2标 宏润建设"),
            make_station("l15s-st4", "环城北路（汇丰北路）", c15_hc, "underground", S("excavation", "excavation", "backfill", "2区2026.07.06封顶，1区开挖转回筑；2026.09附属公示"), "3标 铁建大桥局"),
            make_station("l15s-st5", "东方美谷大道", c15_df, "underground", S("excavation", "capped", "capped", "2026.05.31主体结构封顶"), "4标 中铁三局"),
            make_station("l15s-st6", "望园路", c15_wy, "underground", S("enclosure", "backfill", "backfill", "C/E区2026.06封底，A/B区围护转开挖；装饰安装3标招标"), "5标 腾达建设"),
        ],
        "intervals": [
            make_interval("l15s-iv1", "紫竹高新区—紫光路", "紫竹高新区", "紫光路", get_seg(segs, "l0013", 29, c15_zz, c15_zg), T("twin", "not_started", "not_started", "not_started", "not_started", "boring", "boring", "1标 上海隧道", "2026.09.29上行始发，2026.11.04双线全部始发")),
            make_interval("l15s-iv2", "紫光路—西闸公路（越黄浦江）", "紫光路", "西闸公路", get_seg(segs, "l0013", 30, c15_zg, c15_xz), T("twin", "shaft_ready", "shaft_ready", "breakthrough", "boring", "breakthrough", "breakthrough", "1/2标", "2026.06上行贯通，2026.07.29双线贯通")),
            make_interval("l15s-iv3a", "西闸公路—金庄公路风井", "西闸公路", "金庄公路风井", slice_polyline(seg15_xz_hc, 0.0, 0.45), T("twin", "shaft_ready", "not_started", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "2标 宏润建设", "2026.05/06双线贯通")),
            make_interval("l15s-iv3b", "金庄公路风井—环城北路", "金庄公路风井", "环城北路", slice_polyline(seg15_xz_hc, 0.45, 1.0), T("twin", "not_started", "not_started", "not_started", "shaft_ready", "boring", "boring", "2/3标", "2026.06始发推进")),
            make_interval("l15s-iv4", "环城北路—东方美谷大道", "环城北路", "东方美谷大道", get_seg(segs, "l0013", 32, c15_hc, c15_df), T("twin", "not_started", "not_started", "boring", "not_started", "boring", "boring", "4标 中铁三局", "SMSC72# 2026.06始发")),
            make_interval("l15s-iv5", "东方美谷大道—望园路", "东方美谷大道", "望园路", get_seg(segs, "l0013", 33, c15_df, c15_wy), T("twin", "not_started", "not_started", "not_started", "not_started", "shaft_ready", "not_started", "5标 腾达建设", "待望园路站端头井封底后双线始发")),
        ],
    })

    # =========================================================================
    # 7. 23号线一期 — l0038 (segs 0..20, 上海体育场 s01 -> 闵行开发区 s22)
    # 2025.12: 明挖25/39封顶, 盾构9/44贯通; 2026.06: 明挖31/38封顶, 盾构15/44贯通;
    # 2026.07-11: 沪金->紫竹双线始发(07.26), 江川东->紫竹双线贯通(08.13), 龙瑞路/金平1区封顶(08.17),
    # 吴泾北->放鹤路双线贯通(09.28), 龙漕路封顶(09.29), 铺轨启动(10.05), 闵开发->文井路双线贯通(10.12),
    # 金平->东川下行始发(10.16), 龙启->植物园双线贯通(11.04), 徐浦->龙瑞上行贯通(11.13),
    # 龙启->龙漕上行始发(11.20); 计划2028.06开通
    # =========================================================================
    l23_order = [
        ("l0038-s01", "上海体育场", "14标 上海机施", S("capped", "capped", "capped", "2024.07封顶；2026.11 2号口公示")),
        ("l0038-s02", "龙漕路", "13/14标", S("excavation", "backfill", "capped", "2026.09.29主体结构封顶")),
        ("l0038-s03", "龙启路", "13标 上海隧道", S("backfill", "capped", "capped", "2026.01封顶")),
        ("l0038-s04", "上海植物园", "12标 城建市政", S("excavation", "excavation", "backfill", "3区2025.11封顶，2区开挖回筑中")),
        ("l0038-s05", "龙瑞路（龙吴路）", "12标 城建市政", S("excavation", "backfill", "capped", "2026.08.17主体结构封顶")),
        ("l0038-s06", "徐浦大桥", "11标 上海路桥", S("capped", "capped", "capped", "主体结构已封顶")),
        ("l0038-s07", "华泾路", "11标 上海路桥", S("excavation", "capped", "capped", "2026上半年封顶")),
        ("l0038-s08", "景联路", "10标 中铁五局", S("capped", "capped", "capped", "2024.04封顶")),
        ("l0038-s09", "龙吴路（规划吴泾北）", "9标 中铁十九局", S("capped", "capped", "capped", "2025.05封顶")),
        ("l0038-s10", "澄江路", "9标 中铁十九局", S("capped", "capped", "capped", "主体封顶，接轨澄江路车辆段")),
        ("l0038-s11", "墨江路", "8标 中铁二局", S("capped", "capped", "capped", "南北区全面封顶")),
        ("l0038-s12", "吴泾北（规划北吴路）", "8标 中铁二局", S("capped", "capped", "capped", "2025.10封顶")),
        ("l0038-s13", "放鹤路（规划吴泾）", "7标 中交一公局", S("capped", "capped", "capped", "2025.09封顶")),
        ("l0038-s14", "紫龙路", "7标 中交一公局", S("capped", "capped", "capped", "2025.08封顶")),
        ("l0038-s15", "江川东路（华东师大）", "6标 中铁十四局", S("capped", "capped", "capped", "2023.12封顶")),
        ("l0038-s16", "紫竹高新区", "5/6标", S("excavation", "capped", "capped", "2026上半年封顶")),
        ("l0038-s17", "沪金高速（交大紫竹路）", "5标 铁建大桥局", S("capped", "capped", "capped", "2025.09封顶")),
        ("l0038-s18", "东川路", "4标 城建市政", S("capped", "capped", "capped", "2025.09封顶；2026.10换乘通道上盖控规公示")),
        ("l0038-s19", "金平路", "3标 中铁十一局", S("excavation", "backfill", "backfill", "3区2026.05封顶，1区2026.08.17封顶，2区回筑中")),
        ("l0038-s20", "华宁路", "2标 上海机施", S("capped", "capped", "capped", "2025.01封顶")),
        ("l0038-s21", "文井路", "1/2标", S("capped", "capped", "capped", "主体结构已封顶")),
        ("l0038-s22", "闵行开发区", "1标 上海基础", S("enclosure", "excavation", "backfill", "东区2025.11封顶，西区开挖回筑中")),
    ]
    # 21 intervals (0..20)
    l23_iv_specs = [
        T("twin", "not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "14标", "待龙漕路站提供接收/始发条件"),
        T("twin", "not_started", "not_started", "not_started", "not_started", "boring", "not_started", "13标", "2026.11.20龙启路→龙漕路上行盾构始发"),
        T("twin", "not_started", "not_started", "boring", "boring", "breakthrough", "breakthrough", "13标", "2026.04/05始发，2026.11.04双线贯通"),
        T("twin", "not_started", "not_started", "not_started", "not_started", "shaft_ready", "not_started", "12标", "植物园~龙瑞路盾构筹备"),
        T("twin", "not_started", "not_started", "shaft_ready", "not_started", "breakthrough", "boring", "11/12标", "2026.06始发，2026.11.13徐浦大桥→龙瑞路上行贯通"),
        T("twin", "shaft_ready", "shaft_ready", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "11标", "2026上半年双线贯通"),
        T("twin", "not_started", "not_started", "boring", "boring", "boring", "boring", "10/11标", "2026.03/04双线盾构始发掘进中"),
        T("twin", "boring", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "10标", "2025.12/2026.01双线贯通"),
        T("twin", "not_started", "not_started", "shaft_ready", "shaft_ready", "boring", "boring", "9标", "澄江路~龙吴路盾构掘进中"),
        T("twin", "boring", "breakthrough", "breakthrough", "breakthrough", "track_laid", "track_laid", "8/9标", "2026.10.05全线铺轨施工由澄江路基地启动"),
        T("twin", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "track_laid", "track_laid", "8标", "2025.11双线贯通"),
        T("twin", "boring", "shaft_ready", "boring", "boring", "breakthrough", "breakthrough", "7/8标", "2026.07.31下行贯通、09.28双线贯通"),
        T("twin", "shaft_ready", "shaft_ready", "boring", "boring", "boring", "boring", "7标", "紫龙路~放鹤路双线掘进中"),
        T("twin", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "6/7标", "沪闵1/2号2024年双线贯通"),
        T("twin", "boring", "not_started", "breakthrough", "boring", "breakthrough", "breakthrough", "6标", "2026.08.13江川东路→紫竹高新区双线贯通"),
        T("twin", "not_started", "not_started", "shaft_ready", "shaft_ready", "boring", "boring", "5标", "2026.07.26沪金高速→紫竹高新区双线始发"),
        T("twin", "boring", "boring", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "4/5标", "2025.12/2026.06双线贯通"),
        T("twin", "not_started", "not_started", "not_started", "not_started", "not_started", "boring", "3/4标", "2026.10.16金平路→东川路下行盾构始发"),
        T("twin", "not_started", "not_started", "not_started", "shaft_ready", "boring", "boring", "2/3标", "铁建12301#掘进中"),
        T("twin", "shaft_ready", "not_started", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "2标", "2026.04/06双线贯通"),
        T("twin", "shaft_ready", "shaft_ready", "boring", "boring", "breakthrough", "breakthrough", "1标", "2026.10.12闵行开发区→文井路双线贯通"),
    ]
    l23_stations = [make_station(f"l23-st{i+1}", name, st_coord(stops, sid), "underground", st_obj, bid) for i, (sid, name, bid, st_obj) in enumerate(l23_order)]
    l23_intervals = []
    for i in range(len(l23_order) - 1):
        ca, cb = st_coord(stops, l23_order[i][0]), st_coord(stops, l23_order[i + 1][0])
        coords = get_seg(segs, "l0038", i, ca, cb)
        l23_intervals.append(make_interval(f"l23-iv{i+1}", f"{l23_order[i][1]}—{l23_order[i+1][1]}", l23_order[i][1], l23_order[i+1][1], coords, l23_iv_specs[i]))

    lines.append({
        "id": "line23",
        "name": "23号线一期",
        "shortName": "23号线",
        "baseLineId": "l0038",
        "category": "市区地铁",
        "color": "#B0D478",
        "investment": "336.99亿元",
        "lengthKm": 28.6,
        "speedKmh": 80,
        "trainSpec": "6A-80 全自动（42列，上海长客/时代，预计2026.12首列交付）",
        "expectedOpen": {"2025-12": "2027.12", "2026-06": "2027.12", "2026-11": "2028.06"},
        "latestMilestone": "2026.10.05铺轨施工启动；龙漕路/龙瑞路封顶，闵行开发区~文井路、吴泾北~放鹤路、龙启~植物园等双线贯通；计划2028.06开通",
        "wikiSummary": "维基百科记录：23号线一期起自闵行开发区站至上海体育场站，全长约28.6公里，全地下敷设，设22座车站及澄江路车辆段（与19号线共址）。",
        "stations": l23_stations,
        "intervals": l23_intervals,
    })

    # =========================================================================
    # 8. 市域嘉闵线（含北延伸）— l0056 (主线 s07 城北路 -> s21 银都路, seg 7..20; 北延伸 s01 太仓 -> s07 城北路, seg 1..6)
    # 2025.12: 明挖58/82, 盾构10/34; 2026.06: 明挖59/82, 盾构13/34;
    # 2026.08.03 嘉戬->新成路双线贯通; 09.23 马东动走线右线始发; 09.30 沪星路二阶段导改;
    # 10.15 七宝站基坑开挖; 11.04 轨道招标(预计2028~2029开通); 11.19 嘉闵北延伸土建1标中标即将开工
    # =========================================================================
    jm_main = [
        ("l0056-s07", "城北路（嘉定北）", "JMSG-1标 上海建工", S("capped", "capped", "capped", "3区2025.09全封顶")),
        ("l0056-s08", "新成路", "JMSG-3标 中建八局", S("capped", "capped", "capped", "2026.01封顶")),
        ("l0056-s09", "嘉戬公路（叶城路）", "JMSG-3标 中建八局", S("capped", "capped", "capped", "2024.12封顶")),
        ("l0056-s10", "丰茂路（嘉定新城东）", "JMSG-7标 中铁十五局", S("excavation", "backfill", "backfill", "1阶段封顶、2区封底，接轨马东动车所")),
        ("l0056-s11", "南翔", "JMSG-9标 中铁十九局", S("site_prep", "enclosure", "excavation", "北区2025.09封顶，南区地墙转开挖；2026.10 3号口调整公示")),
        ("l0056-s12", "乐秀路", "JMSG-11标 城建市政", S("capped", "capped", "capped", "2025.04封顶")),
        ("l0056-s13", "金运路", "JMSG-12标 中铁七局", S("enclosure", "backfill", "backfill", "2/4区封顶，3区开挖回筑")),
        ("l0056-s14", "天山路（北翟路）", "JMSG-13标 上海路桥", S("capped", "capped", "capped", "2024.11封顶")),
        ("l0056-s15", "虹桥（枢纽站内改造）", "虹桥枢纽 中铁十二局", S("capped", "capped", "capped", "站内改造主体完工，与示范区线四线明挖衔接")),
        ("l0056-s16", "迎宾三路（申滨南路）", "JMSG-15标 中铁十一局", S("capped", "capped", "capped", "2024.05封顶")),
        ("l0056-s17", "沪星路（七宝北）", "JMSG-16标 上海建工", S("enclosure", "enclosure", "excavation", "2026.09.30完成二阶段导改，1区回筑、2/3区推进")),
        ("l0056-s18", "七宝", "JMSG-16标 上海建工", S("enclosure", "enclosure", "excavation", "2026.10.15七宝站正式基坑开挖")),
        ("l0056-s19", "七莘路", "JMSG-17标 中铁一局", S("excavation", "backfill", "capped", "1/2/4区封顶，3区回筑收尾")),
        ("l0056-s20", "莘建路（莘建东路）", "JMSG-18标 中铁隧道局", S("capped", "capped", "capped", "2025.11封顶")),
        ("l0056-s21", "银都路", "JMSG-20标 中铁四局", S("backfill", "capped", "capped", "2026.01全线封顶")),
    ]
    jm_north = [
        ("l0056-s01", "太仓（苏锡常衔接）", "北延伸", S("unstarted", "unstarted", "site_prep", "嘉闵线北延伸江苏段衔接")),
        ("l0056-s02", "白云渡路", "北延伸", S("unstarted", "unstarted", "site_prep", "苏锡常先导段/北延伸")),
        ("l0056-s03", "十八港路", "北延伸", S("unstarted", "unstarted", "site_prep", "北延伸前期已批复")),
        ("l0056-s04", "北和公路", "北延伸", S("unstarted", "unstarted", "site_prep", "2026.07环评批复")),
        ("l0056-s05", "宝钱公路", "北延伸", S("unstarted", "unstarted", "site_prep", "2026.07环评批复")),
        ("l0056-s06", "汇旺东路", "北延伸1标", S("unstarted", "unstarted", "site_prep", "2026.11.19土建1标中标(上海隧道)即将开工")),
    ]
    jm_all_st = jm_north + jm_main
    # Note l0056 stopIndex: s01=1..s09=9, s10=11, s11=12..s21=22
    # Wait: let's look up actual segIndex between consecutive stations by matching coords!
    jm_stations = []
    for i, (sid, name, bid, st_obj) in enumerate(jm_all_st):
        stype = "elevated" if name.startswith("虹桥") else "underground"
        jm_stations.append(make_station(f"jm-st{i+1}", name, st_coord(stops, sid), stype, st_obj, bid))

    # Build Jammin intervals by collecting actual l0056 segs between stop indices
    jm_seg_ranges = [
        (1, 2), (2, 3), (3, 4), (4, 5), (5, 6), (6, 7),  # north ext
        (7, 8), (8, 9), (9, 11), (11, 12), (12, 13), (13, 14), (14, 15),
        (15, 16), (16, 17), (17, 18), (18, 19), (19, 20), (20, 21), (21, 22),
    ]
    jm_iv_specs = [
        # 6 north ext
        T("twin", "not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "北延伸", "环评2026.07批复，即将开工"),
        T("twin", "not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "北延伸", "环评2026.07批复"),
        T("twin", "not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "北延伸", "环评2026.07批复"),
        T("twin", "not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "北延伸", "环评2026.07批复"),
        T("twin", "not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "北延伸1标", "2026.11.19上海隧道中标，工期1097天"),
        T("twin", "not_started", "not_started", "not_started", "not_started", "shaft_ready", "shaft_ready", "北延伸1标", "城北路~汇旺东路两段盾构区间2026.11中标"),
        # 14 main line
        T("twin", "boring", "boring", "breakthrough", "boring", "breakthrough", "breakthrough", "JMSG-2标", "定安一/二号，双线贯通"),
        T("twin", "boring", "boring", "breakthrough", "boring", "breakthrough", "breakthrough", "JMSG-4标", "先锋1/2号，2026.08.03嘉戬→新成路双线贯通"),
        T("twin", "boring", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "JMSG-5标", "嘉丰1/2号，2026.06双线贯通"),
        T("twin", "boring", "boring", "boring", "boring", "boring", "boring", "JMSG-8/9标", "经1#风井，奋斗/顺达/骏翔号掘进中"),
        T("twin", "shaft_ready", "breakthrough", "shaft_ready", "breakthrough", "boring", "breakthrough", "JMSG-10标", "经2#风井，建嘉号已贯通、建申号掘进"),
        T("twin", "boring", "boring", "boring", "boring", "boring", "boring", "JMSG-11标", "嘉稳号/SMSC87#掘进中"),
        T("twin", "breakthrough", "boring", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "JMSG-12标", "开拓者1/2号，2026.01双线贯通"),
        T("open_cut", "boring", "boring", "boring", "boring", "breakthrough", "breakthrough", "JMSG-21标/虹桥", "天山路~四线明挖段~虹桥枢纽，地面/明挖过渡"),
        T("twin", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "JMSG-15标", "先锋1/2号，2024.11/2025.03双线贯通"),
        T("twin", "shaft_ready", "shaft_ready", "boring", "boring", "boring", "boring", "JMSG-15/16标", "2026.01左线始发，2026.07右线始发"),
        T("twin", "not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "JMSG-16标", "待七宝/沪星路基坑提供接收始发条件"),
        T("twin", "not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "JMSG-16/17标", "待七宝站基坑封底"),
        T("twin", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "JMSG-18标", "申隧1/2号，2025.12双线贯通"),
        T("twin", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "JMSG-19标", "永安/铁锋号，2025.11双线贯通"),
    ]
    jm_intervals = []
    for i, (s_start, s_end) in enumerate(jm_seg_ranges):
        ca = st_coord(stops, jm_all_st[i][0])
        cb = st_coord(stops, jm_all_st[i + 1][0])
        pls = [segs[("l0056", k)] for k in range(s_start, s_end) if ("l0056", k) in segs]
        coords = orient_coords(concat_polylines(pls), ca, cb)
        jm_intervals.append(make_interval(f"jm-iv{i+1}", f"{jm_all_st[i][1]}—{jm_all_st[i+1][1]}", jm_all_st[i][1], jm_all_st[i+1][1], coords, jm_iv_specs[i]))

    # 江苏太仓段（太仓/白云渡路/十八港路）由独立的「苏锡常城际（太仓先导段）」沿同一 l0056 线型呈现，此处仅保留上海段（北和公路起）避免重复叠画
    jm_stations = jm_stations[3:]
    jm_intervals = jm_intervals[3:]

    lines.append({
        "id": "jiamin",
        "name": "市域嘉闵线（含北延伸）",
        "shortName": "嘉闵线",
        "baseLineId": "l0056",
        "category": "市域铁路",
        "color": "#724A57",
        "investment": "主线346.63亿元",
        "lengthKm": 44.04,
        "speedKmh": 160,
        "trainSpec": "8C-160 市域C型车（26列，长客中标，预计2027首列交付）",
        "expectedOpen": {"2025-12": "2027.12", "2026-06": "2027.12", "2026-11": "2028~2029（北延伸2026年底开工）"},
        "latestMilestone": "嘉戬→新成路双线贯通(2026.08)，七宝站基坑开挖(10.15)，主线轨道施工招标(11.04)，北延伸土建1标中标(11.19)",
        "wikiSummary": "维基百科记录：上海市域嘉闵线全长44.04公里（地下41.36km、地面2.68km），设计时速160km/h，设15座车站及马东动车所、申昆路停车场；北延伸经太仓衔接苏锡常城际。",
        "stations": jm_stations,
        "intervals": jm_intervals,
    })

    # =========================================================================
    # 9. 市域示范区线 — l0068(seg 0) + l0067(seg 0..9)
    # 2025.12: 芳乐路封顶, 1#盾构井贯通; 2026.06: 芳虹风井封底, 申平号掘进;
    # 2026.08-11: 徐乐北路桩基完工转上部(09.10), 华青路1区封顶(10.26), 首榀预制梁架设(10.29),
    # 青浦动车所2027.01开工计划(11.06), 青浦新城南->青浦新城右线 & 芳虹->虹桥盾构下井(11.13/26),
    # 装饰安装招标披露预计2029年底开通(11.19)!
    # =========================================================================
    c_sfq_hq = st_coord(stops, "l0068-s01")  # 虹桥
    c_sfq_fl = st_coord(stops, "l0067-s01")  # 芳乐路(前湾公园)
    c_sfq_xl = st_coord(stops, "l0067-s02")  # 徐乐北路(凤溪)
    c_sfq_zz = st_coord(stops, "l0067-s03")  # 赵重公路(重固)
    c_sfq_hq2 = st_coord(stops, "l0067-s04") # 华青路
    c_sfq_qp = st_coord(stops, "l0067-s05")  # 青浦新城
    c_sfq_qpn = st_coord(stops, "l0067-s06") # 青浦新城南
    c_sfq_zj = st_coord(stops, "l0067-s07")  # 朱家角
    c_sfq_xc = st_coord(stops, "l0067-s08")  # 西岑
    c_sfq_sx = st_coord(stops, "l0067-s09")  # 水乡客厅

    seg_sfq_hq_fl = orient_coords(concat_polylines([segs[("l0068", 0)], segs[("l0067", 0)], segs[("l0067", 1)]]), c_sfq_hq, c_sfq_fl)
    p_sfq_fh = point_on_polyline(seg_sfq_hq_fl, 0.50)  # 芳虹风井
    seg_sfq_fl_xl = get_seg(segs, "l0067", 2, c_sfq_fl, c_sfq_xl)
    p_sfq_1sh = point_on_polyline(seg_sfq_fl_xl, 0.55) # 1#盾构井

    lines.append({
        "id": "shifanqu",
        "name": "市域示范区线（沪苏嘉城际上海段）",
        "shortName": "示范区线",
        "baseLineId": "l0067",
        "category": "市域铁路",
        "color": "#6FB16B",
        "investment": "391.15亿元",
        "lengthKm": 52.4,
        "speedKmh": 160,
        "trainSpec": "4C-160 市域C型车（14列，上海长客，预计2027首列交付）",
        "expectedOpen": {"2025-12": "2027.12", "2026-06": "2028.06", "2026-11": "2029.12（装饰安装招标披露）"},
        "latestMilestone": "华青路1区封顶(2026.10.26)、全线首榀架梁(10.29)、青浦新城南→青浦新城右线与芳虹→虹桥盾构下井(11.26)，预计2029年底开通",
        "wikiSummary": "维基百科记录：示范区线起自虹桥主城片区至长三角水乡客厅站，全长约52.4公里，设计时速160km/h，采用高架与地下相结合敷设，设青浦动车运用所。（注：维基仍标2027.12开通，以JCY微博2026.11.19招标公告2029年底为准）",
        "stations": [
            make_station("sfq-st1", "虹桥（枢纽站内改造）", c_sfq_hq, "elevated", S("capped", "capped", "capped", "站内改造完工"), "虹桥枢纽 中铁十二局"),
            make_station("sfq-sh1", "芳虹风井", p_sfq_fh, "shaft", S("excavation", "backfill", "capped", "2026.06基坑封底转封顶"), "SFQSG-17标 上海隧道"),
            make_station("sfq-st2", "芳乐路（前湾公园）", c_sfq_fl, "underground", S("capped", "capped", "capped", "2025.12.06封顶；2026.11装饰安装招标"), "SFQSG-15标 城建市政"),
            make_station("sfq-sh2", "1#盾构井", p_sfq_1sh, "shaft", S("capped", "capped", "capped", "2024.11封顶"), "SFQSG-14标 中铁隧道局"),
            make_station("sfq-st3", "徐乐北路（凤溪）", c_sfq_xl, "elevated", S("site_prep", "site_prep", "excavation", "2026.09.10桩基完工，开始上部结构施工"), "SFQSG-13标 中建八局"),
            make_station("sfq-st4", "赵重公路（重固）", c_sfq_zz, "elevated", S("site_prep", "site_prep", "excavation", "2026.08力争年内封顶推进中"), "SFQSG-12标 城建市政"),
            make_station("sfq-st5", "华青路", c_sfq_hq2, "underground", S("enclosure", "excavation", "capped", "1区2026.09.10封底、10.26主体结构封顶"), "SFQSG-10标 中铁十五局"),
            make_station("sfq-st6", "青浦新城", c_sfq_qp, "underground", S("capped", "capped", "capped", "5区2025.11全封顶"), "SFQSG-1标 上海隧道"),
            make_station("sfq-st7", "青浦新城南", c_sfq_qpn, "elevated", S("unstarted", "unstarted", "site_prep", "2026.08 TOD控规补充公示，随动车所推进"), "SFQSG-7标 中铁二十四局"),
            make_station("sfq-st8", "朱家角", c_sfq_zj, "elevated", S("capped", "capped", "capped", "承轨层2024.11封顶"), "SFQSG-5标 中铁上海局"),
            make_station("sfq-st9", "西岑", c_sfq_xc, "elevated", S("capped", "capped", "capped", "承轨层2024.09封顶"), "SFQSG-4标 中铁十一局"),
            make_station("sfq-st10", "水乡客厅", c_sfq_sx, "underground", S("excavation", "backfill", "capped", "1/3/5/7区封顶，6区回筑收尾"), "SFQSG-2标 上海建工"),
        ],
        "intervals": [
            make_interval("sfq-iv1a", "虹桥—芳虹风井", "虹桥", "芳虹风井", slice_polyline(seg_sfq_hq_fl, 0.0, 0.50), T("single_bore_double", "not_started", "not_started", "not_started", "not_started", "shaft_ready", "shaft_ready", "SFQSG-17/18标", "单洞双线大盾构，2026.11.26芳虹风井→虹桥盾构下井")),
            make_interval("sfq-iv1b", "芳虹风井—芳乐路（单洞双线大盾构）", "芳虹风井", "芳乐路", slice_polyline(seg_sfq_hq_fl, 0.50, 1.0), T("single_bore_double", "boring", "boring", "boring", "boring", "boring", "boring", "SFQSG-16标 中铁十一局", "单洞双线大盾构「申平号」2025.08始发掘进中")),
            make_interval("sfq-iv2a", "芳乐路—1#盾构井（单洞双线大盾构）", "芳乐路", "1#盾构井", slice_polyline(seg_sfq_fl_xl, 0.0, 0.55), T("single_bore_double", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "SFQSG-14标 中铁隧道局", "14m级单洞双线超大盾构「申盾号」，2025.11.07贯通")),
            make_interval("sfq-iv2b", "1#盾构井—徐乐北路（明挖+高架）", "1#盾构井", "徐乐北路", slice_polyline(seg_sfq_fl_xl, 0.55, 1.0), T("open_cut", "shaft_ready", "shaft_ready", "shaft_ready", "shaft_ready", "boring", "boring", "SFQSG-14/13标", "明挖转高架过渡段施工中")),
            make_interval("sfq-iv3", "徐乐北路—赵重公路（高架区间）", "徐乐北路", "赵重公路", get_seg(segs, "l0067", 3, c_sfq_xl, c_sfq_zz), T("elevated", "shaft_ready", "shaft_ready", "shaft_ready", "shaft_ready", "boring", "boring", "SFQSG-12/13标", "高架墩台与连续梁推进")),
            make_interval("sfq-iv4", "赵重公路—华青路（高架转盾构）", "赵重公路", "华青路", get_seg(segs, "l0067", 4, c_sfq_zz, c_sfq_hq2), T("twin", "not_started", "not_started", "not_started", "not_started", "shaft_ready", "shaft_ready", "SFQSG-11标 上海建工", "2026.09.06两台盾构下线，明挖段1区2026.09.10封顶")),
            make_interval("sfq-iv5", "华青路—青浦新城", "华青路", "青浦新城", get_seg(segs, "l0067", 5, c_sfq_hq2, c_sfq_qp), T("twin", "not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "SFQSG-9标 中铁二局", "待华青路站全面封顶后双线盾构始发")),
            make_interval("sfq-iv6", "青浦新城—青浦新城南", "青浦新城", "青浦新城南", get_seg(segs, "l0067", 6, c_sfq_qp, c_sfq_qpn), T("twin", "not_started", "not_started", "not_started", "not_started", "not_started", "shaft_ready", "SFQSG-8标 上海隧道", "2026.11.13/26右线盾构下井，3#盾构井地墙完工")),
            make_interval("sfq-iv7", "青浦新城南—朱家角（高架区间）", "青浦新城南", "朱家角", get_seg(segs, "l0067", 7, c_sfq_qpn, c_sfq_zj), T("elevated", "shaft_ready", "shaft_ready", "shaft_ready", "shaft_ready", "boring", "boring", "SFQSG-6标 中铁四局", "2026.10.29全线首榀预制箱梁架设完成")),
            make_interval("sfq-iv8", "朱家角—西岑（高架区间）", "朱家角", "西岑", get_seg(segs, "l0067", 8, c_sfq_zj, c_sfq_xc), T("elevated", "boring", "boring", "boring", "boring", "boring", "boring", "SFQSG-5/4标", "跨G50、跨拦路港连续梁已合龙，架梁推进")),
            make_interval("sfq-iv9", "西岑—水乡客厅（高架转双线盾构）", "西岑", "水乡客厅", get_seg(segs, "l0067", 9, c_sfq_xc, c_sfq_sx), T("twin", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "breakthrough", "SFQSG-3/2标", "经4#盾构井，建康/建平号2025.06/07双线贯通，跨夏莲圩港拱桥合龙")),
        ],
    })

    # =========================================================================
    # 10. 19号线 — l0034 (segs 2..34, 虹建路 s03 -> 上海宝山站 s39, 34座车站)
    # 预计分段：北段(江杨南路~宝山站)2027.12, 南段(虹建路~世博大道)2028.12, 全线2031.12
    # 2026.07-11: 呼玛路封顶(07.31), 南段首台盾构世博→德州进场(08.04), 铁山路停车场开工(08.14),
    # 一二八→虹湾双线始发(08.24), 铁通→宝山下行始发(08.31), 宝山折返线大盾构下井(09.01),
    # 德州路地墙开工(09.04), 兰岗路封顶(10.09), 江杨南/一二八→呼玛4台盾构全始发(10.15),
    # 联曹路二阶段导改(10.21), 车站北路地墙开工(11.12), 江杨南→泰和下行全线首贯通(11.14)!
    # =========================================================================
    l19_order = [
        ("l0034-s03", "虹建路", "1标 城建市政", S("enclosure", "excavation", "excavation", "S/N区开挖、M区围护")),
        ("l0034-s04", "联曹路", "2标 中交隧道", S("unstarted", "enclosure", "enclosure", "2026.10.21完成二阶段导改")),
        ("l0034-s05", "景洪路（华泾西）", "3标 上海建工二建", S("enclosure", "enclosure", "enclosure", "1区围护、2-5区进场施工")),
        ("l0034-s06", "华泾路", "5标 上海路桥", S("enclosure", "excavation", "backfill", "2区2026封顶、1区开挖回筑")),
        ("l0034-s07", "三林南", "6标 上海机施", S("excavation", "capped", "capped", "Y区代建+N区封顶；2026.10 1/3号口公示")),
        ("l0034-s08", "凌兆新村", "7标 中铁十四局", S("unstarted", "unstarted", "site_prep", "2026.08主变专项规划调整公示")),
        ("l0034-s09", "东方体育中心", "7标 中铁十四局", S("site_prep", "enclosure", "enclosure", "2026.07.20完成一阶段导改，围护施工")),
        ("l0034-s11", "德州路", "8标 城建市政", S("unstarted", "site_prep", "enclosure", "2026.09.04地下连续墙正式开工")),
        ("l0034-s12", "后滩", "世博19.102标 上海基础", S("capped", "capped", "capped", "世博文化公园代建主体已封顶")),
        ("l0034-s15", "世博大道", "世博19.101标 上海隧道", S("capped", "capped", "capped", "世博文化公园代建主体已封顶")),
        ("l0034-s16", "世博（中华艺术宫）", "9标 上海隧道", S("enclosure", "excavation", "excavation", "1区封顶、2区开挖、Y区代建")),
        ("l0034-s17", "华丰路", "10标 上海路桥", S("unstarted", "site_prep", "site_prep", "1-3区已进场围挡")),
        ("l0034-s18", "南码头路", "11B标 上海建工七建", S("unstarted", "unstarted", "unstarted", "前期腾地导改")),
        ("l0034-s19", "塘桥", "11A标 上海隧道", S("unstarted", "unstarted", "site_prep", "地面设施方案已公示")),
        ("l0034-s20", "潍坊路", "11A标 上海隧道", S("unstarted", "unstarted", "unstarted", "中段前期准备")),
        ("l0034-s21", "商城路", "12标 上海隧道", S("unstarted", "unstarted", "unstarted", "中段前期准备")),
        ("l0034-s22", "浦东南路", "12标 上海隧道", S("unstarted", "unstarted", "unstarted", "中段越江前站")),
        ("l0034-s23", "提篮桥", "13标 上海建工一建", S("unstarted", "unstarted", "unstarted", "浦提风井越江北岸")),
        ("l0034-s24", "周家嘴路", "13标 上海建工一建", S("site_prep", "site_prep", "site_prep", "已进场")),
        ("l0034-s25", "海伦路", "15标 上海建工四建", S("enclosure", "enclosure", "enclosure", "A1/A2/B区围护施工")),
        ("l0034-s26", "甜爱路", "16标 上海基础", S("unstarted", "unstarted", "unstarted", "中段前期")),
        ("l0034-s27", "上海外国语大学", "16标 上海基础", S("unstarted", "unstarted", "unstarted", "中段前期")),
        ("l0034-s28", "凉城路", "20号线6标代建", S("unstarted", "unstarted", "unstarted", "与20号线合建")),
        ("l0034-s29", "广灵四路", "17标 中铁上海局", S("unstarted", "unstarted", "unstarted", "前期准备")),
        ("l0034-s30", "车站北路", "17标 中铁上海局", S("enclosure", "enclosure", "enclosure", "2026.11.12主体地下连续墙开工")),
        ("l0034-s31", "虹湾路", "18标 中铁二局", S("enclosure", "enclosure", "excavation", "A/B区地墙完工转开挖")),
        ("l0034-s32", "一二八纪念路", "19标 中铁四局", S("excavation", "excavation", "backfill", "3区封顶、1区进场、2区围护转开挖；2026.09附属公示")),
        ("l0034-s33", "呼玛路（呼玛东路）", "20标 中铁十九局", S("excavation", "backfill", "capped", "2026.07.31主体结构封顶；2026.11附属公示")),
        ("l0034-s34", "江杨南路", "18号线二期4标代建", S("capped", "capped", "capped", "18号线二期同步代建已封顶")),
        ("l0034-s35", "泰和路", "21标 宏润建设", S("excavation", "backfill", "capped", "回筑收尾封顶；2026.09附属公示")),
        ("l0034-s36", "兰岗路", "22标 上海机施", S("enclosure", "excavation", "capped", "2026.10.09主体结构封顶，接轨铁山路停车场")),
        ("l0034-s37", "铁山路", "23标 中铁四局", S("site_prep", "excavation", "backfill", "A/B/C区开挖回筑；2026.11 1/3/4号口公示")),
        ("l0034-s38", "铁通路", "23标 中铁四局", S("excavation", "capped", "capped", "2026.04封顶；2026.11附属公示")),
        ("l0034-s39", "上海宝山站", "沪渝蓉高铁BSZF-2标", S("excavation", "backfill", "capped", "2026.11.03宝山站2标混凝土主体结构封顶；折返线大盾构下井")),
    ]
    l19_stations = [make_station(f"l19-st{i+1}", name, st_coord(stops, sid), "underground", st_obj, bid) for i, (sid, name, bid, st_obj) in enumerate(l19_order)]

    l19_intervals = []
    for i in range(len(l19_order) - 1):
        ca, cb = st_coord(stops, l19_order[i][0]), st_coord(stops, l19_order[i + 1][0])
        coords = get_seg(segs, "l0034", i + 2, ca, cb)  # seg[2] is s03->s04 ... seg[34] is s38->s39
        na, nb = l19_order[i][1], l19_order[i + 1][1]
        if na == "江杨南路" and nb == "泰和路":
            t_obj = T("twin", "not_started", "not_started", "boring", "boring", "boring", "breakthrough", "21标 宏润建设", "2026.11.14下行线贯通——19号线全线首个贯通盾构区间！")
        elif na == "泰和路" and nb == "兰岗路":
            t_obj = T("twin", "not_started", "not_started", "boring", "boring", "boring", "boring", "21/22标", "2026.06双线始发掘进中")
        elif na == "呼玛路（呼玛东路）" and nb == "江杨南路":
            t_obj = T("twin", "not_started", "not_started", "shaft_ready", "not_started", "boring", "boring", "20标 中铁十九局", "2026.10.07/15上下行双线全部始发")
        elif na == "一二八纪念路" and nb == "呼玛路（呼玛东路）":
            t_obj = T("twin", "not_started", "not_started", "shaft_ready", "shaft_ready", "boring", "boring", "19/20标", "2026.10.15呼玛路4台盾构全部始发")
        elif na == "虹湾路" and nb == "一二八纪念路":
            t_obj = T("twin", "not_started", "not_started", "not_started", "boring", "boring", "boring", "18/19标", "2026.07.02下行始发，2026.08.24双线全部始发")
        elif na == "铁通路" and nb == "上海宝山站":
            t_obj = T("twin", "not_started", "not_started", "shaft_ready", "shaft_ready", "shaft_ready", "boring", "23标 中铁四局", "2026.08.31铁通路→宝山站下行盾构始发")
        elif na == "德州路" and nb == "后滩":
            t_obj = T("twin", "not_started", "not_started", "not_started", "not_started", "shaft_ready", "not_started", "8/9标", "2026.08.04南段首台盾构(世博→德州路)进场")
        elif na == "浦东南路" and nb == "提篮桥":
            t_obj = T("twin", "not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "12/13标", "黄浦江越江段，设浦提风井")
        else:
            t_obj = T("twin", "not_started", "not_started", "not_started", "not_started", "not_started", "not_started", l19_order[i][2], "土建前期/等待始发条件")
        l19_intervals.append(make_interval(f"l19-iv{i+1}", f"{na}—{nb}", na, nb, coords, t_obj))

    lines.append({
        "id": "line19",
        "name": "19号线",
        "shortName": "19号线",
        "baseLineId": "l0034",
        "category": "市区地铁",
        "color": "#F5AB78",
        "investment": "663.68亿元",
        "lengthKm": 46.17,
        "speedKmh": 80,
        "trainSpec": "6A-80（第一批41列株机/时代中标，预计2027.04首列；剩余35列待招）",
        "expectedOpen": {"2025-12": "北2027.12/南2028.12/全2031.12", "2026-06": "北2027.12/南2028.12/全2031.12", "2026-11": "北2027.12/南2028.12/全2031.12"},
        "latestMilestone": "2026.11.14江杨南路→泰和路下行全线首个区间贯通！呼玛路/兰岗路封顶，铁山路停车场开工，车站北路/德州路地墙开工",
        "wikiSummary": "维基百科记录：19号线是贯穿上海南北的核心大动脉，南起闵行虹建路站、北至上海宝山站，全长约46.17公里，设34座地下车站及澄江路车辆段、铁山路停车场，分段开通。",
        "stations": l19_stations,
        "intervals": l19_intervals,
    })

    # =========================================================================
    # 11. 20号线一期及东延伸 — l0035 (segs 2..22, 金昌路 s03 -> 新园路 s24, 22座车站)
    # 2025.12: 上海马戏城封顶(12.03), 彭越浦路回筑; 2026.06: 彭越浦路封顶(06), 三门路地墙开工(07);
    # 2026.07.20 浦东北路地墙开工; 2026.08.18 全线首台盾构始发(大宁公园→上海马戏城上行「申安一号」);
    # 2026.11.11 综合联调招标披露：西段/东段2030年底、中段(虹口)2032年底; 2026.11.15 国和路地墙开工
    # =========================================================================
    l20_order = [
        ("l0035-s03", "金昌路（交通路）", "1标 中铁二局", S("excavation", "excavation", "backfill", "A-I区开挖回筑中")),
        ("l0035-s04", "上海西站", "2标 上海建工二建", S("excavation", "excavation", "backfill", "B1-B9区开挖，Y区代建，接轨真如停车场")),
        ("l0035-s05", "广泉路（真华路）", "3标 中铁十四局", S("site_prep", "enclosure", "enclosure", "2026.03地墙开工；2026.09完成新一阶段导改")),
        ("l0035-s06", "新村路", "3标 中铁十四局", S("site_prep", "site_prep", "enclosure", "2026.09完成新一阶段导改，转入围护")),
        ("l0035-s08", "平利路", "4标 上海隧道", S("enclosure", "enclosure", "excavation", "D/E区围护，采用UBIT管幕暗挖法")),
        ("l0035-s09", "大宁公园（原彭越浦路）", "5标 中铁十九局", S("backfill", "capped", "capped", "2026.06主体封顶，2026.08全线首台盾构由此始发")),
        ("l0035-s10", "上海马戏城", "5标 中铁十九局", S("capped", "capped", "capped", "2025.12.03全线首座车站封顶")),
        ("l0035-s11", "凉城路", "6标 上海基础", S("unstarted", "unstarted", "unstarted", "中段(虹口)预计2032年底开通")),
        ("l0035-s12", "广灵二路", "7标 上海建工五建", S("unstarted", "unstarted", "unstarted", "中段(虹口)预计2032年底开通")),
        ("l0035-s13", "车站南路", "7标 上海建工五建", S("unstarted", "unstarted", "unstarted", "2026.08煤气包地块上盖TOD控规公示")),
        ("l0035-s14", "万安路", "8标 中铁一局", S("unstarted", "unstarted", "unstarted", "中段(虹口)预计2032年底开通")),
        ("l0035-s15", "江湾镇", "10标 上海路桥", S("unstarted", "unstarted", "site_prep", "东段起点，预计2030年底开通")),
        ("l0035-s16", "上海财经大学", "9标 上海建工一建", S("unstarted", "unstarted", "site_prep", "东段前期进场")),
        ("l0035-s17", "三门路", "10标 上海路桥", S("unstarted", "enclosure", "enclosure", "2026.07地下连续墙开工")),
        ("l0035-s18", "国和路（上海体育大学）", "11标 中铁五局", S("unstarted", "site_prep", "enclosure", "2026.11.15地下连续墙开工")),
        ("l0035-s19", "嫩江路", "11标 中铁五局", S("unstarted", "site_prep", "site_prep", "已进场")),
        ("l0035-s20", "共青森林公园", "12标 上海隧道", S("unstarted", "site_prep", "site_prep", "UBIT管幕暗挖法，已进场；2026.09共浦风井调整公示")),
        ("l0035-s21", "浦东北路", "13标 中铁十一局", S("site_prep", "site_prep", "enclosure", "2026.07.20地下连续墙开工")),
        ("l0035-s22", "张杨北路", "13标 中铁十一局", S("enclosure", "excavation", "excavation", "2025.09地墙开工，2026转入基坑开挖")),
        ("l0035-s23", "杨高北路（台南西路）", "14标 上海基础", S("unstarted", "unstarted", "site_prep", "东延伸段")),
        ("l0035-s24", "新园路（北新园路）", "14标 上海基础", S("site_prep", "site_prep", "enclosure", "1-3区进场推进，东接华东路车辆段")),
    ]
    l20_stations = [make_station(f"l20-st{i+1}", name, st_coord(stops, sid), "underground", st_obj, bid) for i, (sid, name, bid, st_obj) in enumerate(l20_order)]
    l20_intervals = []
    for i in range(len(l20_order) - 1):
        ca, cb = st_coord(stops, l20_order[i][0]), st_coord(stops, l20_order[i + 1][0])
        coords = get_seg(segs, "l0035", i + 2, ca, cb)
        na, nb = l20_order[i][1], l20_order[i + 1][1]
        if na.startswith("大宁公园") and nb == "上海马戏城":
            t_obj = T("twin", "not_started", "not_started", "not_started", "not_started", "boring", "not_started", "5标 中铁十九局", "2026.08.18全线首台盾构「申安一号」上行始发，预计2027春节前贯通！")
        else:
            t_obj = T("twin", "not_started", "not_started", "not_started", "not_started", "not_started", "not_started", l20_order[i][2], "待两端车站提供盾构始发条件")
        l20_intervals.append(make_interval(f"l20-iv{i+1}", f"{na}—{nb}", na, nb, coords, t_obj))

    lines.append({
        "id": "line20",
        "name": "20号线一期及东延伸",
        "shortName": "20号线",
        "baseLineId": "l0035",
        "category": "市区地铁",
        "color": "#009F65",
        "investment": "西段201.04亿 + 东段东延308.26亿",
        "lengthKm": 28.4,
        "speedKmh": 80,
        "trainSpec": "6A-80（西段先期规划12列，尚未招标）",
        "expectedOpen": {"2025-12": "2030.12", "2026-06": "2030.12", "2026-11": "西/东段2030年底 / 中段(虹口)2032年底"},
        "latestMilestone": "2026.08.18大宁公园→上海马戏城全线首台盾构始发；浦东北路/国和路地墙开工；2026.11.11招标披露虹口中段2032年开通",
        "wikiSummary": "维基百科记录：20号线一期及东延伸串联普陀、静安、虹口、杨浦与浦东外高桥高东地区，设21座地下车站（含金昌路至新园路）及真如停车场、华东路车辆段。",
        "stations": l20_stations,
        "intervals": l20_intervals,
    })

    # =========================================================================
    # 12. 市域南枫线（一期先行段 + 金山段）— l0062 (s05 望园路, s07 亭林, s08 朱泾东, s09 朱泾, s10 金山北站, s11 枫泾 + 滴水湖)
    # 2026.04.07 望园路地墙开工; 亭林站西区承台完工/封顶; 滴水湖UBIT暗挖;
    # 2026.11.02 金山段获发选址意见书; 2026.11.12 金山段(33.5km, 101.75亿)发布土建招标计划
    # =========================================================================
    c_nf = {i: st_coord(stops, f"l0062-s{i:02d}") for i in [5, 7, 8, 9, 10, 11]}
    c_nf_dsh = st_coord(stops, "l0065-s06")  # 滴水湖
    lines.append({
        "id": "nanfeng",
        "name": "市域南枫线（一期先行段 / 金山段）",
        "shortName": "南枫线",
        "baseLineId": "l0062",
        "category": "市域铁路",
        "color": "#4D6DA9",
        "investment": "先行段24.83亿 + 金山段101.75亿",
        "lengthKm": 95.6,
        "speedKmh": 160,
        "trainSpec": "市域C型车 160km/h（全线工可编制中）",
        "expectedOpen": {"2025-12": "远期（先行段推进）", "2026-06": "约2030年", "2026-11": "约2030年（金山段即将土建招标）"},
        "latestMilestone": "望园路站2026.04地墙开工；金山段(枫泾~亭林33.5km)2026.06沪府规划〔2026〕165号调整选线(金山北站南移服务乐高乐园、朱泾车辆基地南移亭枫公路以南并接轨朱泾东站)，11.02获选址意见书、11.12发土建招标计划",
        "wikiSummary": "维基百科记录：上海市域南枫线横贯临港、奉贤与金山，全长约95.6公里，一期先行实施亭林、望园路、滴水湖等节点；金山段按沪府规划〔2026〕165号优化选线，金山北站南移至兴豪路以东/乐缤路以北（上海乐高乐园北侧），朱泾东站西移约0.2公里并直接接轨亭枫公路以南朱泾车辆基地。",
        "stations": [
            make_station("nf-st1", "枫泾", c_nf[11], "elevated", S("unstarted", "unstarted", "site_prep", "岛式站向东北微调约50m，西接1.4km出省段；2026.11.12发布金山段土建招标计划"), "金山段"),
            make_station("nf-st2", "金山北站", c_nf[10], "elevated", S("unstarted", "unstarted", "site_prep", "沪府规划〔2026〕165号南移至兴豪路以东、乐缤路以北（上海乐高乐园北侧）"), "金山段"),
            make_station("nf-st3", "朱泾", c_nf[9], "underground", S("unstarted", "unstarted", "site_prep", "金山段地下段核心站（沿金龙新街微调西移）"), "金山段"),
            make_station("nf-st4", "朱泾东", c_nf[8], "elevated", S("unstarted", "unstarted", "site_prep", "沪府规划〔2026〕165号调整至G1503以东/鸿尊路以西、亭枫公路北侧，东端设折返出入场线接入朱泾车辆基地+主变电所"), "金山段"),
            make_station("nf-st5", "亭林（先行段）", c_nf[7], "elevated", S("excavation", "capped", "capped", "NFSG-1标上海路桥，W/M/E区承台及主体完工"), "NFSG-1标 上海路桥"),
            make_station("nf-st6", "望园路（先行段）", c_nf[5], "underground", S("site_prep", "enclosure", "enclosure", "NFSG-2标上海建工，2026.04.07首幅地墙开工"), "NFSG-2标 上海建工"),
            make_station("nf-st7", "滴水湖（预留节点）", c_nf_dsh, "underground", S("unstarted", "unstarted", "site_prep", "规划采用UBIT管幕暗挖法下穿"), "先行节点"),
        ],
        "intervals": [
            make_interval("nf-iv1", "枫泾—金山北站（金山段高架）", "枫泾", "金山北站", get_seg(segs, "l0062", 10, c_nf[11], c_nf[10]), T("elevated", "not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "金山段", "2026.11.12土建招标计划，高架28.7km/地下4.8km")),
            make_interval("nf-iv2", "金山北站—朱泾（金山段）", "金山北站", "朱泾", get_seg(segs, "l0062", 9, c_nf[10], c_nf[9]), T("elevated", "not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "金山段", "即将启动土建招标")),
            make_interval("nf-iv3", "朱泾—朱泾东（金山段）", "朱泾", "朱泾东", get_seg(segs, "l0062", 8, c_nf[9], c_nf[8]), T("elevated", "not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "金山段", "即将启动土建招标")),
            make_interval("nf-iv4", "朱泾东—亭林（金山段）", "朱泾东", "亭林（先行段）", get_seg(segs, "l0062", 7, c_nf[8], c_nf[7]), T("elevated", "not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "金山段", "即将启动土建招标")),
        ],
    })

    # =========================================================================
    # 13. 2号线南延伸（浦东机场T3/T4滑行道预留工程）— l0016 seg 30
    # =========================================================================
    c2_t12 = st_coord(stops, "l0016-s30")
    c2_t3 = st_coord(stops, "l0016-s31")
    seg2_south = get_seg(segs, "l0016", 30, c2_t12, c2_t3)
    p2_t4_sh = point_on_polyline(seg2_south, 0.50)

    lines.append({
        "id": "line2s",
        "name": "2号线南延伸（T3预留工程）",
        "shortName": "2号线南延",
        "baseLineId": "l0016",
        "category": "市区地铁",
        "color": "#8CC220",
        "investment": "南区枢纽代建 + T4滑行道配套8887万",
        "lengthKm": 3.5,
        "speedKmh": 80,
        "trainSpec": "8A-80（延伸既有2号线）",
        "expectedOpen": {"2025-12": "尚未批复（预留同步施工）", "2026-06": "尚未批复（T4滑行道配套公示）", "2026-11": "随浦东T3同步预留"},
        "latestMilestone": "2026.07.11浦东机场T4滑行道加固及配套盾构井环评报批前公示；T3站南区枢纽预留主体已基本封顶",
        "wikiSummary": "维基百科记录：2号线南延伸规划由浦东1号2号航站楼站向南延伸至浦东3号航站楼及上海东站，当前依托浦东机场南区地下交通枢纽与T4滑行道加固工程先行实施预留土建。",
        "stations": [
            make_station("l2s-st1", "浦东1号2号航站楼（既有）", c2_t12, "elevated", S("operating", "operating", "operating", "既有2号线终点站"), "既有"),
            make_station("l2s-sh1", "T4滑行道配套盾构井", p2_t4_sh, "shaft", S("unstarted", "site_prep", "site_prep", "2026.07.11环评报批前公示、招标中"), "T4滑行道加固标"),
            make_station("l2s-st2", "浦东3号航站楼（预留）", c2_t3, "underground", S("capped", "capped", "capped", "南区地下交通枢纽代建1-2~a4区主体完工"), "南区枢纽 上海建工"),
        ],
        "intervals": [
            make_interval("l2s-iv1a", "浦东T1/T2—T4盾构井（明挖过渡预留）", "浦东1号2号航站楼", "T4滑行道配套盾构井", slice_polyline(seg2_south, 0.0, 0.50), T("open_cut", "not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "预留", "待正式工可批复后接通")),
            make_interval("l2s-iv1b", "T4盾构井—浦东T3（盾构预留）", "T4滑行道配套盾构井", "浦东3号航站楼", slice_polyline(seg2_south, 0.50, 1.0), T("twin", "not_started", "not_started", "not_started", "not_started", "not_started", "not_started", "T4滑行道加固标", "先行实施滑行道下方盾构井及加固")),
        ],
    })

    # =========================================================================
    # 车辆基地（15座在建/扩建车辆段、停车场、动车所）+ 接轨出入线空间映射
    # 依据2024-2026年官方选线专项规划/TOD控规及V1.0b地理配准路轨图校准全部15座在沪基地位置与曲线出入场线
    # =========================================================================
    def smooth_lead_track(ctrl_pts, n_per_seg=4):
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

    depots = [
        {
            "id": "dp-chengjiang",
            "name": "澄江路车辆段（19/23号线共址）",
            "lineIds": ["line23", "line19"],
            "lineLabel": "23号线 / 19号线",
            "type": "车辆段（共址双线，大型TOD上盖）",
            "coord": [121.44930, 31.08220],
            "connectStation": "澄江路 / 虹建路",
            "leadTrack": smooth_lead_track([
                [121.45491, 31.08475], [121.45260, 31.08280], [121.44930, 31.08220],
                [121.44450, 31.08230], [121.44160, 31.08390], [121.44048, 31.08628],
            ]),
            "area": "上海在建规模最大地铁车辆段（吴泾镇澄江路以南、六磊塘及铁路吴泾支线以北、龙吴路以西）",
            "bid": "23号线9标中铁十九局(45.12亿) / 19号线中铁十一局(25.25亿)",
            "history": {"2025-12": "capped", "2026-06": "capped", "2026-11": "fitout"},
            "note": "23号线侧2025.12主体封顶、2026.06三工区封顶并于10.05由此启动全线铺轨；19号线侧进场土建推进中。",
        },
        {
            "id": "dp-tieshan",
            "name": "铁山路停车场",
            "lineIds": ["line19"],
            "lineLabel": "19号线",
            "type": "地下/半地下停车场（上盖TOD）",
            "coord": [121.44750, 31.38320],
            "connectStation": "兰岗路",
            "leadTrack": smooth_lead_track([
                [121.45652, 31.37837], [121.45420, 31.38090], [121.45100, 31.38245], [121.44750, 31.38320],
            ]),
            "area": "宝山区江杨北路以东、宝杨路以南、铁山路以西（2024.07宝山段选线局部调整新址）",
            "bid": "19号线26标 中铁四局(19.72亿)",
            "history": {"2025-12": "unstarted", "2026-06": "site_prep", "2026-11": "enclosure"},
            "note": "2024.07宝山段选线局部调整由铁山路东侧迁至铁山路以西、宝杨路以南；2026.08.14首幅地下连续墙开工并启动装饰安装招标，预计2027年完工。",
        },
        {
            "id": "dp-zhenru",
            "name": "真如停车场",
            "lineIds": ["line20"],
            "lineLabel": "20号线",
            "type": "地下停车场",
            "coord": [121.41034, 31.25886],
            "connectStation": "上海西站",
            "leadTrack": smooth_lead_track([
                [121.39654, 31.26570], [121.40183, 31.26480], [121.40580, 31.26360],
                [121.40855, 31.26061], [121.41034, 31.25886],
            ]),
            "area": "普陀区真如副中心（20号线南侧，府村路以西、礼泉路以北、大场浦以东）",
            "bid": "20号线3标出入线衔接",
            "history": {"2025-12": "unstarted", "2026-06": "unstarted", "2026-11": "site_prep"},
            "note": "由上海西站东南侧接轨，全地下敷设；2025.04.29上盖控规公示，出入线与前期围护筹备推进中。",
        },
        {
            "id": "dp-huadong",
            "name": "华东路车辆段",
            "lineIds": ["line20"],
            "lineLabel": "20号线",
            "type": "地面/上盖车辆段",
            "coord": [121.64550, 31.31800],
            "connectStation": "新园路（北新园路）",
            "leadTrack": smooth_lead_track([
                [121.62664, 31.32368], [121.63350, 31.32320], [121.63950, 31.32100], [121.64550, 31.31800],
            ]),
            "area": "浦东新区高东镇（华东路以北、集海路以东、港建路以南、明港路以西，约28.63公顷）",
            "bid": "20号线东延伸车辆基地标",
            "history": {"2025-12": "unstarted", "2026-06": "unstarted", "2026-11": "site_prep"},
            "note": "沪府规划〔2024〕131号批复选址，服务20号线一期东段及东延伸，东端接轨于新园路（北新园路）站。",
        },
        {
            "id": "dp-liuchen",
            "name": "六陈路车辆段",
            "lineIds": ["line21"],
            "lineLabel": "21号线",
            "type": "车辆段（上盖开发）",
            "coord": [121.70490, 31.15472],
            "connectStation": "六陈路 / 唐黄路",
            "leadTrack": smooth_lead_track([
                [121.70584, 31.15257], [121.70263, 31.15196], [121.70020, 31.15220],
                [121.70166, 31.15360], [121.70490, 31.15472],
            ]),
            "area": "浦东新区川沙新镇（南六公路以东、川沙路以西、川图路以南、六陈路以北）",
            "bid": "21号线12A/12B标 上海建工一建/七建(20.08亿)",
            "history": {"2025-12": "backfill", "2026-06": "fitout", "2026-11": "prep_ops"},
            "note": "12A标2025.12封顶、12B标2026.01封顶；2026.06.30首列21001新车抵段；2026.10.10完成接触网热滑。",
        },
        {
            "id": "dp-dongjing",
            "name": "东靖路车辆段",
            "lineIds": ["line22"],
            "lineLabel": "22号线（崇明线）",
            "type": "车辆段",
            "coord": [121.64381, 31.29420],
            "connectStation": "凌空北路",
            "leadTrack": smooth_lead_track([
                [121.64381, 31.29420], [121.64722, 31.29343], [121.65162, 31.29304],
                [121.65650, 31.29360], [121.66180, 31.29460], [121.66599, 31.29623],
            ]),
            "area": "浦东新区高行镇东靖路南侧、凌空北路西侧",
            "bid": "崇明线6标 上海建工四建(6.10亿)",
            "history": {"2025-12": "capped", "2026-06": "prep_ops", "2026-11": "prep_ops"},
            "note": "检修库2025.09封顶；2026.05.01试车线热滑完成；2026.07首批「东方神龙」3A-120列车抵段并上线调试。",
        },
        {
            "id": "dp-chenjiazhen",
            "name": "陈家镇停车场",
            "lineIds": ["line22"],
            "lineLabel": "22号线（崇明线）",
            "type": "停车场",
            "coord": [121.84851, 31.54648],
            "connectStation": "裕安",
            "leadTrack": smooth_lead_track([
                [121.85901, 31.52620], [121.85967, 31.53069], [121.85834, 31.53458],
                [121.85697, 31.53839], [121.85500, 31.54220], [121.85180, 31.54480], [121.84851, 31.54648],
            ]),
            "area": "崇明区陈家镇裕安站西北侧",
            "bid": "崇明线24标 上海机施(4.07亿)",
            "history": {"2025-12": "capped", "2026-06": "fitout", "2026-11": "prep_ops"},
            "note": "2025.10出入线双线贯通、主体结构封顶；2026年随全线长轨通与热滑进入联调筹备。",
        },
        {
            "id": "dp-beizhai",
            "name": "北翟路停车场（扩建）",
            "lineIds": ["line13w"],
            "lineLabel": "13号线西延伸",
            "type": "既有停车场改扩建",
            "coord": [121.33996, 31.23063],
            "connectStation": "金运路 / 既有北翟路基地",
            "leadTrack": smooth_lead_track([
                [121.31551, 31.24275], [121.32102, 31.24295], [121.32680, 31.24220],
                [121.33280, 31.23920], [121.33734, 31.23572], [121.33996, 31.23063],
            ]),
            "area": "长宁区北翟路1350号（绥宁路东侧、外环S20西侧北翟立交旁）",
            "bid": "13西延105标 中铁四局(4.66亿)",
            "history": {"2025-12": "capped", "2026-06": "fitout", "2026-11": "prep_ops"},
            "note": "2024.10.31主体结构封顶，完成「曲改直」接轨改造；已承接13A03新车交付与调试。",
        },
        {
            "id": "dp-dongjing12",
            "name": "洞泾停车场",
            "lineIds": ["line12w"],
            "lineLabel": "12号线西延伸",
            "type": "地面/上盖停车场",
            "coord": [121.24246, 31.09043],
            "connectStation": "洞泾 / 刘五公路",
            "leadTrack": smooth_lead_track([
                [121.22602, 31.08820], [121.23000, 31.08770], [121.23429, 31.08850],
                [121.23850, 31.08920], [121.24246, 31.09043],
            ]),
            "area": "松江区沈砖公路与刘五公路交叉口西南象限（沪府规划〔2025〕171号上盖控规）",
            "bid": "出入线2标(已开挖封顶) + 场区土建2026.09招标",
            "history": {"2025-12": "site_prep", "2026-06": "site_prep", "2026-11": "enclosure"},
            "note": "沪府规划〔2025〕171号批复上盖控规；出入线盾构井2025.11封顶，2026.09.11发布停车场土建招标（工期2.4年）。",
        },
        {
            "id": "dp-huanchengbei",
            "name": "环城北路停车场",
            "lineIds": ["line15s"],
            "lineLabel": "15号线南延伸",
            "type": "停车场",
            "coord": [121.47608, 30.96664],
            "connectStation": "环城北路（汇丰北路）",
            "leadTrack": smooth_lead_track([
                [121.46587, 30.97051], [121.46696, 30.96785], [121.46820, 30.96520],
                [121.47147, 30.96563], [121.47608, 30.96664],
            ]),
            "area": "奉贤区望园路以东、环城北路以南（FXC1-0017单元TOD上盖）",
            "bid": "15南延3标出入线 铁建大桥局",
            "history": {"2025-12": "unstarted", "2026-06": "site_prep", "2026-11": "site_prep"},
            "note": "出入线盾构井2026封顶，2026.09.20明挖段（望园路陈谊支路西南象限）方案公示；预计较正线延期一年投用。",
        },
        {
            "id": "dp-madong",
            "name": "马东动车运用所",
            "lineIds": ["jiamin"],
            "lineLabel": "嘉闵线",
            "type": "市域动车运用所（24.6ha，上盖预留）",
            "coord": [121.29341, 31.36961],
            "connectStation": "丰茂路（嘉定新城东）",
            "leadTrack": smooth_lead_track([
                [121.29065, 31.35097], [121.28875, 31.35423], [121.28740, 31.35850],
                [121.28860, 31.36320], [121.29080, 31.36680], [121.29341, 31.36961],
            ]),
            "area": "嘉定区马陆镇（西至澄浏中路、东至嘉戬支路、南至横仓公路、北至G1503，约24.6公顷）",
            "bid": "电建铁路(28.75亿) + JMSG-6标动走线上海隧道(4.45亿)",
            "history": {"2025-12": "enclosure", "2026-06": "backfill", "2026-11": "backfill"},
            "note": "沪府规划〔2025〕199号批复上盖TOD控规；2025.07开工动员，2026.09.23马东动走线右线盾构顺利始发。",
        },
        {
            "id": "dp-shenkun",
            "name": "申昆路停车场",
            "lineIds": ["jiamin", "nanhui_jcl"],
            "lineLabel": "机场联络线 / 嘉闵线（共用）",
            "type": "全国首个市域铁路地下停车场（TOD）",
            "coord": [121.32723, 31.17387],
            "connectStation": "虹桥",
            "leadTrack": smooth_lead_track([
                [121.31904, 31.19340], [121.32010, 31.18950], [121.32045, 31.18400],
                [121.32120, 31.17900], [121.32420, 31.17580], [121.32723, 31.17387],
            ]),
            "area": "闵行区虹桥商务区申昆路片区（迎宾三路南侧、S20外环以西）",
            "bid": "上海路桥",
            "history": {"2025-12": "operating", "2026-06": "operating", "2026-11": "operating"},
            "note": "主体已于2023.08封顶并随机场联络线先通段投用，同步承担嘉闵线接入存车功能。",
        },
        {
            "id": "dp-xiayan",
            "name": "下盐路车辆段",
            "lineIds": ["nanhui_jcl"],
            "lineLabel": "机场联络线 / 南汇支线（合建）",
            "type": "市域车辆基地（25.8ha）",
            "coord": [121.79070, 31.06607],
            "connectStation": "上海东站 / 下盐路",
            "leadTrack": smooth_lead_track([
                [121.78156, 31.12249], [121.78306, 31.11266], [121.78686, 31.10330],
                [121.78680, 31.09286], [121.78741, 31.08347], [121.78906, 31.07557], [121.79070, 31.06607],
            ]),
            "area": "浦东新区祝桥镇（西至G1503、东至盐大路、北至S32、南至拱极东路，25.8公顷）",
            "bid": "JCXSG-16标 上海建工四建(9.69亿)",
            "history": {"2025-12": "backfill", "2026-06": "backfill", "2026-11": "fitout"},
            "note": "跨S32动走双线特大桥及出入场线梁已完工；2026.11.25公示设计方案调整（咽喉区新增交叉渡线提升调车灵活性）。",
        },
        {
            "id": "dp-qingpu",
            "name": "青浦新城南动车运用所",
            "lineIds": ["shifanqu"],
            "lineLabel": "示范区线",
            "type": "市域动车运用所（20.6ha，上盖TOD）",
            "coord": [121.10638, 31.13357],
            "connectStation": "青浦新城南",
            "leadTrack": smooth_lead_track([
                [121.09599, 31.12496], [121.09787, 31.12662], [121.09928, 31.12849],
                [121.10042, 31.13036], [121.10220, 31.13190], [121.10450, 31.13280], [121.10638, 31.13357],
            ]),
            "area": "青浦区青浦新城南侧QPC10007单元（北至沪青平公路、西至漕盈路、东至青松路/青昆路、约20.6公顷）",
            "bid": "2026.11上盖预留勘察设计招标",
            "history": {"2025-12": "unstarted", "2026-06": "unstarted", "2026-11": "site_prep"},
            "note": "2026.04/08 TOD控规公示；2026.11.06披露计划2027.01开工、工期20个月、预计2028.09建成。",
        },
        {
            "id": "dp-zhujing",
            "name": "朱泾车辆基地（动车运用所）",
            "lineIds": ["nanfeng"],
            "lineLabel": "南枫线（金山段）",
            "type": "市域车辆基地 / 动车运用所（规划新建）",
            "coord": [121.2168, 30.8948],
            "connectStation": "朱泾东",
            "leadTrack": [
                c_nf[8],
                [121.21477, 30.89763], [121.21614, 30.89792], [121.21750, 30.89820],
                [121.21885, 30.89848], [121.22019, 30.89875], [121.22150, 30.89900],
                [121.22270, 30.89925], [121.22387, 30.89949], [121.22500, 30.89960],
                [121.22600, 30.89959], [121.22697, 30.89948], [121.22780, 30.89920],
                [121.22839, 30.89877], [121.22888, 30.89820], [121.22920, 30.89760],
                [121.22934, 30.89701], [121.22934, 30.89638], [121.22920, 30.89580],
                [121.22888, 30.89526], [121.22839, 30.89477], [121.22780, 30.89440],
                [121.22684, 30.89418], [121.22569, 30.89417], [121.22450, 30.89420],
                [121.22319, 30.89426], [121.22184, 30.89438], [121.22050, 30.89450],
                [121.21926, 30.89460], [121.21803, 30.89470], [121.21680, 30.89480],
            ],
            "area": "金山区朱泾镇亭枫公路以南、西至现状新利路、东至现状鸿安南路（用地23.08公顷，预留上盖开发）",
            "bid": "2026.06沪府规划〔2026〕165号调整选址；2026.11.12随金山段纳入土建招标计划",
            "history": {"2025-12": "unstarted", "2026-06": "unstarted", "2026-11": "unstarted"},
            "note": "沪府规划〔2026〕165号批复：调整至亭枫公路以南（23.08公顷），出入场线自朱泾东站向东绕经光华一组河北侧并在张泾河西侧折返引入基地。",
        },
    ]

    # =========================================================================
    # 车辆采购进度表（严格采信 @J_C_Y114 2025.12 / 2026.06 车辆采购进度表 + 2026.07–11 动态）
    # =========================================================================
    rolling_stock = [
        {
            "id": "rs-18p2", "lineId": "line18p2", "lineName": "18号线二期", "category": "新线/已投运",
            "qty": 6, "spec": "6A-80", "unitPriceWan": 807.83, "manufacturer": "中车株机",
            "history": {
                "2025-12": {"stage": "operating", "delivered": 6, "total": 6, "label": "6/6 全上线（2025.12.27随二期投运）"},
                "2026-06": {"stage": "operating", "delivered": 6, "total": 6, "label": "6/6 已全部上线运营"},
                "2026-11": {"stage": "operating", "delivered": 6, "total": 6, "label": "6/6 已全部上线运营"},
            },
        },
        {
            "id": "rs-13w", "lineId": "line13w", "lineName": "13号线西延伸（13A03型）", "category": "在建新线",
            "qty": 24, "spec": "6A-80", "unitPriceWan": 786.72, "manufacturer": "中车浦镇",
            "note": "JCY 2026.08.28 披露13西/东延伸合计新车减少11列；首列车13063已于2026.08.25投入载客试运营。",
            "history": {
                "2025-12": {"stage": "delivering", "delivered": 12, "total": 24, "label": "已交付 12/24 列"},
                "2026-06": {"stage": "delivering", "delivered": 13, "total": 24, "label": "已交付 13/24 列"},
                "2026-11": {"stage": "testing", "delivered": 13, "total": 13, "label": "首列13063上线试运营（JCY披露西/东延合计减购11列）"},
            },
        },
        {
            "id": "rs-13e", "lineId": "line13e", "lineName": "13号线东延伸（13A03型）", "category": "在建新线",
            "qty": 6, "spec": "6A-80", "unitPriceWan": 803.96, "manufacturer": "中车浦镇",
            "note": "2026.05.24 13092号车交付，东延伸6列（13087~13092）全部交付完成。",
            "history": {
                "2025-12": {"stage": "manufacturing", "delivered": 0, "total": 6, "label": "中标制造中"},
                "2026-06": {"stage": "delivered", "delivered": 6, "total": 6, "label": "6/6 全部交付完成（2026.05.24）"},
                "2026-11": {"stage": "testing", "delivered": 6, "total": 6, "label": "6/6 全部交付，配合正线电通调试"},
            },
        },
        {
            "id": "rs-22", "lineId": "line22", "lineName": "22号线（崇明线）", "category": "在建新线",
            "qty": 40, "spec": "3A-120（灵活在线重联全动力）", "unitPriceWan": None, "manufacturer": "中车株机 / 西门子",
            "note": "时速120km新一代全自动市域地铁，全碳化硅辅助变流、中间车厢座椅横纵可调，外号「东方神龙」。",
            "history": {
                "2025-12": {"stage": "manufacturing", "delivered": 0, "total": 40, "label": "已中标，预计2026.04首列交付"},
                "2026-06": {"stage": "delivering", "delivered": 8, "total": 40, "label": "已交付 8/40 列（2026.07官方宣传）"},
                "2026-11": {"stage": "testing", "delivered": 14, "total": 40, "label": "持续交付，东靖路基地上线联调中（冲刺12月开通）"},
            },
        },
        {
            "id": "rs-21", "lineId": "line21", "lineName": "21号线一期及东延伸", "category": "在建新线",
            "qty": 43, "spec": "6A-100", "unitPriceWan": 834.0, "manufacturer": "中车浦镇 / 上海阿尔斯通",
            "note": "2026.06.30 首列新车21001号车交付至六陈路车辆段；2026.10完成车辆段及正线热滑。",
            "history": {
                "2025-12": {"stage": "manufacturing", "delivered": 0, "total": 43, "label": "已中标，预计2026.04首列交付"},
                "2026-06": {"stage": "delivering", "delivered": 1, "total": 43, "label": "首列21001抵六陈路车辆段（1/43）"},
                "2026-11": {"stage": "testing", "delivered": 6, "total": 43, "label": "持续批量交付，六陈路~东靖路已完成热滑"},
            },
        },
        {
            "id": "rs-nh", "lineId": "nanhui_jcl", "lineName": "南汇支线（两港快线）", "category": "在建新线",
            "qty": 8, "spec": "4C-160（市域C型）", "unitPriceWan": 1276.95, "manufacturer": "上海长客",
            "history": {
                "2025-12": {"stage": "manufacturing", "delivered": 0, "total": 8, "label": "已中标，预计2026.07首列交付"},
                "2026-06": {"stage": "manufacturing", "delivered": 0, "total": 8, "label": "制造收尾，预计2026.07首列交付"},
                "2026-11": {"stage": "delivering", "delivered": 2, "total": 8, "label": "启动交付调试，配合2026.10正线热滑"},
            },
        },
        {
            "id": "rs-12w", "lineId": "line12w", "lineName": "12号线西延伸（原18列拆6+12转11号线）", "category": "在建新线",
            "qty": 18, "spec": "6A-100（本线6列 + 转11号线12列）", "unitPriceWan": 809.9, "manufacturer": "长客阿尔斯通",
            "note": "JCY 2026.06 车辆表独家拆分：原12西18列额度中12列转配11号线增能，12西留用6列。",
            "history": {
                "2025-12": {"stage": "manufacturing", "delivered": 0, "total": 18, "label": "18列合并中标，预计2026.08首列交付"},
                "2026-06": {"stage": "manufacturing", "delivered": 0, "total": 18, "label": "拆分为12西6列+转11号线12列，预计2026.08首列"},
                "2026-11": {"stage": "delivering", "delivered": 2, "total": 18, "label": "首批交付推进中（含转11号线车队）"},
            },
        },
        {
            "id": "rs-23", "lineId": "line23", "lineName": "23号线一期", "category": "在建新线",
            "qty": 42, "spec": "6A-80", "unitPriceWan": 834.0, "manufacturer": "上海长客 / 时代电气",
            "history": {
                "2025-12": {"stage": "manufacturing", "delivered": 0, "total": 42, "label": "已中标，预计2026.12首列交付"},
                "2026-06": {"stage": "manufacturing", "delivered": 0, "total": 42, "label": "制造中，预计2026.12首列交付"},
                "2026-11": {"stage": "manufacturing", "delivered": 0, "total": 42, "label": "总装收尾，预计2026.12首列抵澄江路车辆段"},
            },
        },
        {
            "id": "rs-jm", "lineId": "jiamin", "lineName": "市域嘉闵线", "category": "在建新线",
            "qty": 26, "spec": "8C-160（市域C型）", "unitPriceWan": 1276.95, "manufacturer": "中车长客",
            "history": {
                "2025-12": {"stage": "awarded", "delivered": 0, "total": 26, "label": "已中标"},
                "2026-06": {"stage": "manufacturing", "delivered": 0, "total": 26, "label": "设计制造中，预计2027年首列交付"},
                "2026-11": {"stage": "manufacturing", "delivered": 0, "total": 26, "label": "制造中，预计2027年首列交付"},
            },
        },
        {
            "id": "rs-sfq", "lineId": "shifanqu", "lineName": "市域示范区线", "category": "在建新线",
            "qty": 14, "spec": "4C-160（市域C型）", "unitPriceWan": 1276.95, "manufacturer": "上海长客",
            "history": {
                "2025-12": {"stage": "awarded", "delivered": 0, "total": 14, "label": "已中标"},
                "2026-06": {"stage": "manufacturing", "delivered": 0, "total": 14, "label": "设计制造中，预计2027年首列交付"},
                "2026-11": {"stage": "manufacturing", "delivered": 0, "total": 14, "label": "制造中，预计2027年首列交付"},
            },
        },
        {
            "id": "rs-19a", "lineId": "line19", "lineName": "19号线（第一批）", "category": "在建新线",
            "qty": 41, "spec": "6A-80", "unitPriceWan": 976.83, "manufacturer": "中车株机 / 时代电气",
            "note": "2025.12.29中标，服务19号线北段及南段先期开通。",
            "history": {
                "2025-12": {"stage": "awarded", "delivered": 0, "total": 41, "label": "2025.12.29中标，预计2027.04首列交付"},
                "2026-06": {"stage": "manufacturing", "delivered": 0, "total": 41, "label": "制造中，预计2027.04首列交付"},
                "2026-11": {"stage": "manufacturing", "delivered": 0, "total": 41, "label": "制造中，预计2027.04首列交付"},
            },
        },
        {
            "id": "rs-19b", "lineId": "line19", "lineName": "19号线（剩余批次）", "category": "在建新线",
            "qty": 35, "spec": "6A-80", "unitPriceWan": None, "manufacturer": "待招标",
            "history": {
                "2025-12": {"stage": "planned", "delivered": 0, "total": 35, "label": "规划待招（配合中段2031贯通）"},
                "2026-06": {"stage": "planned", "delivered": 0, "total": 35, "label": "规划待招"},
                "2026-11": {"stage": "planned", "delivered": 0, "total": 35, "label": "规划待招"},
            },
        },
        {
            "id": "rs-15s", "lineId": "line15s", "lineName": "15号线南延伸", "category": "在建新线",
            "qty": 12, "spec": "6A-80 全自动", "unitPriceWan": 828.8, "manufacturer": "中车长客",
            "note": "2025.11招标较原计划购车减半至12列，2025.12.15长客中标。",
            "history": {
                "2025-12": {"stage": "awarded", "delivered": 0, "total": 12, "label": "2025.12.15中标（购车减半），预计2027.06首列"},
                "2026-06": {"stage": "manufacturing", "delivered": 0, "total": 12, "label": "制造中，预计2027.06首列交付"},
                "2026-11": {"stage": "manufacturing", "delivered": 0, "total": 12, "label": "制造中，预计2027.06首列交付"},
            },
        },
        {
            "id": "rs-20w", "lineId": "line20", "lineName": "20号线一期西段", "category": "在建新线",
            "qty": 12, "spec": "6A-80", "unitPriceWan": None, "manufacturer": "待招标",
            "history": {
                "2025-12": {"stage": "planned", "delivered": 0, "total": 12, "label": "规划待招"},
                "2026-06": {"stage": "planned", "delivered": 0, "total": 12, "label": "规划待招"},
                "2026-11": {"stage": "planned", "delivered": 0, "total": 12, "label": "规划待招（配合2030年底西段开通）"},
            },
        },
        {
            "id": "rs-16", "lineId": "reno-16", "lineName": "16号线增能购车", "category": "既有线增能/更新",
            "qty": 6, "spec": "6A-120", "unitPriceWan": 808.8, "manufacturer": "中车株机",
            "history": {
                "2025-12": {"stage": "awarded", "delivered": 0, "total": 6, "label": "已中标，预计2027.04首列交付"},
                "2026-06": {"stage": "manufacturing", "delivered": 0, "total": 6, "label": "制造中，预计2027.04首列交付"},
                "2026-11": {"stage": "manufacturing", "delivered": 0, "total": 6, "label": "制造中，预计2027.04首列交付"},
            },
        },
        {
            "id": "rs-1", "lineId": "reno-1", "lineName": "1号线车辆更新（替代老旧车）", "category": "既有线增能/更新",
            "qty": 6, "spec": "8A-80", "unitPriceWan": None, "manufacturer": "中车株机",
            "history": {
                "2025-12": {"stage": "awarded", "delivered": 0, "total": 6, "label": "已中标，预计2027.08首列交付"},
                "2026-06": {"stage": "manufacturing", "delivered": 0, "total": 6, "label": "制造中，预计2027.08首列交付"},
                "2026-11": {"stage": "manufacturing", "delivered": 0, "total": 6, "label": "制造中，预计2027.08首列交付"},
            },
        },
        {
            "id": "rs-34", "lineId": "reno-34", "lineName": "3/4号线增购列车", "category": "既有线增能/更新",
            "qty": 7, "spec": "6A-80", "unitPriceWan": None, "manufacturer": "待招标",
            "history": {
                "2025-12": {"stage": "planned", "delivered": 0, "total": 7, "label": "规划待招（另10列04A02转配3号线380~389）"},
                "2026-06": {"stage": "planned", "delivered": 0, "total": 7, "label": "规划待招"},
                "2026-11": {"stage": "planned", "delivered": 0, "total": 7, "label": "规划待招"},
            },
        },
        {
            "id": "rs-6-9-ext", "lineId": "reno-6", "lineName": "6号线06C01(6列) & 9号线09A01(10列)延寿改造", "category": "既有线延寿改造",
            "qty": 16, "spec": "4C(6列) + 6A(10列) 延寿改造", "unitPriceWan": None, "manufacturer": "2026.11招标中",
            "note": "JCY 2026.11.12/13 连续披露：6列06C01延寿+信号改造(预计2028年底交付)与10列09A01延寿改造同步招标。",
            "history": {
                "2025-12": {"stage": "planned", "delivered": 0, "total": 16, "label": "前期评估阶段"},
                "2026-06": {"stage": "planned", "delivered": 0, "total": 16, "label": "前期评估阶段"},
                "2026-11": {"stage": "bidding", "delivered": 0, "total": 16, "label": "2026.11.12/13正式发布延寿改造招标"},
            },
        },
    ]

    # =========================================================================
    # 既有线改造工作（11项，直接空间映射到对应既有线路段或核心改造车站）
    # =========================================================================
    def line_polyline(base_lid, seg_start, seg_end):
        pls = [segs[(base_lid, k)] for k in range(seg_start, seg_end) if (base_lid, k) in segs]
        return concat_polylines(pls)

    renovations = [
        {
            "id": "reno-1",
            "name": "1号线信号改造、站台门更新与01A02延寿/更新",
            "lineName": "1号线",
            "baseLineId": "l0015",
            "color": "#E3022B",
            "renoType": "信号/站台门/车辆延寿",
            "focusStation": "锦江乐园 / 常熟路 / 全线",
            "coord": st_coord(stops, "l0015-s26"),  # 锦江乐园
            "corridor": line_polyline("l0015", 0, 28),
            "history": {
                "2025-12": {"stage": "in_progress", "summary": "01A02首列延寿车115号下线调试；6列8A-80更新车中标"},
                "2026-06": {"stage": "in_progress", "summary": "2026.05.06 01A02首列延寿车通过安全评估"},
                "2026-11": {"stage": "in_progress", "summary": "2026.07.27 01A02首列完成试运营；2026.08锦江乐园站率先完成半高屏蔽门更换，常熟路老全高门改造同步推进以支持全自动运行"},
            },
            "sources": "J_C_Y114 微博 (2026.05.06 / 07.27 / 09.01) + 维基百科",
        },
        {
            "id": "reno-34",
            "name": "3/4号线TACS信号改造、宝山路站接轨改造与03A01延寿",
            "lineName": "3/4号线",
            "baseLineId": "l0017",
            "color": "#FBD600",
            "renoType": "TACS信号/接轨/站台门/延寿",
            "focusStation": "宝山路站及3号线全线/4号线全环线",
            "coord": st_coord(stops, "l0017-s16"),  # 宝山路
            "corridor": line_polyline("l0017", 0, 28),
            "corridors": [
                line_polyline("l0017", 0, 28),
                line_polyline("l0018", 0, 26),
            ],
            "history": {
                "2025-12": {"stage": "milestone", "summary": "2025.12.29 全新TRANAVI Qiji TACS信号正式初期运营；03A01延寿车03018/03021上线；10列04A02转配3号线"},
                "2026-06": {"stage": "milestone", "summary": "2026.02.16~22宝山路站停运实施接轨改造并恢复运营，消除3/4号线共线咽喉瓶颈"},
                "2026-11": {"stage": "in_progress", "summary": "2026.11.13 03A01延寿试验车03012上线试运营；3号线半高门/4号线全高门持续推进"},
            },
            "sources": "J_C_Y114 微博 (2025.12.06/30 / 2026.02.15-21 / 10.06 / 11.22) + 维基百科",
        },
        {
            "id": "reno-6",
            "name": "6号线信号系统升级、全线站台门大修与06C01延寿",
            "lineName": "6号线",
            "baseLineId": "l0020",
            "color": "#D40068",
            "renoType": "信号/站台门/车辆延寿",
            "focusStation": "港城路（样板站）/ 全线28站",
            "coord": st_coord(stops, "l0020-s01"),  # 港城路
            "corridor": line_polyline("l0020", 0, 27),
            "history": {
                "2025-12": {"stage": "in_progress", "summary": "2025.11港城路站试装半高屏蔽门，夜间「即拆即装即用」推进"},
                "2026-06": {"stage": "milestone", "summary": "2026.04.26信号改造样板段通过专家评审；2026.07上旬全线屏蔽门门体大修改造全部完成"},
                "2026-11": {"stage": "in_progress", "summary": "2026.11.12发布6列06C01型列车延寿及信号改造招标（预计2028年底交付）"},
            },
            "sources": "J_C_Y114 微博 (2025.11.19 / 2026.04.26 / 07.31 / 11.12) + 维基百科",
        },
        {
            "id": "reno-9",
            "name": "9号线轨道道床大修与09A01型车延寿改造",
            "lineName": "9号线",
            "baseLineId": "l0023",
            "color": "#87CAED",
            "renoType": "轨道大修/车辆延寿",
            "focusStation": "松江新城—杨高中路段",
            "coord": stops_by_idx[("l0023", 20)]["coord"],  # 马当路（驻长轨车）
            "corridor": line_polyline("l0023", 3, 25),
            "history": {
                "2025-12": {"stage": "planned", "summary": "09A01型车（10列6A，2004-2005年造）服役满20年启动延寿评估"},
                "2026-06": {"stage": "in_progress", "summary": "2026.07松江新城~杨高中路段夜间实施轨道及道床大修（马当路存车线驻长轨车）"},
                "2026-11": {"stage": "in_progress", "summary": "2026.11.13正式发布9号线10列09A01型车延寿改造招标"},
            },
            "sources": "J_C_Y114 微博 (2026.07.28 / 2026.11.13)",
        },
        {
            "id": "reno-njxl",
            "name": "南京西路站（2/12/13号线）站内换乘通道改造",
            "lineName": "2/12/13号线",
            "baseLineId": "l0016",
            "color": "#007B61",
            "renoType": "车站换乘改造",
            "focusStation": "南京西路站",
            "coord": st_coord(stops, "l0016-s11"),
            "corridor": [],
            "history": {
                "2025-12": {"stage": "in_progress", "summary": "结合张园地下空间开发推进三线站内换乘通道施工"},
                "2026-06": {"stage": "in_progress", "summary": "2026.03.26 JCY披露工程稳步推进，预计2027年底结束出站换乘历史"},
                "2026-11": {"stage": "in_progress", "summary": "地下换乘大厅与通道持续建设中，目标2027年底实现三线付费区内换乘"},
            },
            "sources": "J_C_Y114 微博 (2026.03.26)",
        },
        {
            "id": "reno-16",
            "name": "16号线增能购车（6列6A-120）与万祥镇加站研究",
            "lineName": "16号线",
            "baseLineId": "l0031",
            "color": "#98D1C0",
            "renoType": "增能/既有线加站研究",
            "focusStation": "万祥段（惠南东—书院区间）",
            "coord": [121.8173, 30.9958],  # 惠南东与书院之间万祥镇
            "corridor": line_polyline("l0031", 9, 11),
            "history": {
                "2025-12": {"stage": "in_progress", "summary": "6列6A-120增能列车由中车株机中标"},
                "2026-06": {"stage": "in_progress", "summary": "6列6A-120列车制造中（预计2027.04首列交付）"},
                "2026-11": {"stage": "in_progress", "summary": "2026.09.28加开工作日直达车；2026.11.24万祥镇发布16号线万祥段设站改造技术研究招标"},
            },
            "sources": "J_C_Y114 微博 (2026.09.21 / 2026.11.24)",
        },
        {
            "id": "reno-18",
            "name": "18号线二期呼兰路1号线换乘改造 & 江杨南路站暂缓开通",
            "lineName": "18号线 / 1号线",
            "baseLineId": "l0033",
            "color": "#C4994F",
            "renoType": "换乘改造/暂缓开通站",
            "focusStation": "呼兰路站 & 江杨南路站",
            "coord": st_coord(stops, "l0033-s29"),  # 江杨南路
            "corridor": line_polyline("l0033", 27, 31),
            "history": {
                "2025-12": {"stage": "milestone", "summary": "2025.12.27 18号线二期（含1号线呼兰路换乘改造）开通运营；江杨南路站因19号线施工暂缓开通"},
                "2026-06": {"stage": "in_progress", "summary": "江杨南路站与19号线北段同步推进机电及周边衔接"},
                "2026-11": {"stage": "in_progress", "summary": "19号线江杨南路~泰和路首贯通，江杨南路站随19号线北段筹备同步投用"},
            },
            "sources": "J_C_Y114 微博 (2025.11.26 / 12.14 / 12.27)",
        },
        {
            "id": "reno-2cbtc",
            "name": "2号线CBTC信号改造与02A01车队翻新",
            "lineName": "2号线",
            "baseLineId": "l0016",
            "color": "#8CC220",
            "renoType": "信号改造/车辆翻新",
            "focusStation": "2号线既有段",
            "coord": st_coord(stops, "l0016-s14"),  # 人民广场附近
            "corridor": line_polyline("l0016", 2, 30),
            "history": {
                "2025-12": {"stage": "completed", "summary": "2号线西延伸2025.11.01开通；02A01等车队CBTC信号及客室改造已基本完成"},
                "2026-06": {"stage": "completed", "summary": "CBTC信号常态稳定运行，转入南延伸T3预留衔接"},
                "2026-11": {"stage": "completed", "summary": "既有线信号改造完工运营"},
            },
            "sources": "维基百科 + J_C_Y114 运营筹备表 (2026.01)",
        },
        {
            "id": "reno-5",
            "name": "5号线闵浦二桥声屏障加装改造",
            "lineName": "5号线",
            "baseLineId": "l0019",
            "color": "#944D9A",
            "renoType": "线路降噪改造",
            "focusStation": "江川路—西渡（闵浦二桥主桥段 K2+810~K2+907新增97m）",
            "coord": [121.42338, 30.99925],
            "corridor": line_polyline("l0019", 7, 8),
            "history": {
                "2025-12": {"stage": "in_progress", "summary": "2025.11.06闵浦二桥主桥段（江川路—西渡 K2+810~K2+907）新增97m声屏障施工招标"},
                "2026-06": {"stage": "in_progress", "summary": "江川路—西渡闵浦二桥段声屏障加装工程组织实施"},
                "2026-11": {"stage": "completed", "summary": "闵浦二桥降噪改造推进收尾（另2022年初已完成莘庄—春申路/银都路前期声屏障改造）"},
            },
            "sources": "J_C_Y114 微博 (2021.12.21 / 2022.01.21 / 2025.11.06)",
        },
        {
            "id": "reno-10",
            "name": "10号线江湾体育场站屏蔽门局部更新",
            "lineName": "10号线",
            "baseLineId": "l0025",
            "color": "#C6AFD4",
            "renoType": "站台门改造",
            "focusStation": "江湾体育场站",
            "coord": st_coord(stops, "l0025-s10"),
            "corridor": [],
            "history": {
                "2025-12": {"stage": "in_progress", "summary": "2025.11.18江湾体育场站局部施工、部分屏蔽门临时停用改造"},
                "2026-06": {"stage": "completed", "summary": "局部屏蔽门更新完成恢复正常"},
                "2026-11": {"stage": "completed", "summary": "改造完成"},
            },
            "sources": "J_C_Y114 微博 (2025.11.18)",
        },
        {
            "id": "reno-jcl44",
            "name": "市域机场联络线「4+4」重联增能及站台门重编改造",
            "lineName": "机场联络线",
            "baseLineId": "l0011",
            "color": "#1F6990",
            "renoType": "运营增能改造",
            "focusStation": "虹桥2号航站楼—浦东1号2号航站楼（全线）",
            "coord": st_coord(stops, "l0011-s04"),  # 三林南
            "corridor": line_polyline("l0011", 0, 6),
            "history": {
                "2025-12": {"stage": "completed", "summary": "2025.11.19首组「4+4」重联列车上线运营，全线站台门重编标识并标注4/5车中间门不开提示"},
                "2026-06": {"stage": "completed", "summary": "重联编组常态化增能运行"},
                "2026-11": {"stage": "completed", "summary": "常态运营，静待浦东T3及上海东站后通段接入"},
            },
            "sources": "J_C_Y114 微博 (2025.11.16 / 11.19)",
        },
    ]

    # =========================================================================
    # J_C_Y114 微博 vs 维基百科 信息冲突与裁决记录（冲突一律以 JCY 微博为准）
    # =========================================================================
    conflicts = [
        {
            "topic": "示范区线预计开通时间",
            "jcyValue": "2029年底（2026.11.19 车站装修及风水电1~6标招标，工期1095天）",
            "wikiValue": "2027年12月（维基百科词条尚未同步最新招标工期）",
            "adopted": "J_C_Y114 微博",
        },
        {
            "topic": "12号线西延伸 / 15号线南延伸 / 23号线一期开通时间",
            "jcyValue": "2028年6月（2026.11.27 开通初期客流预测招标公告）",
            "wikiValue": "2027年12月 / 2028年（部分词条仍沿用旧版2027年底目标）",
            "adopted": "J_C_Y114 微博",
        },
        {
            "topic": "20号线分段开通计划与通车年份",
            "jcyValue": "西段(金昌路~上海马戏城)2030年底、东段(江湾镇~新园路)2030年底、中段(虹口凉城路~万安路)2032年底（2026.11.11 综合联调招标）",
            "wikiValue": "整体笼统标注2030年或未分东中西三段",
            "adopted": "J_C_Y114 微博",
        },
        {
            "topic": "13号线西/东延伸开通时间与购车数量",
            "jcyValue": "2027年5月开通（2026.06运营筹备表）；西/东延伸新车减少11列（2026.08.28微博披露）",
            "wikiValue": "2026年底开通 / 仍计原招标30列（24+6）",
            "adopted": "J_C_Y114 微博",
        },
        {
            "topic": "12号线西延伸配车与15号线南延伸购车规模",
            "jcyValue": "12西原18列中12列转配11号线、本线留6列（2026.06车辆表）；15南延伸购车减半至12列（2025.11.07微博）",
            "wikiValue": "未反映转配与减半调整",
            "adopted": "J_C_Y114 微博",
        },
        {
            "topic": "市域嘉闵线预计开通时间",
            "jcyValue": "2028~2029年（2026.11.04 轨道施工招标）",
            "wikiValue": "2027年底或2028年",
            "adopted": "J_C_Y114 微博",
        },
    ]

    # 追加历史已开通上海线路（4条）及环沪已开工城际线路（6条）与配套基地/车辆
    extra_lines, extra_depots, extra_rs = build_extra_lines(segs, stops_by_idx, get_seg, slice_polyline, point_on_polyline)
    lines.extend(extra_lines)
    depots.extend(extra_depots)
    rolling_stock.extend(extra_rs)

    # 合并 2022.06–2025.06 历次历史版本快照（源自 @J_C_Y114 2019–2026 全量 5,445 条微博归档）
    early_snaps = []
    if HIST_OVERLAY_PATH.is_file():
        overlay = json.loads(HIST_OVERLAY_PATH.read_text(encoding="utf-8"))
        early_snaps = overlay.get("earlySnapshots", [])
        early_ids = [s["id"] for s in early_snaps]
        ov_st = overlay.get("stations", {})
        ov_iv = overlay.get("intervals", {})
        ov_dp = overlay.get("depots", {})
        ov_rs = overlay.get("rollingStock", {})
        ov_rn = overlay.get("renovations", {})
        ov_eo = overlay.get("expectedOpen", {})

        iv_alias = {
            "l13w-iv5a": "l13w-iv5",
            "l13w-iv5b": "l13w-iv5",
            "l13w-iv5c": "l13w-iv5",
            "l13e-iv1a": "l13e-iv1",
            "l13e-iv1b": "l13e-iv1",
            "nf-iv5": "nf-iv4",
            "nf-iv6": "nf-iv4",
        }
        line_alias = {"line13w": "line13ext", "line13e": "line13ext"}

        for ln in lines:
            eo_key = ln["id"] if ln["id"] in ov_eo else line_alias.get(ln["id"])
            if eo_key and eo_key in ov_eo:
                merged_eo = {}
                for sid in early_ids:
                    if sid in ov_eo[eo_key]:
                        merged_eo[sid] = ov_eo[eo_key][sid]
                merged_eo.update(ln["expectedOpen"])
                ln["expectedOpen"] = merged_eo
            for st in ln["stations"]:
                if st["id"] in ov_st:
                    merged = {sid: ov_st[st["id"]][sid] for sid in early_ids}
                    merged.update(st["history"])
                    st["history"] = merged
            for iv in ln["intervals"]:
                ik = iv["id"] if iv["id"] in ov_iv else iv_alias.get(iv["id"])
                if ik and ik in ov_iv:
                    merged = {sid: ov_iv[ik][sid] for sid in early_ids}
                    merged.update(iv["history"])
                    iv["history"] = merged
        for dp in depots:
            if dp["id"] in ov_dp:
                merged = {sid: ov_dp[dp["id"]][sid] for sid in early_ids}
                merged.update(dp["history"])
                dp["history"] = merged
        for rs in rolling_stock:
            if rs["id"] in ov_rs:
                merged = {sid: ov_rs[rs["id"]][sid] for sid in early_ids}
                merged.update(rs["history"])
                rs["history"] = merged
        for rn in renovations:
            if rn["id"] in ov_rn:
                merged = {sid: ov_rn[rn["id"]][sid] for sid in early_ids}
                merged.update(rn["history"])
                rn["history"] = merged

    # 合并区间盾构机名称及进场/始发/贯通日期（紧凑裁剪空字段）
    if TBM_OVERLAY_PATH.is_file():
        tbm_ov = json.loads(TBM_OVERLAY_PATH.read_text(encoding="utf-8"))
        tbm_alias = {
            "l13w-iv5a": "l13w-iv5",
            "l13w-iv5b": "l13w-iv5",
            "l13w-iv5c": "l13w-iv5",
            "l13e-iv1a": "l13e-iv1",
            "l13e-iv1b": "l13e-iv1",
        }
        def compact_side(obj):
            return {k: v for k, v in obj.items() if v}
        for ln in lines:
            for iv in ln["intervals"]:
                if iv.get("tbm"):
                    continue
                entry = tbm_ov.get(iv["id"]) or tbm_ov.get(tbm_alias.get(iv["id"], ""))
                if not entry:
                    continue
                up_c = compact_side(entry.get("up") or {})
                dn_c = compact_side(entry.get("down") or {})
                if up_c or dn_c:
                    iv["tbm"] = {"up": up_c, "down": dn_c}

    # 合并工点级精确日期工程事件流与对应 @J_C_Y114 微博归档 ID
    if EVENTS_OVERLAY_PATH.is_file():
        ev_ov = json.loads(EVENTS_OVERLAY_PATH.read_text(encoding="utf-8"))
        ev_lines = ev_ov.get("lines", {})
        ev_st = ev_ov.get("stations", {})
        ev_iv = ev_ov.get("intervals", {})
        ev_dp = ev_ov.get("depots", {})
        ev_rs = ev_ov.get("rollingStock", {})
        ev_rn = ev_ov.get("renovations", {})
        for ln in lines:
            if ln["id"] in ev_lines:
                ln["events"] = ev_lines[ln["id"]]
            for st in ln["stations"]:
                if st["id"] in ev_st:
                    st["events"] = ev_st[st["id"]]
            for iv in ln["intervals"]:
                if iv["id"] in ev_iv:
                    iv["events"] = ev_iv[iv["id"]]
        for dp in depots:
            if dp["id"] in ev_dp:
                dp["events"] = ev_dp[dp["id"]]
        for rs in rolling_stock:
            if rs["id"] in ev_rs:
                rs["events"] = ev_rs[rs["id"]]
        for rn in renovations:
            if rn["id"] in ev_rn:
                rn["events"] = ev_rn[rn["id"]]

    # 附加各线路分段开工里程（部分段开工仅计入已开工分段；全线/分段通车后自动移出在建里程）与关键节点（招标/开工/洞通/轨通/电通/热滑/试运营）
    LINE_SECTIONS = {
        "line21": [
            {"name": "一期（六陈路—东靖路）", "km": 28.0, "start": "2022.01.04"},
            {"name": "东延伸（六陈路—上海东站—T3）", "km": 14.0, "start": "2023.12.28"},
        ],
        "line20": [
            {"name": "一期西段（金昌路—上海马戏城）", "km": 7.2, "start": "2022.12.16"},
            {"name": "一期东段（上海马戏城—共青森林公园）", "km": 12.6, "start": "2024.06.28"},
            {"name": "东延伸（共青森林公园—新园路）", "km": 8.6, "start": "2025.12.26"},
        ],
        "line19": [
            {"name": "先导标段（南/北段先行站）", "km": 15.4, "start": "2023.12.28"},
            {"name": "全线主体标段", "km": 30.8, "start": "2024.12.20"},
        ],
        "jiamin": [
            {"name": "主线（城北路—银都路）", "km": 40.0, "start": "2021.06.28"},
            {"name": "北延伸上海段（城北路—北和公路）", "km": 4.0, "start": "2026.11.19"},
        ],
        "shifanqu": [
            {"name": "先行段（芳乐路—青浦新城）", "km": 25.8, "start": "2022.07.13"},
            {"name": "西段（青浦新城—水乡客厅）", "km": 26.6, "start": "2023.12.15"},
        ],
        "nanfeng": [
            {"name": "一期先行节点（亭林/望园路/滴水湖）", "km": 3.2, "start": "2024.04.15"},
            {"name": "金山段（枫泾—亭林，不含未开工东段）", "km": 30.3, "start": "2026.11.02"},
        ],
        "rtsh_sz": [
            {"name": "苏州东站先导段", "km": 4.0, "start": "2023.06.01"},
            {"name": "苏州北—苏州东已开工段", "km": 20.0, "start": "2026.09.20"},
        ],
        "sxly_js": [
            {"name": "苏州南站预埋先导段", "km": 2.0, "start": "2022.07.13"},
            {"name": "水乡客厅—八坼已开工段", "km": 26.5, "start": "2026.07.04"},
        ],
    }

    LINE_MILESTONES = {
        "line22": [
            {"k": "tender", "label": "招标", "d": "2021.03", "note": "崇明线一期土建施工招标"},
            {"k": "start", "label": "开工", "d": "2021.12.19", "note": "全线开工建设（越江大盾构启动）"},
            {"k": "tunnel", "label": "洞通", "d": "2025.09", "note": "全线区间盾构贯通（含申通号/申崇号）"},
            {"k": "track", "label": "轨通", "d": "2026.04", "note": "全线长轨贯通"},
            {"k": "power", "label": "电通", "d": "2026.06.23", "note": "全线接触网/供电系统电通"},
            {"k": "hot", "label": "热滑", "d": "2026.06", "note": "完成正线热滑及行车指挥权临管"},
            {"k": "open", "label": "试运营", "d": None, "eta": "预计 2026.12"},
        ],
        "line13w": [
            {"k": "tender", "label": "招标", "d": "2021.10.19", "note": "13号线西延伸土建标段招标"},
            {"k": "start", "label": "开工", "d": "2022.06.28", "note": "西延伸正式开工"},
            {"k": "tunnel", "label": "洞通", "d": "2025.12.19", "note": "全线结构及盾构区间贯通"},
            {"k": "track", "label": "轨通", "d": "2026.05", "note": "主变送电与全线短轨贯通"},
            {"k": "power", "label": "电通", "d": "2026.09.07", "note": "高压环网电通+限界检测完成"},
            {"k": "hot", "label": "热滑", "d": None, "eta": "筹备中"},
            {"k": "open", "label": "试运营", "d": None, "eta": "预计 2027.05"},
        ],
        "line13e": [
            {"k": "tender", "label": "招标", "d": "2022.09.13", "note": "13号线东延伸土建招标"},
            {"k": "start", "label": "开工", "d": "2023.05.29", "note": "东延伸进场开工"},
            {"k": "tunnel", "label": "洞通", "d": "2025.12.11", "note": "全线车站封顶及区间洞通"},
            {"k": "track", "label": "轨通", "d": "2026.03.17", "note": "区间铺轨推进并贯通"},
            {"k": "power", "label": "电通", "d": "2026.10.09", "note": "变电所受电及中压环网电通"},
            {"k": "hot", "label": "热滑", "d": None, "eta": "筹备中"},
            {"k": "open", "label": "试运营", "d": None, "eta": "预计 2027.05"},
        ],
        "line21": [
            {"k": "tender", "label": "招标", "d": "2021.11.23", "note": "21号线一期土建施工招标"},
            {"k": "start", "label": "开工", "d": "2022.01.04", "note": "一期开工（2023.12东延伸开工）"},
            {"k": "tunnel", "label": "洞通", "d": "2025.11", "note": "一期全线区间洞通"},
            {"k": "track", "label": "轨通", "d": "2026.11.05", "note": "东靖路—上海东站长轨贯通"},
            {"k": "power", "label": "电通", "d": "2026.08", "note": "一期六陈路—东靖路电通"},
            {"k": "hot", "label": "热滑", "d": "2026.09.30", "note": "六陈路—东靖路热滑并行车临管"},
            {"k": "open", "label": "试运营", "d": None, "eta": "预计 2027.07"},
        ],
        "nanhui_jcl": [
            {"k": "tender", "label": "招标", "d": "2021.12.21", "note": "两港快线（南汇支线）土建招标"},
            {"k": "start", "label": "开工", "d": "2022.01.04", "note": "全线正式开工"},
            {"k": "tunnel", "label": "洞通", "d": "2025.12", "note": "主线高架桥隧全线贯通"},
            {"k": "track", "label": "轨通", "d": "2026.08.26", "note": "正线铺轨贯通"},
            {"k": "power", "label": "电通", "d": "2026.07", "note": "牵引接触网送电受电"},
            {"k": "hot", "label": "热滑", "d": "2026.07.21", "note": "主线完成热滑测试"},
            {"k": "open", "label": "试运营", "d": None, "eta": "预计 2026.12"},
        ],
        "line12w": [
            {"k": "tender", "label": "招标", "d": "2022.10.25", "note": "12号线西延伸土建施工招标"},
            {"k": "start", "label": "开工", "d": "2022.12.16", "note": "西延伸正式开工"},
            {"k": "tunnel", "label": "洞通", "d": None, "eta": "盾构推进中"},
            {"k": "track", "label": "轨通", "d": None},
            {"k": "power", "label": "电通", "d": None},
            {"k": "hot", "label": "热滑", "d": None},
            {"k": "open", "label": "试运营", "d": None, "eta": "预计 2027.12"},
        ],
        "line15s": [
            {"k": "tender", "label": "招标", "d": "2023.09.19", "note": "15号线南延伸土建施工招标"},
            {"k": "start", "label": "开工", "d": "2023.12.24", "note": "南延伸正式开工"},
            {"k": "tunnel", "label": "洞通", "d": None, "eta": "盾构掘进中"},
            {"k": "track", "label": "轨通", "d": None},
            {"k": "power", "label": "电通", "d": None},
            {"k": "hot", "label": "热滑", "d": None},
            {"k": "open", "label": "试运营", "d": None, "eta": "预计 2028.12"},
        ],
        "line23": [
            {"k": "tender", "label": "招标", "d": "2021.11.23", "note": "23号线一期土建招标"},
            {"k": "start", "label": "开工", "d": "2022.06.28", "note": "一期正式开工"},
            {"k": "tunnel", "label": "洞通", "d": None, "eta": "区间冲刺贯通"},
            {"k": "track", "label": "轨通", "d": None, "eta": "龙瑞路已铺轨"},
            {"k": "power", "label": "电通", "d": None},
            {"k": "hot", "label": "热滑", "d": None},
            {"k": "open", "label": "试运营", "d": None, "eta": "预计 2028.06"},
        ],
        "jiamin": [
            {"k": "tender", "label": "招标", "d": "2021.11.17", "note": "主线土建招标（2026.11轨道及北延1标中标）"},
            {"k": "start", "label": "开工", "d": "2021.06.28", "note": "市域嘉闵线先行段开工"},
            {"k": "tunnel", "label": "洞通", "d": None, "eta": "大盾构推进中"},
            {"k": "track", "label": "轨通", "d": None, "eta": "轨道招标中"},
            {"k": "power", "label": "电通", "d": None},
            {"k": "hot", "label": "热滑", "d": None},
            {"k": "open", "label": "试运营", "d": None, "eta": "预计 2027~2028"},
        ],
        "shifanqu": [
            {"k": "tender", "label": "招标", "d": "2022.03.07", "note": "示范区线先行段土建招标"},
            {"k": "start", "label": "开工", "d": "2022.07.13", "note": "上海示范区线开工"},
            {"k": "tunnel", "label": "洞通", "d": None, "eta": "桥隧同步推进"},
            {"k": "track", "label": "轨通", "d": None},
            {"k": "power", "label": "电通", "d": None},
            {"k": "hot", "label": "热滑", "d": None},
            {"k": "open", "label": "试运营", "d": None, "eta": "预计 2028.12"},
        ],
        "line19": [
            {"k": "tender", "label": "招标", "d": "2022.10.17", "note": "19号线土建标段陆续招标"},
            {"k": "start", "label": "开工", "d": "2023.12.28", "note": "先导标段进场开工"},
            {"k": "tunnel", "label": "洞通", "d": None, "eta": "2026.11首区间贯通"},
            {"k": "track", "label": "轨通", "d": None},
            {"k": "power", "label": "电通", "d": None},
            {"k": "hot", "label": "热滑", "d": None},
            {"k": "open", "label": "试运营", "d": None, "eta": "预计 2029~2030"},
        ],
        "line20": [
            {"k": "tender", "label": "招标", "d": "2022.09.13", "note": "20号线一期西段土建招标"},
            {"k": "start", "label": "开工", "d": "2022.12.16", "note": "一期西段开工（东延2025.12开工）"},
            {"k": "tunnel", "label": "洞通", "d": None, "eta": "2026.08首盾构始发"},
            {"k": "track", "label": "轨通", "d": None},
            {"k": "power", "label": "电通", "d": None},
            {"k": "hot", "label": "热滑", "d": None},
            {"k": "open", "label": "试运营", "d": None, "eta": "预计 2029~2032"},
        ],
        "nanfeng": [
            {"k": "tender", "label": "招标", "d": "2023.12.15", "note": "先行段招标（2026.11.12金山段土建招标计划）"},
            {"k": "start", "label": "开工", "d": "2024.04.15", "note": "亭林/望园路先行节点开工"},
            {"k": "tunnel", "label": "洞通", "d": None, "eta": "区间未开工"},
            {"k": "track", "label": "轨通", "d": None},
            {"k": "power", "label": "电通", "d": None},
            {"k": "hot", "label": "热滑", "d": None},
            {"k": "open", "label": "试运营", "d": None, "eta": "预计 2030年"},
        ],
        "line2s": [
            {"k": "tender", "label": "招标", "d": "2024.05", "note": "2号线南延T3预留工程招标"},
            {"k": "start", "label": "开工", "d": "2024.06", "note": "浦东T3同步预留土建开工"},
            {"k": "tunnel", "label": "洞通", "d": None},
            {"k": "track", "label": "轨通", "d": None},
            {"k": "power", "label": "电通", "d": None},
            {"k": "hot", "label": "热滑", "d": None},
            {"k": "open", "label": "试运营", "d": None, "eta": "随浦东T3同步"},
        ],
        "line18p2": [
            {"k": "tender", "label": "招标", "d": "2021.04", "note": "18号线二期土建施工招标"},
            {"k": "start", "label": "开工", "d": "2021.06.28", "note": "二期正式开工"},
            {"k": "tunnel", "label": "洞通", "d": "2024.11", "note": "全线区间双线洞通"},
            {"k": "track", "label": "轨通", "d": "2025.03", "note": "全线长轨贯通"},
            {"k": "power", "label": "电通", "d": "2025.04.25", "note": "全线电通受电"},
            {"k": "hot", "label": "热滑", "d": "2025.06", "note": "完成热滑与联调联试"},
            {"k": "open", "label": "试运营", "d": "2025.12.27", "note": "正式开通初期运营"},
        ],
        "jcl_p1": [
            {"k": "tender", "label": "招标", "d": "2019.06", "note": "市域机场联络线先导标段招标"},
            {"k": "start", "label": "开工", "d": "2019.06.28", "note": "机场联络线正式开工"},
            {"k": "tunnel", "label": "洞通", "d": "2023.11", "note": "首通段盾构隧道全线洞通"},
            {"k": "track", "label": "轨通", "d": "2024.03", "note": "虹桥—浦东T1T2长轨贯通"},
            {"k": "power", "label": "电通", "d": "2024.06", "note": "全线接触网送电成功"},
            {"k": "hot", "label": "热滑", "d": "2024.09", "note": "市域C型动车组联调联试"},
            {"k": "open", "label": "试运营", "d": "2024.12.27", "note": "首通段正式开通初期运营"},
        ],
        "line2w": [
            {"k": "tender", "label": "招标", "d": "2021.05", "note": "2号线西延伸土建招标"},
            {"k": "start", "label": "开工", "d": "2021.06.28", "note": "蟠祥路站开工建设"},
            {"k": "tunnel", "label": "洞通", "d": "2024.02.28", "note": "蟠祥路—国家会展中心双线洞通"},
            {"k": "track", "label": "轨通", "d": "2024.05.13", "note": "西延伸正线轨通"},
            {"k": "power", "label": "电通", "d": "2024.09", "note": "变电所受电及接触网电通"},
            {"k": "hot", "label": "热滑", "d": "2025.06", "note": "完成热滑与贯通演练"},
            {"k": "open", "label": "试运营", "d": "2025.11.01", "note": "正式开通初期运营"},
        ],
        "line17w": [
            {"k": "tender", "label": "招标", "d": "2021.05", "note": "17号线西延伸土建施工招标"},
            {"k": "start", "label": "开工", "d": "2021.06.28", "note": "西岑站高架段开工"},
            {"k": "tunnel", "label": "洞通", "d": "2023.09", "note": "高架桥梁全线贯通合龙"},
            {"k": "track", "label": "轨通", "d": "2023.10.10", "note": "全线铺轨贯通"},
            {"k": "power", "label": "电通", "d": "2024.04.30", "note": "全线接触轨送电电通"},
            {"k": "hot", "label": "热滑", "d": "2024.06", "note": "热滑与上线贯通调试"},
            {"k": "open", "label": "试运营", "d": "2024.11.30", "note": "正式开通初期运营"},
        ],
        "jiafeng": [
            {"k": "tender", "label": "招标", "d": "2022.01.11", "note": "嘉枫线土建施工招标（2026.11装饰安装招标）"},
            {"k": "start", "label": "开工", "d": "2022.10.13", "note": "嘉兴至枫南市域铁路全面开工"},
            {"k": "tunnel", "label": "洞通", "d": None, "eta": "桥隧冲刺贯通"},
            {"k": "track", "label": "轨通", "d": None},
            {"k": "power", "label": "电通", "d": None},
            {"k": "hot", "label": "热滑", "d": None},
            {"k": "open", "label": "试运营", "d": None, "eta": "预计 2028年"},
        ],
        "xitang": [
            {"k": "tender", "label": "招标", "d": "2022.03.15", "note": "嘉善至西塘市域铁路土建招标"},
            {"k": "start", "label": "开工", "d": "2022.07.13", "note": "西塘线开工建设"},
            {"k": "tunnel", "label": "洞通", "d": None, "eta": "干窑大桥合龙/盾构推进"},
            {"k": "track", "label": "轨通", "d": None},
            {"k": "power", "label": "电通", "d": None},
            {"k": "hot", "label": "热滑", "d": None},
            {"k": "open", "label": "试运营", "d": None, "eta": "预计 2028.12"},
        ],
        "sxc_tc": [
            {"k": "tender", "label": "招标", "d": "2022.03.25", "note": "太仓先导段土建施工招标"},
            {"k": "start", "label": "开工", "d": "2024.11.07", "note": "苏锡常城际太仓先导段开工"},
            {"k": "tunnel", "label": "洞通", "d": None, "eta": "苏铁鸿途号已下线"},
            {"k": "track", "label": "轨通", "d": None},
            {"k": "power", "label": "电通", "d": None},
            {"k": "hot", "label": "热滑", "d": None},
            {"k": "open", "label": "试运营", "d": None, "eta": "预计 2028~2030"},
        ],
        "rtsh_hz": [
            {"k": "tender", "label": "招标", "d": "2022.08", "note": "如通苏湖城际湖州段施工招标"},
            {"k": "start", "label": "开工", "d": "2022.09.25", "note": "南浔至长兴段开工"},
            {"k": "tunnel", "label": "洞通", "d": None, "eta": "11/13单线已贯通"},
            {"k": "track", "label": "轨通", "d": None},
            {"k": "power", "label": "电通", "d": None},
            {"k": "hot", "label": "热滑", "d": None},
            {"k": "open", "label": "试运营", "d": None, "eta": "预计 2027~2028"},
        ],
        "rtsh_sz": [
            {"k": "tender", "label": "招标", "d": "2024.09.15", "note": "苏州北—苏州东施工标段招标"},
            {"k": "start", "label": "开工", "d": "2025.04.18", "note": "苏州段开工（苏州东站早先预埋）"},
            {"k": "tunnel", "label": "洞通", "d": None, "eta": "站体施工中"},
            {"k": "track", "label": "轨通", "d": None},
            {"k": "power", "label": "电通", "d": None},
            {"k": "hot", "label": "热滑", "d": None},
            {"k": "open", "label": "试运营", "d": None, "eta": "预计 2029年"},
        ],
        "sxly_js": [
            {"k": "tender", "label": "招标", "d": "2025.04.29", "note": "江苏段土建2~5标招标（2026.07中标）"},
            {"k": "start", "label": "开工", "d": "2022.07.13", "note": "苏州南站先导开工（2026.07全段开工）"},
            {"k": "tunnel", "label": "洞通", "d": None, "eta": "吴江力达号2026.10始发"},
            {"k": "track", "label": "轨通", "d": None},
            {"k": "power", "label": "电通", "d": None},
            {"k": "hot", "label": "热滑", "d": None},
            {"k": "open", "label": "试运营", "d": None, "eta": "预计 2029年"},
        ],
    }

    for ln in lines:
        if ln["id"] in LINE_SECTIONS:
            ln["sections"] = LINE_SECTIONS[ln["id"]]
        if ln["id"] in LINE_MILESTONES:
            ms_list = []
            evs = ln.get("events") or []
            for ms in LINE_MILESTONES[ln["id"]]:
                item = dict(ms)
                if item.get("d"):
                    ym = item["d"][:7]
                    hit = next((e for e in evs if e.get("d", "").startswith(item["d"])), None)
                    if not hit:
                        hit = next((e for e in evs if e.get("d", "").startswith(ym)), None)
                    if hit and hit.get("w"):
                        item["w"] = hit["w"]
                ms_list.append(item)
            ln["milestones"] = ms_list

    return {
        "schema": "sh-metro-construction@1",
        "generatedAt": "2026-11-29",
        "dataCutoff": "2026-11-28",
        "authoritativeSource": {
            "primary": "微博 @J_C_Y114 (UID: 7312394339) 2022.06–2026.06 历次半年度建设进度图与车辆/运营筹备表（全量追溯 5,445 条微博）+ 2026.07–11.28 全量动态",
            "secondary": "中文维基百科上海轨道交通/市域铁路词条（用于线路里程、车辆基地四至与技术参数补充）",
            "conflictRule": "凡信息冲突一律以 @J_C_Y114 微博最新披露为准",
        },
        "snapshots": early_snaps + [
            {"id": "2025-12", "label": "2025年12月", "shortLabel": "2025.12", "note": "J_C_Y114 2025.12 完整进度图基准（13西/东、22号线结构贯通，18二期开通）"},
            {"id": "2026-06", "label": "2026年06月", "shortLabel": "2026.06", "note": "J_C_Y114 2026.06 完整进度图基准（21号线东靖路~上海东站贯通，22号线长轨通+热滑）"},
            {"id": "2026-11", "label": "2026年11月（最新）", "shortLabel": "2026.11", "note": "融合 J_C_Y114 2026.07–11.28 全部192条工程动态与维基补充"},
        ],
        "lines": lines,
        "depots": depots,
        "rollingStock": rolling_stock,
        "renovations": renovations,
        "conflicts": conflicts,
    }


def validate_dataset(ds):
    snap_order = [s["id"] for s in ds["snapshots"]]
    snap_ids = set(snap_order)
    st_rank = {k: i for i, k in enumerate(["unstarted", "site_prep", "enclosure", "excavation", "backfill", "capped", "fitout", "prep_ops", "operating"])}
    iv_rank = {k: i for i, k in enumerate(["not_started", "shaft_ready", "boring", "breakthrough", "track_laid", "energized", "operating"])}
    valid_st = set(st_rank.keys())
    valid_iv = set(iv_rank.keys())
    valid_bore = {"twin", "single_bore_double", "elevated", "open_cut"}

    st_cnt = iv_cnt = twin_cnt = sbd_cnt = elev_cnt = oc_cnt = 0
    for ln in ds["lines"]:
        assert ln["stations"], f"No stations on {ln['id']}"
        for st in ln["stations"]:
            st_cnt += 1
            lon, lat = st["coord"]
            assert 119.8 <= lon <= 122.3 and 30.4 <= lat <= 31.9, f"Bad coord on {st['id']}: {st['coord']}"
            prev_r = -1
            for sid in snap_order:
                val = st["history"][sid]
                assert val in valid_st, f"Bad station status {st['id']}@{sid}: {val}"
                r = st_rank[val]
                assert r >= prev_r, f"Non-monotonic station {st['id']} at {sid}: {val} < prev rank {prev_r}"
                prev_r = r
        for iv in ln["intervals"]:
            iv_cnt += 1
            assert iv["boreType"] in valid_bore, f"Bad boreType on {iv['id']}"
            assert len(iv["coords"]) >= 2, f"Too few coords on {iv['id']}"
            if iv["boreType"] == "twin": twin_cnt += 1
            elif iv["boreType"] == "single_bore_double": sbd_cnt += 1
            elif iv["boreType"] == "elevated": elev_cnt += 1
            else: oc_cnt += 1
            prev_u = prev_d = -1
            for sid in snap_order:
                h = iv["history"][sid]
                assert h["up"] in valid_iv and h["down"] in valid_iv, f"Bad interval status {iv['id']}@{sid}: {h}"
                ru, rd = iv_rank[h["up"]], iv_rank[h["down"]]
                assert ru >= prev_u and rd >= prev_d, f"Non-monotonic interval {iv['id']} at {sid}: {h}"
                prev_u, prev_d = ru, rd
    for dp in ds["depots"]:
        lon, lat = dp["coord"]
        assert 119.8 <= lon <= 122.3 and 30.4 <= lat <= 31.9, f"Bad depot coord {dp['id']}"
        assert len(dp["leadTrack"]) >= 2, f"Bad leadTrack on {dp['id']}"
        prev_r = -1
        for sid in snap_order:
            val = dp["history"][sid]
            assert val in valid_st, f"Bad depot status {dp['id']}@{sid}"
            r = st_rank[val]
            assert r >= prev_r, f"Non-monotonic depot {dp['id']} at {sid}: {val}"
            prev_r = r
    for rs in ds["rollingStock"]:
        for sid in snap_order:
            assert sid in rs["history"], f"Missing rs snapshot {rs['id']}@{sid}"
    for rn in ds["renovations"]:
        for sid in snap_order:
            assert sid in rn["history"], f"Missing reno snapshot {rn['id']}@{sid}"
    print(f"Validated OK: {len(snap_order)} snapshots ({snap_order[0]}..{snap_order[-1]}), {len(ds['lines'])} lines, {st_cnt} stations/shafts, {iv_cnt} intervals "
          f"(twin={twin_cnt}, single_bore_double={sbd_cnt}, elevated={elev_cnt}, open_cut={oc_cnt}), "
          f"{len(ds['depots'])} depots, {len(ds['rollingStock'])} rolling-stock batches, "
          f"{len(ds['renovations'])} renovations, {len(ds['conflicts'])} conflicts.")


def _dp_simplify(pts, tol):
    """Douglas-Peucker 折线抽稀，保持视觉完全一致的同时大幅缩减背景底图体积。"""
    if len(pts) <= 2:
        return pts
    a, b = pts[0], pts[-1]
    dx, dy = b[0] - a[0], b[1] - a[1]
    denom = dx * dx + dy * dy
    max_d2 = -1.0
    idx = 0
    for i in range(1, len(pts) - 1):
        p = pts[i]
        if denom == 0.0:
            d2 = (p[0] - a[0]) ** 2 + (p[1] - a[1]) ** 2
        else:
            t = max(0.0, min(1.0, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / denom))
            px, py = a[0] + t * dx, a[1] + t * dy
            d2 = (p[0] - px) ** 2 + (p[1] - py) ** 2
        if d2 > max_d2:
            max_d2 = d2
            idx = i
    if max_d2 > tol * tol:
        left = _dp_simplify(pts[: idx + 1], tol)
        right = _dp_simplify(pts[idx:], tol)
        return left[:-1] + right
    return [a, b]


def _round_pts(pts, dec=4):
    return [[round(c[0], dec), round(c[1], dec)] for c in pts]


def write_light_basemaps():
    """生成进度页专用的轻量既有线底图与省界底图（零影响规划图原文件，首屏传输减负 >1.2MB）。"""
    if LINES_PATH.is_file():
        fc = json.loads(LINES_PATH.read_text(encoding="utf-8"))
        feats = []
        for f in fc.get("features", []):
            p = f.get("properties") or {}
            if p.get("segStatus") != "existing":
                continue
            geom = f.get("geometry") or {}
            if geom.get("type") == "LineString":
                coords = _round_pts(_dp_simplify(geom["coordinates"], 0.00018), 4)
                feats.append({"type": "Feature", "properties": {}, "geometry": {"type": "LineString", "coordinates": coords}})
            elif geom.get("type") == "MultiLineString":
                mls = [_round_pts(_dp_simplify(part, 0.00018), 4) for part in geom["coordinates"]]
                feats.append({"type": "Feature", "properties": {}, "geometry": {"type": "MultiLineString", "coordinates": mls}})
        out = json.dumps({"type": "FeatureCollection", "features": feats}, separators=(",", ":"))
        OUT_EXISTING_LIGHT.write_text(out, encoding="utf-8")
        print(f"Wrote {OUT_EXISTING_LIGHT.name} ({len(out):,} B, {len(feats)} existing segments)")

    if PROVINCES_PATH.is_file():
        pfc = json.loads(PROVINCES_PATH.read_text(encoding="utf-8"))
        def simp_ring(ring):
            s = _dp_simplify(ring, 0.0022)
            return _round_pts(s if len(s) >= 4 else ring, 4)
        pfeats = []
        for f in pfc.get("features", []):
            g = f.get("geometry") or {}
            t = g.get("type")
            if t == "Polygon":
                ng = {"type": "Polygon", "coordinates": [simp_ring(r) for r in g["coordinates"]]}
            elif t == "MultiPolygon":
                ng = {"type": "MultiPolygon", "coordinates": [[simp_ring(r) for r in poly] for poly in g["coordinates"]]}
            elif t == "LineString":
                ng = {"type": "LineString", "coordinates": _round_pts(_dp_simplify(g["coordinates"], 0.0022), 4)}
            elif t == "MultiLineString":
                ng = {"type": "MultiLineString", "coordinates": [_round_pts(_dp_simplify(part, 0.0022), 4) for part in g["coordinates"]]}
            else:
                ng = g
            pfeats.append({"type": "Feature", "properties": {}, "geometry": ng})
        pout = json.dumps({"type": "FeatureCollection", "features": pfeats}, separators=(",", ":"))
        OUT_PROVINCES_LIGHT.write_text(pout, encoding="utf-8")
        print(f"Wrote {OUT_PROVINCES_LIGHT.name} ({len(pout):,} B)")


def main():
    ds = build_dataset()
    validate_dataset(ds)
    payload = json.dumps(ds, ensure_ascii=False, separators=(",", ":"))
    OUT_DATA.write_text(payload, encoding="utf-8")
    OUT_DOCS.parent.mkdir(parents=True, exist_ok=True)
    OUT_DOCS.write_text(payload, encoding="utf-8")
    print(f"Wrote {OUT_DATA} ({len(payload):,} B) and {OUT_DOCS}")
    write_light_basemaps()


if __name__ == "__main__":
    main()
