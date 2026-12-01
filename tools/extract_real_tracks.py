#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""从完整的《上海路轨配置图V1.0b-zh (1).pdf》提取真实尺寸矢量路轨、站台与标注，
精确对齐至 WGS84 真实地理坐标，修复所有裁切斜纹复合站台（含 3/4 号线虹桥路—宝山路共线段），
并结合 docs/net/lines.geojson、timeline.json 与 data/construction_progress.json 生成：
  - data/real_tracks.geojson & docs/net/real_tracks.geojson           (1:1 真实路轨 + 缺口/未绘线路现有配置补全)
  - data/real_platforms.geojson & docs/net/real_platforms.geojson     (1:1 真实尺寸站台多边形，含双色共线站台)
  - data/real_labels.json & docs/net/real_labels.json                 (对齐后的站名/国铁标注 + 校准与统计元信息)
  - data/real_construction_geom.json & docs/net/real_construction_geom.json
      (对齐至真实路轨的在建车站真尺寸多边形 + 站点与区间 cleanly 分离的双线/单线真实区间轨)
"""

import csv
import json
import math
import os
import re
import sys
from collections import Counter, defaultdict
from heapq import heappop, heappush
from pathlib import Path

import numpy as np
import pymupdf

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_PDF = Path(
    os.environ.get("SHMETRO_TRACKMAP_PDF", str(ROOT / "data" / "上海路轨配置图V1.0b-zh.pdf"))
)
MCP_PATH = ROOT / "data" / "manual-control-points.csv"
LINES_PATH = ROOT / "docs" / "net" / "lines.geojson"
STOPS_PATH = ROOT / "docs" / "net" / "stops.geojson"
INDEX_PATH = ROOT / "docs" / "net" / "index.json"
TIMELINE_PATH = ROOT / "docs" / "net" / "timeline.json"
CONSTRUCTION_PATH = ROOT / "data" / "construction_progress.json"

# V1.0b-zh PDF 描边/填充十六进制色 -> 线路元数据映射
COLOR_TO_LINE = {
    "#ea0437": ("l0015", "1号线", "#E4002B", "metro"),
    "#87d300": ("l0016", "2号线", "#97D700", "metro"),
    "#ffd100": ("l0017", "3号线", "#FFD100", "metro"),
    "#4f1f91": ("l0018", "4号线", "#5F259F", "metro"),
    "#a24cc8": ("l0019", "5号线", "#944D9A", "metro"),
    "#d7006c": ("l0020", "6号线", "#D9027D", "metro"),
    "#ff7200": ("l0021", "7号线", "#FF6900", "metro"),
    "#009dd9": ("l0022", "8号线", "#00A3E0", "metro"),
    "#78c7eb": ("l0023", "9号线", "#71C5E8", "metro"),
    "#bca8e6": ("l0025", "10号线", "#C1A7E2", "metro"),
    "#7c2230": ("l0026", "11号线", "#76232F", "metro"),
    "#007b63": ("l0028", "12号线", "#007B5F", "metro"),
    "#f293d1": ("l0029", "13号线", "#EF95CF", "metro"),
    "#7f7800": ("l0030", "14号线", "#827A04", "metro"),
    "#bba786": ("l0013", "15号线", "#BBA786", "metro"),
    "#32d4cb": ("l0031", "16号线", "#2CD5C4", "suburban"),
    "#caaa9f": ("l0032", "17号线", "#C09A8B", "suburban"),
    "#dbad72": ("l0033", "18号线", "#D6A461", "metro"),
    "#48864d": ("l0034", "19号线", "#48864D", "metro"),
    "#325191": ("l0035", "20号线", "#325191", "metro"),
    "#d6c66c": ("l0036", "21号线", "#D6C66C", "metro"),
    "#d3b937": ("l0036", "21号线", "#D6C66C", "metro"),
    "#6bb392": ("l0037", "22号线", "#6BB392", "metro"),
    "#e0815e": ("l0038", "23号线", "#E0815E", "metro"),
    "#266883": ("l0011", "机场联络线", "#266883", "suburban"),
    "#733c54": ("l0056", "嘉闵线", "#733C54", "suburban"),
    "#0033c9": ("l0067", "示范区线", "#0033C9", "suburban"),
    "#009090": ("l0054", "磁浮线", "#008B9A", "suburban"),
    "#898989": ("pujiang", "浦江线", "#9CA3AF", "metro"),
    "#ff0000": ("songjiang_tram", "松江有轨电车", "#DC2626", "tram"),
    "#46837b": ("songjiang_tram", "松江有轨电车", "#46837B", "tram"),
    "#937d6d": ("zhangjiang_tram", "张江有轨电车", "#937D6D", "tram"),
    "#927d6d": ("zhangjiang_tram", "张江有轨电车", "#937D6D", "tram"),
    "#f1c6a6": ("suzhou11", "苏州11号线", "#E3A878", "metro"),
    "#000000": ("national_rail", "国铁 / 金山铁路", "#334155", "rail"),
}

# 阴影/嵌套图案色（仅用于 PDF 内部暗色叠层条纹，不作为独立线路）
DARK_STRIPE_MAP = {
    "#3f000f": "#7c2230",  # 11号线地下叠层暗色
    "#28114c": "#4f1f91",  # 4号线地下叠层暗色
    "#09560a": "#48864d",  # 19号线叠层暗色
    "#15294c": "#325191",  # 20号线叠层暗色
}

# 同组支线映射（让主线 PDF 轨道同时匹配主线与支线分期时间）
GROUP_MEMBERS = {
    "l0025": ["l0025", "l0024"],
    "l0026": ["l0026", "l0027"],
    "l0019": ["l0019", "l0038"],  # 5号线支线存于 l0038 (seg 17..20)
    "l0011": ["l0011", "l0012"],
    "l0067": ["l0067", "l0068", "l0069"],
}

# construction_progress.json 线路 ID -> PDF 线路 ID
CON_LINE_TO_PDF_LID = {
    "line22": "l0037",
    "line13w": "l0029",
    "line13e": "l0029",
    "line21": "l0036",
    "nanhui_jcl": "l0011",
    "line12w": "l0028",
    "line15s": "l0013",
    "line23": "l0038",
    "jiamin": "l0056",
    "shifanqu": "l0067",
    "line19": "l0034",
    "line20": "l0035",
    "line18p2": "l0033",
    "jcl_p1": "l0011",
    "line2w": "l0016",
    "line17w": "l0032",
}

UG_LAYERS = {"UGTracks", "UGTracksBelow", "UGTracksAbove"}
TRACK_LAYERS = {"Tracks"} | UG_LAYERS

R_MERC = 6378137.0
COS_SH = math.cos(math.radians(31.2))
M_PER_DEG_LON = 111320.0 * COS_SH
M_PER_DEG_LAT = 111320.0


def rgb_hex(c):
    if not c:
        return None
    return "#{:02x}{:02x}{:02x}".format(*(max(0, min(255, int(round(x * 255)))) for x in c[:3]))


def wgs_to_merc(lon, lat):
    x = math.radians(lon) * R_MERC
    y = math.log(math.tan(math.pi / 4.0 + math.radians(lat) / 2.0)) * R_MERC
    return x, y


def merc_to_wgs(x, y):
    lon = math.degrees(x / R_MERC)
    lat = math.degrees(2.0 * math.atan(math.exp(y / R_MERC)) - math.pi / 2.0)
    return lon, lat


def dist_m(a, b):
    return math.hypot((a[0] - b[0]) * M_PER_DEG_LON, (a[1] - b[1]) * M_PER_DEG_LAT)


def polyline_len_m(coords):
    return sum(dist_m(coords[i], coords[i + 1]) for i in range(len(coords) - 1))


def clean_station_name(name):
    s = re.sub(r"（.*?）|\(.*?\)", "", str(name or "")).strip()
    if len(s) > 2 and s.endswith("站") and not s.endswith(("火车站", "南站", "东站", "西站", "北站", "机场站")):
        s = s[:-1]
    return s


def sample_cubic(p0, p1, p2, p3, tol=0.22):
    dx, dy = p3[0] - p0[0], p3[1] - p0[1]
    chord = math.hypot(dx, dy)
    if chord < 1e-4:
        return [p0, p3]

    def pt_dist(p):
        return abs((p[0] - p0[0]) * dy - (p[1] - p0[1]) * dx) / chord

    dev = max(pt_dist(p1), pt_dist(p2))
    steps = max(2, min(16, int(math.ceil(math.sqrt(max(0.0, dev) / tol) * 1.5)) + 1))
    if dev < 0.03 and chord < 2.0:
        steps = 2
    pts = [p0]
    for k in range(1, steps):
        t = k / steps
        mt = 1.0 - t
        x = mt**3 * p0[0] + 3 * mt**2 * t * p1[0] + 3 * mt * t**2 * p2[0] + t**3 * p3[0]
        y = mt**3 * p0[1] + 3 * mt**2 * t * p1[1] + 3 * mt * t**2 * p2[1] + t**3 * p3[1]
        pts.append((x, y))
    pts.append(p3)
    return pts


def items_to_polylines(items):
    polylines = []
    cur = []
    for it in items or []:
        op = it[0]
        if op == "l":
            p0 = (float(it[1].x), float(it[1].y))
            p1 = (float(it[2].x), float(it[2].y))
            if cur and math.hypot(cur[-1][0] - p0[0], cur[-1][1] - p0[1]) < 0.08:
                cur.append(p1)
            else:
                if len(cur) >= 2:
                    polylines.append(cur)
                cur = [p0, p1]
        elif op == "c":
            p0 = (float(it[1].x), float(it[1].y))
            p1 = (float(it[2].x), float(it[2].y))
            p2 = (float(it[3].x), float(it[3].y))
            p3 = (float(it[4].x), float(it[4].y))
            pts = sample_cubic(p0, p1, p2, p3)
            if cur and math.hypot(cur[-1][0] - pts[0][0], cur[-1][1] - pts[0][1]) < 0.08:
                cur.extend(pts[1:])
            else:
                if len(cur) >= 2:
                    polylines.append(cur)
                cur = list(pts)
        elif op == "re":
            r = it[1]
            if len(cur) >= 2:
                polylines.append(cur)
                cur = []
            polylines.append([(r.x0, r.y0), (r.x1, r.y0), (r.x1, r.y1), (r.x0, r.y1), (r.x0, r.y0)])
        elif op == "qu":
            q = it[1]
            if len(cur) >= 2:
                polylines.append(cur)
                cur = []
            polylines.append([(q.ul.x, q.ul.y), (q.ur.x, q.ur.y), (q.lr.x, q.lr.y), (q.ll.x, q.ll.y), (q.ul.x, q.ul.y)])
    if len(cur) >= 2:
        polylines.append(cur)
    return polylines


def simplify_wgs_polyline(coords, tol_m=0.8):
    """Douglas-Peucker 简化（米制平面近似），保留全部道岔与弯道精度同时压缩冗余点。"""
    if len(coords) <= 2:
        return coords
    stack = [(0, len(coords) - 1)]
    keep = [False] * len(coords)
    keep[0] = keep[-1] = True
    while stack:
        i0, i1 = stack.pop()
        ax, ay = coords[i0][0] * M_PER_DEG_LON, coords[i0][1] * M_PER_DEG_LAT
        bx, by = coords[i1][0] * M_PER_DEG_LON, coords[i1][1] * M_PER_DEG_LAT
        dx, dy = bx - ax, by - ay
        l2 = dx * dx + dy * dy
        max_d = -1.0
        idx = -1
        for k in range(i0 + 1, i1):
            px, py = coords[k][0] * M_PER_DEG_LON, coords[k][1] * M_PER_DEG_LAT
            if l2 < 1e-9:
                d = math.hypot(px - ax, py - ay)
            else:
                t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / l2))
                d = math.hypot(px - (ax + t * dx), py - (ay + t * dy))
            if d > max_d:
                max_d = d
                idx = k
        if max_d > tol_m and idx > i0:
            keep[idx] = True
            stack.append((i0, idx))
            stack.append((idx, i1))
    return [coords[i] for i in range(len(coords)) if keep[i]]


def split_long_polyline_m(coords, chunk_m=450.0):
    """将长连续 PDF 路轨折线按 ~450m 切分，使分期开通演化能按真实区段逐期点亮。"""
    total = polyline_len_m(coords)
    if total <= chunk_m * 1.35:
        return [coords]
    n_parts = max(2, int(round(total / chunk_m)))
    target_step = total / n_parts
    parts = []
    cur = [coords[0]]
    acc = 0.0
    for i in range(len(coords) - 1):
        a, b = coords[i], coords[i + 1]
        seg = dist_m(a, b)
        if seg < 1e-6:
            continue
        rem_a = a
        rem_seg = seg
        while acc + rem_seg >= target_step and len(parts) < n_parts - 1:
            need = target_step - acc
            frac = max(0.0, min(1.0, need / rem_seg))
            mid = [round(rem_a[0] + frac * (b[0] - rem_a[0]), 5), round(rem_a[1] + frac * (b[1] - rem_a[1]), 5)]
            cur.append(mid)
            if len(cur) >= 2:
                parts.append(cur)
            cur = [mid]
            rem_a = mid
            rem_seg = dist_m(rem_a, b)
            acc = 0.0
        cur.append(b)
        acc += rem_seg
    if len(cur) >= 2:
        parts.append(cur)
    return parts


def split_polygon_half_planes(ring_pts):
    """沿多边形主轴中心线将共享站台精确一分为二，用于 3/4 号线等共线站台双色清晰渲染。"""
    pts = ring_pts[:-1] if len(ring_pts) > 3 and ring_pts[0] == ring_pts[-1] else list(ring_pts)
    if len(pts) < 3:
        return [ring_pts], [ring_pts]
    cx = sum(p[0] for p in pts) / len(pts)
    cy = sum(p[1] for p in pts) / len(pts)
    # 主成分分析求长轴与法向量
    sxx = sum((p[0] - cx) ** 2 for p in pts)
    syy = sum((p[1] - cy) ** 2 for p in pts)
    sxy = sum((p[0] - cx) * (p[1] - cy) for p in pts)
    ang = 0.5 * math.atan2(2.0 * sxy, sxx - syy)
    # 法向量垂直于长轴（切开站台两侧）
    nx, ny = -math.sin(ang), math.cos(ang)

    def clip_side(sign):
        out = []
        n = len(pts)
        for i in range(n):
            a = pts[i]
            b = pts[(i + 1) % n]
            da = ((a[0] - cx) * nx + (a[1] - cy) * ny) * sign
            db = ((b[0] - cx) * nx + (b[1] - cy) * ny) * sign
            if da >= -1e-9:
                out.append(a)
            if (da >= 0) != (db >= 0) and abs(da - db) > 1e-12:
                t = da / (da - db)
                out.append((a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])))
        if len(out) >= 3:
            out.append(out[0])
            return out
        return None

    h1 = clip_side(1.0)
    h2 = clip_side(-1.0)
    return h1, h2


def fit_pdf_to_wgs_affine(page, raw_ext):
    """用 manual-control-points.csv 实测高精度 WGS84 控制点（匹配 V1.0b 地铁站名 size≈3.0 与站台质心）
    求解全局 6 参数仿射变换（PDF pt -> Web Mercator -> WGS84），保持真尺寸轨距与道岔夹角零畸变。"""
    spans = []
    for b in page.get_text("dict")["blocks"]:
        for l in b.get("lines", []):
            for s in l.get("spans", []):
                t = s.get("text", "").strip()
                if t and s["size"] <= 5.5:
                    x0, y0, x1, y1 = s["bbox"]
                    spans.append((t, (x0 + x1) / 2.0, (y0 + y1) / 2.0, round(s["size"], 2)))

    platforms = []
    for d in raw_ext:
        if d.get("layer") not in TRACK_LAYERS:
            continue
        if d.get("type") == "f" and d.get("fill") and not d.get("color"):
            r = d.get("rect")
            hx = rgb_hex(d.get("fill"))
            if (
                r
                and hx not in ("#ffffff", "#46837b", "#ff0000", "#666666")
                and 1.0 < math.hypot(r.width, r.height) < 35.0
                and 0.0 <= r.x0 <= page.rect.width
                and 0.0 <= r.y0 <= page.rect.height
            ):
                platforms.append(((r.x0 + r.x1) / 2.0, (r.y0 + r.y1) / 2.0))

    mcp = []
    with MCP_PATH.open(encoding="utf-8") as f:
        for row in csv.DictReader(f):
            nm = row["station"].strip()
            if not row["lon"] or not row["lat"] or nm in ("东川路", "金山卫"):
                continue
            # V1.0b 地铁标准站名字号为 3.0pt（避开松江有轨电车 2.5pt 同名站）
            cands = [s for s in spans if s[0] == nm and abs(s[3] - 3.0) < 0.35]
            if not cands:
                cands = [s for s in spans if s[0] == nm and s[3] <= 3.5]
            if len(cands) == 1:
                _, sx, sy, _ = cands[0]
                bp = min(platforms, key=lambda p: math.hypot(p[0] - sx, p[1] - sy))
                px, py = (bp[0], bp[1]) if math.hypot(bp[0] - sx, bp[1] - sy) < 30.0 else (sx, sy)
                mcp.append((nm, px, py, float(row["lon"]), float(row["lat"])))

    A = np.array([[m[1], m[2], 1.0] for m in mcp])
    B = np.array([wgs_to_merc(m[3], m[4]) for m in mcp])
    coef, _, _, _ = np.linalg.lstsq(A, B, rcond=None)
    pred = A @ coef
    errs = np.hypot(pred[:, 0] - B[:, 0], pred[:, 1] - B[:, 1]) * COS_SH
    calib_stats = {
        "sourcePdf": "上海路轨配置图V1.0b-zh",
        "controlPoints": len(mcp),
        "medianErrorM": round(float(np.median(errs)), 1),
        "rmsErrorM": round(float(np.sqrt(np.mean(errs**2))), 1),
        "maxErrorM": round(float(np.max(errs)), 1),
        "scaleXmPerPt": round(float(math.hypot(coef[0, 0], coef[0, 1]) * COS_SH), 4),
        "scaleYmPerPt": round(float(math.hypot(coef[1, 0], coef[1, 1]) * COS_SH), 4),
    }

    def pdf_to_wgs(px, py):
        mx = coef[0, 0] * px + coef[1, 0] * py + coef[2, 0]
        my = coef[0, 1] * px + coef[1, 1] * py + coef[2, 1]
        lon, lat = merc_to_wgs(mx, my)
        return [round(lon, 5), round(lat, 5)]

    return pdf_to_wgs, calib_stats, spans


def seg_meta_from_timeline(timeline, line_id, seg_index, seg_status):
    entry = (timeline.get("lines") or {}).get(line_id) or {}
    for r in entry.get("segments", []):
        if r["from"] <= seg_index <= r["to"]:
            return {
                "openTime": float(r.get("time", 2035.0)),
                "open": r.get("open", ""),
                "buildTime": r.get("buildTime"),
                "approveTime": r.get("approveTime"),
                "stage": r.get("stage", "future"),
                "label": r.get("label", ""),
                "handover": r.get("handover"),
            }
    if seg_status == "existing":
        return {"openTime": 2020.0, "open": "已开通", "buildTime": 2016.0, "approveTime": 2014.0, "stage": "opened", "label": "既有段", "handover": None}
    if seg_status == "approved":
        return {"openTime": 2029.99, "open": "近期规划", "buildTime": 2024.0, "approveTime": 2021.5, "stage": "approved", "label": "近期段", "handover": None}
    return {"openTime": 2035.0, "open": "远期规划", "buildTime": None, "approveTime": None, "stage": "future", "label": "远期规划", "handover": None}


def pt_to_polyline_dist_m(pt, coords):
    x, y = pt[0], pt[1]
    best = 1e12
    for i in range(len(coords) - 1):
        ax, ay = coords[i][0], coords[i][1]
        bx, by = coords[i + 1][0], coords[i + 1][1]
        dx, dy = bx - ax, by - ay
        l2 = dx * dx + dy * dy
        t = 0.0 if l2 < 1e-14 else max(0.0, min(1.0, ((x - ax) * dx + (y - ay) * dy) / l2))
        px, py = ax + t * dx, ay + t * dy
        d = math.hypot((x - px) * M_PER_DEG_LON, (y - py) * M_PER_DEG_LAT)
        if d < best:
            best = d
    return best


def project_pt_on_polyline(pt, coords):
    """返回 (best_dist_m, arc_s_m, proj_coord, total_len_m)。"""
    best_d = 1e12
    best_s = 0.0
    best_p = coords[0]
    acc = 0.0
    x, y = pt[0], pt[1]
    for i in range(len(coords) - 1):
        ax, ay = coords[i][0], coords[i][1]
        bx, by = coords[i + 1][0], coords[i + 1][1]
        seg_m = dist_m(coords[i], coords[i + 1])
        dx, dy = bx - ax, by - ay
        l2 = dx * dx + dy * dy
        t = 0.0 if l2 < 1e-14 else max(0.0, min(1.0, ((x - ax) * dx + (y - ay) * dy) / l2))
        px, py = ax + t * dx, ay + t * dy
        d = math.hypot((x - px) * M_PER_DEG_LON, (y - py) * M_PER_DEG_LAT)
        if d < best_d:
            best_d = d
            best_s = acc + t * seg_m
            best_p = [px, py]
        acc += seg_m
    return best_d, best_s, best_p, acc


def slice_polyline_by_m(coords, s0, s1):
    """沿折线弧长 [s0, s1]（米）精确截取子折线；若 s0 > s1 自动反向保证输出方向由 s0 -> s1。"""
    rev = s0 > s1
    lo, hi = (s1, s0) if rev else (s0, s1)
    if hi - lo < 5.0:
        return []
    out = []
    acc = 0.0
    for i in range(len(coords) - 1):
        a, b = coords[i], coords[i + 1]
        seg = dist_m(a, b)
        if seg < 1e-6:
            continue
        seg_end = acc + seg
        if seg_end >= lo and acc <= hi:
            t0 = max(0.0, (lo - acc) / seg)
            t1 = min(1.0, (hi - acc) / seg)
            p0 = [round(a[0] + t0 * (b[0] - a[0]), 5), round(a[1] + t0 * (b[1] - a[1]), 5)]
            p1 = [round(a[0] + t1 * (b[0] - a[0]), 5), round(a[1] + t1 * (b[1] - a[1]), 5)]
            if not out or dist_m(out[-1], p0) > 0.3:
                out.append(p0)
            if dist_m(out[-1], p1) > 0.3:
                out.append(p1)
        acc = seg_end
    if rev:
        out.reverse()
    return out


def trim_polyline_to_station_walls(coords, a_pt, trim_a_m, b_pt, trim_b_m):
    """按距起/终点车站中心的实际距离精准裁切，使区间隧道恰好止于车站端墙；
    若 PDF 轨道在换乘交叉处存在短缺口（端点距站心 > 端墙+18m），则平滑延接至端墙避免断头空白。"""
    if len(coords) < 2:
        return coords
    out = list(coords)
    # 1. 若首端过远（PDF 换乘交叉口断线），沿切线补齐到起点端墙外 6m
    d_start = dist_m(out[0], a_pt)
    if d_start > trim_a_m + 18.0 and d_start < 380.0:
        t = trim_a_m / d_start
        wall_a = [
            round(a_pt[0] + t * (out[0][0] - a_pt[0]), 5),
            round(a_pt[1] + t * (out[0][1] - a_pt[1]), 5),
        ]
        out.insert(0, wall_a)
    # 2. 若尾端过远，平滑补齐到终点端墙外 6m
    d_end = dist_m(out[-1], b_pt)
    if d_end > trim_b_m + 18.0 and d_end < 380.0:
        t = trim_b_m / d_end
        wall_b = [
            round(b_pt[0] + t * (out[-1][0] - b_pt[0]), 5),
            round(b_pt[1] + t * (out[-1][1] - b_pt[1]), 5),
        ]
        out.append(wall_b)

    total = polyline_len_m(out)
    if total < 40.0:
        return out
    # 3. 仅裁切真正落入车站端墙半径内的首尾段
    s_start = 0.0
    if dist_m(out[0], a_pt) < trim_a_m:
        acc = 0.0
        for i in range(len(out) - 1):
            seg = dist_m(out[i], out[i + 1])
            d0 = dist_m(out[i], a_pt)
            d1 = dist_m(out[i + 1], a_pt)
            if d1 >= trim_a_m:
                frac = 0.0 if abs(d1 - d0) < 1e-6 else max(0.0, min(1.0, (trim_a_m - d0) / (d1 - d0)))
                s_start = acc + frac * seg
                break
            acc += seg
    s_end = total
    if dist_m(out[-1], b_pt) < trim_b_m:
        acc = total
        for i in range(len(out) - 1, 0, -1):
            seg = dist_m(out[i - 1], out[i])
            d1 = dist_m(out[i], b_pt)
            d0 = dist_m(out[i - 1], b_pt)
            if d0 >= trim_b_m:
                frac = 0.0 if abs(d0 - d1) < 1e-6 else max(0.0, min(1.0, (trim_b_m - d1) / (d0 - d1)))
                s_end = acc - frac * seg
                break
            acc -= seg
    if s_end - s_start < 25.0:
        return out
    sliced = slice_polyline_by_m(out, s_start, s_end)
    return sliced if len(sliced) >= 2 else out


def offset_polyline_m(coords, offset_meters):
    """按局部法向量将折线在真实 WGS84 米空间平行偏移（左为正，右为负）。"""
    if len(coords) < 2 or abs(offset_meters) < 0.1:
        return coords
    out = []
    n = len(coords)
    for i in range(n):
        if i == 0:
            dx = (coords[1][0] - coords[0][0]) * M_PER_DEG_LON
            dy = (coords[1][1] - coords[0][1]) * M_PER_DEG_LAT
        elif i == n - 1:
            dx = (coords[-1][0] - coords[-2][0]) * M_PER_DEG_LON
            dy = (coords[-1][1] - coords[-2][1]) * M_PER_DEG_LAT
        else:
            dx1 = (coords[i][0] - coords[i - 1][0]) * M_PER_DEG_LON
            dy1 = (coords[i][1] - coords[i - 1][1]) * M_PER_DEG_LAT
            l1 = math.hypot(dx1, dy1) or 1.0
            dx2 = (coords[i + 1][0] - coords[i][0]) * M_PER_DEG_LON
            dy2 = (coords[i + 1][1] - coords[i][1]) * M_PER_DEG_LAT
            l2 = math.hypot(dx2, dy2) or 1.0
            dx, dy = dx1 / l1 + dx2 / l2, dy1 / l1 + dy2 / l2
        ln = math.hypot(dx, dy)
        if ln < 1e-6:
            out.append(coords[i])
            continue
        nx, ny = -dy / ln, dx / ln
        out.append([
            round(coords[i][0] + (nx * offset_meters) / M_PER_DEG_LON, 5),
            round(coords[i][1] + (ny * offset_meters) / M_PER_DEG_LAT, 5),
        ])
    return out


def polygon_metrics_m(rings):
    """给定一个或多个 WGS84 闭合环，返回质心 [lon, lat]、主轴单位向量 (ux, uy) 及半长 halfLenM。"""
    pts = [p for ring in rings for p in (ring[:-1] if len(ring) > 1 and ring[0] == ring[-1] else ring)]
    if not pts:
        return [121.47, 31.22], (1.0, 0.0), 85.0
    cx = sum(p[0] for p in pts) / len(pts)
    cy = sum(p[1] for p in pts) / len(pts)
    mx = [(p[0] - cx) * M_PER_DEG_LON for p in pts]
    my = [(p[1] - cy) * M_PER_DEG_LAT for p in pts]
    sxx = sum(x * x for x in mx)
    syy = sum(y * y for y in my)
    sxy = sum(x * y for x, y in zip(mx, my))
    ang = 0.5 * math.atan2(2.0 * sxy, sxx - syy)
    ux, uy = math.cos(ang), math.sin(ang)
    projs = [x * ux + y * uy for x, y in zip(mx, my)]
    half_len = max(25.0, min(180.0, (max(projs) - min(projs)) * 0.5))
    return [round(cx, 5), round(cy, 5)], (ux, uy), round(half_len, 1)


def make_oriented_box_ring(center, ux, uy, length_m, width_m):
    """按中心、单位方向向量 (ux, uy) 及真实长宽（米）生成 WGS84 闭合矩形环。"""
    hl, hw = length_m * 0.5, width_m * 0.5
    nx, ny = -uy, ux
    cx, cy = center[0], center[1]
    corners = [
        (hl * ux + hw * nx, hl * uy + hw * ny),
        (hl * ux - hw * nx, hl * uy - hw * ny),
        (-hl * ux - hw * nx, -hl * uy - hw * ny),
        (-hl * ux + hw * nx, -hl * uy + hw * ny),
    ]
    ring = [[round(cx + dx / M_PER_DEG_LON, 5), round(cy + dy / M_PER_DEG_LAT, 5)] for dx, dy in corners]
    ring.append(ring[0])
    return ring


def build_pdf_line_graph(polylines):
    """为单条线路的 PDF 真实路轨建图，供跨分段/道岔的区间真实路径检索。"""
    nodes = []  # [lon, lat]
    adj = defaultdict(list)  # u -> [(v, weight_m, edge_id, coords_uv)]
    cell_nodes = defaultdict(list)
    SNAP_M = 28.0
    CELL_LON = 0.0004
    CELL_LAT = 0.00035

    def get_or_add_node(pt):
        gx, gy = int(pt[0] / CELL_LON), int(pt[1] / CELL_LAT)
        best_id = -1
        best_d = SNAP_M
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for nid in cell_nodes.get((gx + dx, gy + dy), ()):
                    d = dist_m(pt, nodes[nid])
                    if d < best_d:
                        best_d = d
                        best_id = nid
        if best_id >= 0:
            return best_id
        nid = len(nodes)
        nodes.append(pt)
        cell_nodes[(gx, gy)].append(nid)
        return nid

    edge_id = 0
    for poly in polylines:
        if len(poly) < 2:
            continue
        # 切分成 <= 300m 边，便于起点/终点精准落网
        chunks = split_long_polyline_m(poly, chunk_m=240.0)
        for ch in chunks:
            u = get_or_add_node(ch[0])
            v = get_or_add_node(ch[-1])
            if u == v:
                continue
            w = max(1.0, polyline_len_m(ch))
            adj[u].append((v, w, edge_id, ch))
            adj[v].append((u, w, edge_id, list(reversed(ch))))
            edge_id += 1
    return nodes, adj


def graph_shortest_path(nodes, adj, start_pt, end_pt, penalize_edges=None, max_radius_m=240.0):
    starts = [i for i, p in enumerate(nodes) if dist_m(p, start_pt) <= max_radius_m]
    ends = {i for i, p in enumerate(nodes) if dist_m(p, end_pt) <= max_radius_m}
    if not starts or not ends:
        return None, set()
    pq = []
    best = {}
    prev = {}
    for s in starts:
        d0 = dist_m(nodes[s], start_pt) * 0.5
        best[s] = d0
        heappush(pq, (d0, s))
    pen = penalize_edges or set()
    target = -1
    straight = max(200.0, dist_m(start_pt, end_pt))
    limit = straight * 2.4 + 600.0
    while pq:
        d, u = heappop(pq)
        if d > best.get(u, 1e18) or d > limit:
            continue
        if u in ends:
            target = u
            break
        for v, w, eid, ch in adj[u]:
            cost = w * (3.5 if eid in pen else 1.0)
            nd = d + cost
            if nd < best.get(v, 1e18):
                best[v] = nd
                prev[v] = (u, eid, ch)
                heappush(pq, (nd, v))
    if target < 0:
        return None, set()
    used = set()
    segs = []
    cur = target
    while cur in prev:
        u, eid, ch = prev[cur]
        used.add(eid)
        segs.append(ch)
        cur = u
    segs.reverse()
    coords = []
    for ch in segs:
        if not coords:
            coords.extend(ch)
        else:
            coords.extend(ch[1:] if dist_m(coords[-1], ch[0]) < 15.0 else ch)
    return coords, used


def extract_real_interval_tracks(a_info, b_info, iv, raw_line_polys, graph_cache):
    """提取两点之间精确对齐、站点端墙裁切且上下行分离的真实路轨坐标。"""
    a_pt, b_pt = a_info["coord"], b_info["coord"]
    straight = dist_m(a_pt, b_pt)
    if straight < 30.0:
        return {"src": "degenerate", "up": [a_pt, b_pt], "down": [a_pt, b_pt]}

    trim_a = a_info["halfLenM"] + 8.0
    trim_b = b_info["halfLenM"] + 8.0

    # 1. 优先从单根连续 PDF 真实路轨中寻找穿过 A 与 B 的双线（V1.0b 主干线大多是完整双轨）
    direct_slices = []
    if raw_line_polys and straight < 22000.0:
        for poly in raw_line_polys:
            if len(poly) < 2:
                continue
            da, sa, _, _ = project_pt_on_polyline(a_pt, poly)
            if da > 210.0:
                continue
            db, sb, _, _ = project_pt_on_polyline(b_pt, poly)
            if db > 210.0:
                continue
            span = abs(sb - sa)
            if span < max(90.0, straight * 0.72) or span > straight * 2.15 + 450.0:
                continue
            sl = slice_polyline_by_m(poly, sa, sb)
            if len(sl) >= 2:
                # 计算相对 A->B 方向的横向偏移符号（左为正=up，右为负=down）
                mid = sl[len(sl) // 2]
                vx = (b_pt[0] - a_pt[0]) * M_PER_DEG_LON
                vy = (b_pt[1] - a_pt[1]) * M_PER_DEG_LAT
                mx = (mid[0] - a_pt[0]) * M_PER_DEG_LON
                my = (mid[1] - a_pt[1]) * M_PER_DEG_LAT
                side_m = (vx * my - vy * mx) / (math.hypot(vx, vy) or 1.0)
                direct_slices.append((da + db, side_m, sl))

    # 筛选最贴合的 2 条平行真实股道（横向间距 >= 2.5m 且 <= 75m）
    if direct_slices:
        direct_slices.sort(key=lambda x: x[0])
        best1 = direct_slices[0]
        best2 = None
        for cand in direct_slices[1:]:
            # 确认不是同一条线（中点或 1/3 点距离 >= 2.5m）
            m1 = best1[2][len(best1[2]) // 2]
            m2 = cand[2][len(cand[2]) // 2]
            sep = dist_m(m1, m2)
            if 2.2 <= sep <= 85.0:
                best2 = cand
                break

        if iv.get("boreType") != "twin":
            s1 = simplify_wgs_polyline(trim_polyline_to_station_walls(best1[2], a_pt, trim_a, b_pt, trim_b), 0.8)
            return {"src": "pdf_single", "up": s1, "down": s1}

        if best2 is not None:
            pair = sorted([best1, best2], key=lambda x: -x[1])  # 左侧为 up，右侧为 down
            up_c = simplify_wgs_polyline(trim_polyline_to_station_walls(pair[0][2], a_pt, trim_a, b_pt, trim_b), 0.8)
            dn_c = simplify_wgs_polyline(trim_polyline_to_station_walls(pair[1][2], a_pt, trim_a, b_pt, trim_b), 0.8)
            return {"src": "pdf_twin", "up": up_c, "down": dn_c}

        # 仅找到 1 根连续 PDF 线：按真实双隧道中心距 14m（±7m）平行展开
        base = simplify_wgs_polyline(trim_polyline_to_station_walls(best1[2], a_pt, trim_a, b_pt, trim_b), 0.8)
        return {
            "src": "pdf_single_offset",
            "up": offset_polyline_m(base, 7.0),
            "down": offset_polyline_m(base, -7.0),
        }

    # 2. 若区间跨了多段 PDF 折线（例如地下转高架或道岔截断），用构图最短路拼接真实双轨
    if raw_line_polys and straight < 22000.0:
        if "graph" not in graph_cache:
            graph_cache["graph"] = build_pdf_line_graph(raw_line_polys)
        nodes, adj = graph_cache["graph"]
        p1, used1 = graph_shortest_path(nodes, adj, a_pt, b_pt, None, 220.0)
        if p1 and len(p1) >= 2 and polyline_len_m(p1) <= straight * 2.2 + 500.0:
            if iv.get("boreType") != "twin":
                s1 = simplify_wgs_polyline(trim_polyline_to_station_walls(p1, a_pt, trim_a, b_pt, trim_b), 0.9)
                return {"src": "pdf_graph_single", "up": s1, "down": s1}
            p2, _ = graph_shortest_path(nodes, adj, a_pt, b_pt, used1, 220.0)
            if p2 and len(p2) >= 2 and polyline_len_m(p2) <= straight * 2.3 + 500.0:
                m1 = p1[len(p1) // 2]
                m2 = p2[len(p2) // 2]
                if 2.2 <= dist_m(m1, m2) <= 90.0:
                    up_c = simplify_wgs_polyline(trim_polyline_to_station_walls(p1, a_pt, trim_a, b_pt, trim_b), 0.9)
                    dn_c = simplify_wgs_polyline(trim_polyline_to_station_walls(p2, a_pt, trim_a, b_pt, trim_b), 0.9)
                    return {"src": "pdf_graph_twin", "up": up_c, "down": dn_c}
            base = simplify_wgs_polyline(trim_polyline_to_station_walls(p1, a_pt, trim_a, b_pt, trim_b), 0.9)
            return {
                "src": "pdf_graph_offset",
                "up": offset_polyline_m(base, 7.0),
                "down": offset_polyline_m(base, -7.0),
            }

    # 3. PDF 未覆盖的线路（南汇支线/南枫线/环沪城际等）：端点无缝锚定到对齐后的车站坐标 + 端墙裁切 + 真尺寸 14m 双线分离
    orig = iv.get("coords") or [a_pt, b_pt]
    if len(orig) < 2:
        orig = [a_pt, b_pt]
    # 沿原折线弧长做线性端点偏移过渡，保持线路曲线形态且首尾精确接入对齐车站
    lens = [0.0]
    for i in range(len(orig) - 1):
        lens.append(lens[-1] + dist_m(orig[i], orig[i + 1]))
    tot = lens[-1] or 1.0
    da0, da1 = a_pt[0] - orig[0][0], a_pt[1] - orig[0][1]
    db0, db1 = b_pt[0] - orig[-1][0], b_pt[1] - orig[-1][1]
    warped = []
    for i, c in enumerate(orig):
        t = lens[i] / tot
        warped.append([
            round(c[0] + (1.0 - t) * da0 + t * db0, 5),
            round(c[1] + (1.0 - t) * da1 + t * db1, 5),
        ])
    trimmed = trim_polyline_to_station_walls(warped, a_pt, trim_a, b_pt, trim_b)
    if iv.get("boreType") == "twin":
        return {
            "src": "aligned_fallback_twin",
            "up": offset_polyline_m(trimmed, 7.0),
            "down": offset_polyline_m(trimmed, -7.0),
        }
    return {"src": "aligned_fallback_single", "up": trimmed, "down": trimmed}


def compute_index_timeline_schedule(lines_fc, index_json, timeline):
    """严格复刻 index.html (src/viewer.js rebuildTimelinePrecomp) 的线路、批次与区间逐站出现顺序，
    确保 trackmap.html 的线路/车站/区间出现顺序与规划开通图 100% 一致。"""
    main_of = {}
    for g in (index_json.get("lineGroups") or []):
        mid = g.get("main")
        for m in g.get("members") or []:
            main_of[m] = mid

    # 组织各线分段（保持 segIndex 升序）
    by_line = defaultdict(list)
    line_meta = {}
    for f in lines_fc["features"]:
        p = f["properties"]
        lid = p["lineId"]
        layer = p.get("layer", "")
        if layer in ("他省", "联络线", "预控通道"):
            continue
        coords = [[round(c[0], 5), round(c[1], 5)] for c in f["geometry"]["coordinates"]]
        if len(coords) < 2:
            continue
        meta = seg_meta_from_timeline(timeline, lid, p["segIndex"], p.get("segStatus", "future"))
        by_line[lid].append({
            "lineId": lid,
            "segIndex": p["segIndex"],
            "name": p.get("name", lid),
            "color": p.get("color", "#888888"),
            "layer": layer,
            "segStatus": p.get("segStatus", "future"),
            "coords": coords,
            "meta": meta,
        })
        if lid not in line_meta:
            line_meta[lid] = {"name": p.get("name", lid), "layer": layer, "color": p.get("color", "#888888")}

    for lid in by_line:
        by_line[lid].sort(key=lambda r: r["segIndex"])

    def line_sort_rank(lid, override_name=None):
        lm = line_meta.get(lid) or {}
        nm = override_name or lm.get("name") or lid
        m = re.match(r"^(\d+)", str(nm))
        if m:
            return (0, int(m.group(1)), nm)
        if lm.get("layer") == "市区线":
            return (1, 0, nm)
        if lm.get("layer") == "市域线":
            return (2, 0, nm)
        return (3, 0, nm)

    raw_batches = []
    for lid, seg_list in by_line.items():
        mid = main_of.get(lid, lid)
        branch_rank = 0 if lid == mid else 1
        main_name = (line_meta.get(mid) or {}).get("name") or (line_meta.get(lid) or {}).get("name") or lid
        i = 0
        while i < len(seg_list):
            j = i
            m0 = seg_list[i]["meta"]
            while (
                j + 1 < len(seg_list)
                and abs(seg_list[j + 1]["meta"]["openTime"] - m0["openTime"]) < 1e-4
                and (seg_list[j + 1]["meta"].get("label") or "") == (m0.get("label") or "")
                and bool(seg_list[j + 1]["meta"].get("handover")) == bool(m0.get("handover"))
            ):
                j += 1
            prev_earlier = i > 0 and seg_list[i - 1]["meta"]["openTime"] < m0["openTime"] - 1e-4
            next_earlier = j + 1 < len(seg_list) and seg_list[j + 1]["meta"]["openTime"] < m0["openTime"] - 1e-4
            reverse_grow = (not prev_earlier) and next_earlier

            ho = m0.get("handover") or None
            eff_main_id = (ho and ho.get("mainId")) or mid
            eff_name = (ho and ho.get("lineName")) or main_name
            eff_label = (ho and ho.get("label")) or m0.get("label") or ""

            items = []
            batch_km = 0.0
            for k in range(j - i + 1):
                idx = (j - k) if reverse_grow else (i + k)
                sg = seg_list[idx]
                c_dir = list(reversed(sg["coords"])) if reverse_grow else list(sg["coords"])
                km = max(0.05, polyline_len_m(c_dir) / 1000.0)
                batch_km += km
                items.append({"sg": sg, "coords": c_dir, "km": km})
            raw_batches.append({
                "key": f"{lid}:{i}-{j}",
                "lineId": lid,
                "mainId": mid,
                "effMainId": eff_main_id,
                "branchRank": branch_rank,
                "lineName": eff_name,
                "sortKey": line_sort_rank(mid, eff_name),
                "color": (line_meta.get(lid) or {}).get("color", "#888888"),
                "openTime": m0["openTime"],
                "openText": m0.get("open", ""),
                "label": eff_label,
                "stage": m0.get("stage", "future"),
                "handover": bool(ho),
                "reverseGrow": reverse_grow,
                "items": items,
                "totalKm": batch_km,
                "firstIdx": items[0]["sg"]["segIndex"],
            })
            i = j + 1

    raw_batches.sort(key=lambda b: (
        b["openTime"],
        b["sortKey"][0],
        b["sortKey"][1],
        b["sortKey"][2],
        b["branchRank"],
        1 if b["handover"] else 0,
        b["firstIdx"],
    ))

    open_groups = []
    for b in raw_batches:
        if open_groups and abs(b["openTime"] - open_groups[-1]["anchor"]) <= 0.025:
            open_groups[-1]["batches"].append(b)
        else:
            open_groups.append({"anchor": b["openTime"], "batches": [b]})

    TIMELINE_MAX_T = 2038.6
    TIMELINE_DRAW_SPAN = 0.48
    seg_timing = {}  # (lineId, segIndex) -> {startTime, endTime, coords_dir, batchKey, openTime, label, stage, buildTime, approveTime, open}
    batches_meta = []

    for gi, grp in enumerate(open_groups):
        T0 = grp["anchor"]
        Tnext = open_groups[gi + 1]["anchor"] if gi + 1 < len(open_groups) else TIMELINE_MAX_T
        gap = max(0.012, Tnext - T0)
        max_win = min(gap * 0.94, max(0.012, gap - 0.003))
        M = len(grp["batches"])
        slot_step = min(TIMELINE_DRAW_SPAN, max_win) if M <= 1 else min(0.42, max_win / M)
        slot_dur = slot_step if M <= 1 else max(0.003, slot_step * 0.90)

        for li, b in enumerate(grp["batches"]):
            slot_start = T0 + li * slot_step
            slot_end = slot_start + slot_dur
            draw_end = slot_start + max(0.002, slot_dur * 0.76)
            draw_span = max(0.002, draw_end - slot_start)
            acc = 0.0
            bb = None
            for it in b["items"]:
                f0 = acc / b["totalKm"] if b["totalKm"] > 0 else 0.0
                acc += it["km"]
                f1 = acc / b["totalKm"] if b["totalKm"] > 0 else 1.0
                st_t = slot_start + f0 * draw_span
                ed_t = slot_start + f1 * draw_span
                sg = it["sg"]
                seg_timing[(sg["lineId"], sg["segIndex"])] = {
                    "startTime": st_t,
                    "endTime": ed_t,
                    "coordsDir": it["coords"],
                    "batchKey": b["key"],
                    "openTime": sg["meta"]["openTime"],
                    "open": sg["meta"].get("open", ""),
                    "buildTime": sg["meta"].get("buildTime"),
                    "approveTime": sg["meta"].get("approveTime"),
                    "stage": sg["meta"].get("stage", "future"),
                    "label": b["label"],
                }
                for c in it["coords"]:
                    if bb is None:
                        bb = [c[0], c[1], c[0], c[1]]
                    else:
                        bb[0] = min(bb[0], c[0]); bb[1] = min(bb[1], c[1])
                        bb[2] = max(bb[2], c[0]); bb[3] = max(bb[3], c[1])
            if b["stage"] in ("opened", "approved", "near_term"):
                batches_meta.append({
                    "key": b["key"],
                    "lineId": b["effMainId"],
                    "lineName": b["lineName"],
                    "label": b["label"],
                    "color": b["color"],
                    "openTime": round(b["openTime"], 4),
                    "openText": b["openText"],
                    "stage": b["stage"],
                    "slotStart": round(slot_start, 5),
                    "drawEndTime": round(draw_end, 5),
                    "dwellEndTime": round(slot_end, 5),
                    "totalKm": round(b["totalKm"], 2),
                    "bbox": [round(x, 4) for x in bb] if bb else None,
                })

    return seg_timing, batches_meta


def main():
    pdf_path = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_PDF
    if not pdf_path.exists():
        raise SystemExit(f"PDF not found: {pdf_path}")

    doc = pymupdf.open(str(pdf_path))
    page = doc[0]
    page_w, page_h = float(page.rect.width), float(page.rect.height)
    raw_ext = page.get_drawings(extended=True)
    pdf_to_wgs, calib_stats, raw_spans = fit_pdf_to_wgs_affine(page, raw_ext)

    lines_fc = json.loads(LINES_PATH.read_text(encoding="utf-8"))
    stops_fc = json.loads(STOPS_PATH.read_text(encoding="utf-8")) if STOPS_PATH.exists() else {"features": []}
    index_json = json.loads(INDEX_PATH.read_text(encoding="utf-8")) if INDEX_PATH.exists() else {}
    timeline = json.loads(TIMELINE_PATH.read_text(encoding="utf-8"))

    # 严格复刻 index.html 的批次与逐站出现时序
    seg_timing, batches_meta = compute_index_timeline_schedule(lines_fc, index_json, timeline)

    # 组织暂缓开通站坐标表（供真实站台与站名标签严格对齐规划开通图暂缓开通顺序）
    deferred_by_line = defaultdict(list)
    deferred_defs = timeline.get("deferredStations") or {}
    for sf in stops_fc.get("features", []):
        sp = sf.get("properties") or {}
        sid = sp.get("sid")
        if sid in deferred_defs:
            dd = deferred_defs[sid]
            deferred_by_line[sp.get("lineId")].append({
                "sid": sid,
                "name": dd.get("name") or sp.get("name", ""),
                "coord": sf["geometry"]["coordinates"],
                "builtTime": float(dd.get("builtTime", 2020.0)),
                "openTime": float(dd.get("openTime", 2020.0)),
                "openDate": dd.get("openDate", ""),
            })

    # 组织现有配置中所有「现状 + 已明确近期」区段（携带精确的 index.html 时序）
    all_timeline_segs_by_line = defaultdict(list)
    existing_segs_by_line = defaultdict(list)
    confirmed_fallback_segs = []
    for f in lines_fc["features"]:
        p = f["properties"]
        lid = p["lineId"]
        layer = p.get("layer", "")
        if layer in ("他省", "联络线", "预控通道"):
            continue
        meta = seg_meta_from_timeline(timeline, lid, p["segIndex"], p.get("segStatus", "future"))
        coords = [[round(c[0], 5), round(c[1], 5)] for c in f["geometry"]["coordinates"]]
        tm = seg_timing.get((lid, p["segIndex"]))
        rec = {
            "lineId": lid,
            "segIndex": p["segIndex"],
            "name": p.get("name", lid),
            "color": p.get("color", "#888888"),
            "layer": layer,
            "segStatus": p.get("segStatus", "future"),
            "coords": coords,
            "coordsDir": tm["coordsDir"] if tm else coords,
            "startTime": tm["startTime"] if tm else meta["openTime"],
            "endTime": tm["endTime"] if tm else meta["openTime"],
            "batchKey": tm["batchKey"] if tm else "",
            "meta": meta,
        }
        all_timeline_segs_by_line[lid].append(rec)
        if meta["stage"] == "opened":
            existing_segs_by_line[lid].append(rec)
        elif meta["stage"] in ("approved", "near_term"):
            confirmed_fallback_segs.append(rec)

    # 0. 先解析扩展绘图树中的 clip 组，精确识别所有条纹复合填充（3/4号线共线站、松江有轨、地下叠层站等）
    clip_stack = []
    clip_children = defaultdict(list)
    clips_by_idx = {}
    for idx, d in enumerate(raw_ext):
        lv = d.get("level", 0)
        while clip_stack and clip_stack[-1][0] >= lv:
            clip_stack.pop()
        if d.get("type") == "clip":
            clips_by_idx[idx] = d
            clip_stack.append((lv, idx))
        elif d.get("type") == "f" and clip_stack:
            clip_children[clip_stack[-1][1]].append((idx, d))

    stripe_clip_ids = set()
    discard_fill_indices = set()
    for ci, ch in clip_children.items():
        cd = clips_by_idx[ci]
        sc = cd.get("scissor")
        # 局部裁切框（非整页画板裁切）且包含 >= 3 个填充子条纹 -> 图案条纹站台
        if sc and max(sc.width, sc.height) < 120.0 and len(ch) >= 3:
            stripe_clip_ids.add(ci)
            for idx, _ in ch:
                discard_fill_indices.add(idx)

    # 1. 提取全部 PDF 1:1 真实路轨线 + 真实站台多边形（含裁切还原的共线双色站台）
    track_features = []
    platform_features = []
    raw_pdf_tracks_by_lid = defaultdict(list)  # 未切分原折线，供在建区间真实双轨匹配
    raw_pdf_plats_by_lid = defaultdict(list)   # 真实站台多边形，供在建车站 1:1 尺寸匹配

    pdf_grid_by_line = defaultdict(set)
    CELL_LON = 0.0032  # ~300m
    CELL_LAT = 0.0027

    def mark_pdf_coverage(lid_key, coords):
        g = pdf_grid_by_line[lid_key]
        for i in range(len(coords)):
            c = coords[i]
            g.add((int(c[0] / CELL_LON), int(c[1] / CELL_LAT)))
            if i + 1 < len(coords):
                c2 = coords[i + 1]
                dm = dist_m(c, c2)
                if dm > 150.0:
                    steps = int(dm // 150.0)
                    for k in range(1, steps + 1):
                        t = k / (steps + 1)
                        lon = c[0] + t * (c2[0] - c[0])
                        lat = c[1] + t * (c2[1] - c[1])
                        g.add((int(lon / CELL_LON), int(lat / CELL_LAT)))

    def match_meta(lid, mid_pt, check_deferred=False):
        if lid == "national_rail":
            return {"openTime": 1990.0, "seqTime": 1990.0, "open": "既有国铁", "buildTime": None, "approveTime": None, "stage": "opened", "label": "国铁干线 / 金山铁路"}
        if lid == "pujiang":
            return {"openTime": 2018.25, "seqTime": 2018.25, "open": "2018-03-31", "buildTime": 2015.0, "approveTime": 2014.0, "stage": "opened", "label": "浦江线"}
        if lid == "songjiang_tram":
            return {"openTime": 2018.98, "seqTime": 2018.98, "open": "2018-12-26", "buildTime": 2015.5, "approveTime": 2014.5, "stage": "opened", "label": "松江有轨电车"}
        if lid == "zhangjiang_tram":
            return {"openTime": 2010.0, "seqTime": 2010.0, "open": "2010-01-01", "buildTime": 2007.9, "approveTime": 2007.0, "stage": "opened", "label": "张江有轨电车"}
        if lid == "suzhou11":
            return {"openTime": 2023.48, "seqTime": 2023.48, "open": "2023-06-24", "buildTime": 2018.9, "approveTime": 2018.6, "stage": "opened", "label": "苏州轨道交通11号线"}
        cands = []
        for mlid in GROUP_MEMBERS.get(lid, [lid]):
            for seg in all_timeline_segs_by_line.get(mlid, []):
                if lid == "l0019" and mlid == "l0038" and not (17 <= seg["segIndex"] <= 20):
                    continue
                if lid == "l0038" and 17 <= seg["segIndex"] <= 20:
                    continue
                cands.append(seg)
        if not cands:
            return {"openTime": 2020.0, "seqTime": 2020.0, "open": "已开通", "buildTime": 2016.0, "approveTime": 2014.0, "stage": "opened", "label": ""}
        best = min(cands, key=lambda r: pt_to_polyline_dist_m(mid_pt, r["coords"]))
        # 沿 index.html 同序同向（含 reverseGrow）折线计算精确逐站推进时刻 seqTime
        _, arc_s, _, tot_m = project_pt_on_polyline(mid_pt, best["coordsDir"])
        u = max(0.0, min(1.0, arc_s / tot_m)) if tot_m > 1e-3 else 0.5
        st_t = float(best["startTime"])
        ed_t = float(best["endTime"])
        seq_t = st_t + u * (ed_t - st_t)
        res = dict(best["meta"])
        res["seqTime"] = seq_t
        res["batchKey"] = best.get("batchKey", "")
        # 5号线平庄公路预留站及平庄公路停车场（奉贤新城以南至30.865°N）随5号线南延伸同期建成，
        # 归入已开通（2018-12-30）而非远期南延伸，确保在演化图及现状视图中完整显示。
        if lid == "l0019" and 30.865 <= mid_pt[1] <= 30.916 and res.get("stage") in ("future", "corridor"):
            res["stage"] = "opened"
            res["openTime"] = 2018.99
            res["seqTime"] = 2019.275
            res["open"] = "2018-12-30"
            res["buildTime"] = 2014.48
            res["approveTime"] = 2011.99
            res["label"] = "5号线南延伸（平庄公路预留站与停车场）"
        if check_deferred:
            for mlid in GROUP_MEMBERS.get(lid, [lid]):
                for dd in deferred_by_line.get(mlid, []):
                    if dist_m(mid_pt, dd["coord"]) < 260.0:
                        res["seqTime"] = dd["openTime"]
                        res["deferred"] = True
                        res["deferredBuilt"] = dd["builtTime"]
                        break
        return res

    clipped_plat_count = 0
    discarded_stripe_count = len(discard_fill_indices)

    def polygon_area_m2(ring_wgs):
        if len(ring_wgs) < 4:
            return 0.0
        acc = 0.0
        for i in range(len(ring_wgs) - 1):
            acc += ring_wgs[i][0] * ring_wgs[i + 1][1] - ring_wgs[i + 1][0] * ring_wgs[i][1]
        return abs(acc) * 0.5 * M_PER_DEG_LON * M_PER_DEG_LAT

    depot_shed_count = 0

    def emit_platform_ring(ring_pdf, lid, lname, lcolor, ug, extra_color=None):
        nonlocal depot_shed_count
        if len(ring_pdf) < 4:
            return
        ring_wgs = [pdf_to_wgs(px, py) for px, py in ring_pdf]
        if ring_wgs[0] != ring_wgs[-1]:
            ring_wgs.append(ring_wgs[0])
        mid_pt = ring_wgs[len(ring_wgs) // 2]
        meta = match_meta(lid, mid_pt, check_deferred=True)
        area_m2 = polygon_area_m2(ring_wgs)
        # 旋转无关面积判定：>= 7500 m² 为车辆段/停车场检修库大屋顶，与普通车站站台（~1000-5000 m²）彻底分离，
        # 避免不透明大色块糊盖梅陇基地等车辆段内部股道与道岔。
        is_shed = area_m2 >= 7500.0
        if is_shed:
            depot_shed_count += 1
        pprops = {
            "lid": lid,
            "name": lname,
            "color": extra_color or lcolor,
            "ug": ug,
            "kind": "depot_shed" if is_shed else "platform",
            "src": "pdf",
            "ot": round(meta["seqTime"], 5),
            "st": meta["stage"],
        }
        if meta.get("deferred") and not is_shed:
            pprops["def"] = 1
            pprops["bt"] = round(float(meta["deferredBuilt"]), 4)
        platform_features.append({
            "type": "Feature",
            "geometry": {"type": "Polygon", "coordinates": [ring_wgs]},
            "properties": pprops,
        })
        if not is_shed:
            raw_pdf_plats_by_lid[lid].append(ring_wgs)

    for idx, d in enumerate(raw_ext):
        lay = d.get("layer")
        if lay not in TRACK_LAYERS:
            continue
        ug = 1 if lay in UG_LAYERS else 0
        tp = d.get("type")

        # A. 还原被 Illustrator 图案条纹裁切的真实站台（3/4号线共线站、松江有轨共线站、地下双线叠层站）
        if idx in stripe_clip_ids:
            sc = d.get("scissor")
            if not sc or sc.x1 < 0 or sc.y1 < 0 or sc.x0 > page_w or sc.y0 > page_h:
                continue
            if math.hypot(sc.width, sc.height) < 1.2 or math.hypot(sc.width, sc.height) > 55.0:
                continue
            child_hexes = []
            for _, ch_d in clip_children[idx]:
                hx = rgb_hex(ch_d.get("fill"))
                if hx in DARK_STRIPE_MAP:
                    hx = DARK_STRIPE_MAP[hx]
                if hx in COLOR_TO_LINE:
                    child_hexes.append(hx)
            if not child_hexes:
                continue
            top_cols = [c for c, _ in Counter(child_hexes).most_common(2)]
            polys = items_to_polylines(d.get("items"))
            for poly in polys:
                if len(poly) < 3:
                    continue
                if poly[0] != poly[-1]:
                    poly = poly + [poly[0]]
                if len(top_cols) == 2 and top_cols[0] != top_cols[1]:
                    # 3/4号线共线站台等：按长轴清晰劈成两半，各自着色，彻底消除条纹溢出
                    h1, h2 = split_polygon_half_planes(poly)
                    info1 = COLOR_TO_LINE[top_cols[0]]
                    info2 = COLOR_TO_LINE[top_cols[1]]
                    if h1:
                        emit_platform_ring(h1, info1[0], info1[1], info1[2], ug)
                    if h2:
                        emit_platform_ring(h2, info2[0], info2[1], info2[2], ug)
                    clipped_plat_count += 1
                else:
                    info = COLOR_TO_LINE[top_cols[0]]
                    emit_platform_ring(poly, info[0], info[1], info[2], ug)
                    clipped_plat_count += 1
            continue

        # B. 丢弃已被上方条纹 clip 替代的原始未裁切大条纹
        if idx in discard_fill_indices:
            continue

        # C. 真实路轨描边线
        if tp in ("s", "fs") and d.get("color"):
            r = d.get("rect")
            if r and (r.x1 < -20 or r.y1 < -20 or r.x0 > page_w + 20 or r.y0 > page_h + 20):
                continue
            hx = rgb_hex(d.get("color"))
            if hx in DARK_STRIPE_MAP:
                hx = DARK_STRIPE_MAP[hx]
            info = COLOR_TO_LINE.get(hx)
            if not info:
                continue
            lid, lname, lcolor, kind = info
            for poly in items_to_polylines(d.get("items")):
                wgs_full = [pdf_to_wgs(px, py) for px, py in poly]
                if len(wgs_full) < 2:
                    continue
                if polyline_len_m(wgs_full) < 4.0:
                    continue
                wgs_simp = simplify_wgs_polyline(wgs_full, 0.75)
                if len(wgs_simp) < 2:
                    continue
                if lid != "national_rail":
                    raw_pdf_tracks_by_lid[lid].append(wgs_simp)
                    mark_pdf_coverage(lid, wgs_simp)
                    for mlid in GROUP_MEMBERS.get(lid, []):
                        mark_pdf_coverage(mlid, wgs_simp)
                    if lid in ("l0017", "l0018"):
                        mark_pdf_coverage("l0017", wgs_simp)
                        mark_pdf_coverage("l0018", wgs_simp)
                # 将超长连续轨按 ~450m 分段，精确挂接每一小段的历史开通年份
                sub_chunks = [wgs_simp] if lid == "national_rail" else split_long_polyline_m(wgs_simp, 450.0)
                for chunk in sub_chunks:
                    mid = chunk[len(chunk) // 2]
                    meta = match_meta(lid, mid)
                    props = {
                        "lid": lid,
                        "name": lname,
                        "color": lcolor,
                        "kind": kind,
                        "src": "pdf",
                        "ug": ug,
                        "ot": round(meta["seqTime"], 5),
                        "st": meta["stage"],
                    }
                    if meta.get("buildTime") is not None:
                        props["bt"] = round(float(meta["buildTime"]), 2)
                    if meta.get("approveTime") is not None:
                        props["at"] = round(float(meta["approveTime"]), 2)
                    if meta.get("open"):
                        props["od"] = meta["open"]
                    if meta.get("label"):
                        props["lbl"] = meta["label"]
                    track_features.append({
                        "type": "Feature",
                        "geometry": {"type": "LineString", "coordinates": chunk},
                        "properties": props,
                    })

        # D. 真实尺寸单色站台多边形（排除画板外杂质、白色遮罩、极小点状铆钉及 16 号线微小高架墩）
        elif tp == "f" and d.get("fill") and not d.get("color"):
            r = d.get("rect")
            if not r or r.x0 < 0 or r.y0 < 0 or r.x1 > page_w or r.y1 > page_h:
                continue
            diag = math.hypot(r.width, r.height)
            if diag < 1.8 or diag > 55.0:
                continue
            hx = rgb_hex(d.get("fill"))
            info = COLOR_TO_LINE.get(hx)
            if not info or info[0] == "national_rail":
                continue
            lid, lname, lcolor, _ = info
            for poly in items_to_polylines(d.get("items")):
                if len(poly) < 3:
                    continue
                if poly[0] != poly[-1]:
                    poly = poly + [poly[0]]
                emit_platform_ring(poly, lid, lname, lcolor, ug)

    # 2. 对 PDF 真正缺失的既有段 & 明确近期未绘段，沿用现有配置补全（300m 栅格覆盖判定）
    def is_covered_by_pdf(lid_key, coords):
        g = pdf_grid_by_line.get(lid_key)
        if not g:
            return False
        samples = [coords[0], coords[len(coords) // 2], coords[-1]]
        if len(coords) >= 5:
            samples.extend([coords[len(coords) // 4], coords[(3 * len(coords)) // 4]])
        hits = 0
        for c in samples:
            gx, gy = int(c[0] / CELL_LON), int(c[1] / CELL_LAT)
            if any((gx + dx, gy + dy) in g for dx in (-1, 0, 1) for dy in (-1, 0, 1)):
                hits += 1
        return hits >= max(2, int(math.ceil(len(samples) * 0.6)))

    fallback_gap_count = 0
    for lid, segs in existing_segs_by_line.items():
        if lid in ("l0009", "l0054"):
            continue
        for seg in segs:
            if not is_covered_by_pdf(lid, seg["coords"]):
                meta = seg["meta"]
                props = {
                    "lid": lid,
                    "name": seg["name"],
                    "color": seg["color"],
                    "kind": "suburban" if seg["layer"] == "市域线" else "metro",
                    "src": "fallback",
                    "ug": 0,
                    "ot": round(meta["openTime"], 2),
                    "st": meta["stage"],
                    "od": meta.get("open", ""),
                    "lbl": meta.get("label", ""),
                }
                if meta.get("buildTime") is not None:
                    props["bt"] = round(float(meta["buildTime"]), 2)
                if meta.get("approveTime") is not None:
                    props["at"] = round(float(meta["approveTime"]), 2)
                track_features.append({
                    "type": "Feature",
                    "geometry": {"type": "LineString", "coordinates": seg["coords"]},
                    "properties": props,
                })
                fallback_gap_count += 1

    fallback_future_count = 0
    for seg in confirmed_fallback_segs:
        lid = seg["lineId"]
        # V1.0b 已绘制了 19/20西中/21一期/22/23/嘉闵/示范区/机场联络线/12西/13西东/18二期：
        # 仅在 PDF 未覆盖的延伸段或新线（南汇/南枫/奉贤/浦南/2南延/20东延/15南延等）补充现有配置
        if is_covered_by_pdf(lid, seg["coords"]):
            continue
        meta = seg["meta"]
        props = {
            "lid": lid,
            "name": seg["name"],
            "color": seg["color"],
            "kind": "suburban" if seg["layer"] == "市域线" else "metro",
            "src": "fallback",
            "ug": 0,
            "ot": round(seg["startTime"], 5),
            "st": meta["stage"],
            "od": meta.get("open", ""),
            "lbl": meta.get("label", ""),
        }
        if meta.get("buildTime") is not None:
            props["bt"] = round(float(meta["buildTime"]), 2)
        if meta.get("approveTime") is not None:
            props["at"] = round(float(meta["approveTime"]), 2)
        track_features.append({
            "type": "Feature",
            "geometry": {"type": "LineString", "coordinates": seg["coords"]},
            "properties": props,
        })
        fallback_future_count += 1

    # 2b. 为所有非远期补全线路/延伸段车站合成沿轨道切线方向的真实尺寸站台与站名标注（PDF 已绘站台处不重复生成）
    existing_plat_centers = []
    for pf in platform_features:
        if pf["properties"].get("kind") == "depot_shed":
            continue
        ring = pf["geometry"]["coordinates"][0]
        cx = sum(c[0] for c in ring) / len(ring)
        cy = sum(c[1] for c in ring) / len(ring)
        existing_plat_centers.append((pf["properties"]["lid"], cx, cy))

    stops_by_lid = defaultdict(list)
    for sf in stops_fc.get("features", []):
        sp = sf.get("properties") or {}
        if sp.get("kind") == "arrow":
            continue
        lid = sp.get("lineId")
        coords = sf.get("geometry", {}).get("coordinates")
        if not lid or not coords or len(coords) < 2:
            continue
        stops_by_lid[lid].append((sp.get("stopIndex", 0), sp.get("name", ""), [round(coords[0], 5), round(coords[1], 5)]))

    fallback_plat_count = 0
    synth_fallback_labels = []
    for lid, st_list in stops_by_lid.items():
        segs_for_line = [s for s in all_timeline_segs_by_line.get(lid, []) if s["meta"]["stage"] in ("opened", "approved", "near_term")]
        if not segs_for_line:
            continue
        st_list.sort(key=lambda x: x[0])
        is_sub = segs_for_line[0]["layer"] == "市域线"
        lcolor = segs_for_line[0]["color"]
        lname = segs_for_line[0]["name"]
        for idx_s, (_, st_name, pt) in enumerate(st_list):
            # 确认该站点确实落在非远期区段上（距最近的非远期区段 <= 350m）
            best_seg = min(segs_for_line, key=lambda r: pt_to_polyline_dist_m(pt, r["coords"]))
            if pt_to_polyline_dist_m(pt, best_seg["coords"]) > 350.0:
                continue
            # 若 PDF 已有 260m 内的站台，跳过不重复生成
            has_pdf_plat = False
            for plid, px, py in existing_plat_centers:
                if dist_m(pt, [px, py]) < 260.0 and (plid == lid or lid in GROUP_MEMBERS.get(plid, ()) or plid in GROUP_MEMBERS.get(lid, ())):
                    has_pdf_plat = True
                    break
            if has_pdf_plat:
                continue
            # 沿局部线路切线方向构造真实尺寸站台矩形（避免站距过大时弦线方向偏离实际股道）
            tx_acc, ty_acc = 0.0, 0.0
            for seg_item in segs_for_line:
                c_pts = seg_item["coords"]
                if len(c_pts) < 2:
                    continue
                for k in range(len(c_pts) - 1):
                    a_p, b_p = c_pts[k], c_pts[k + 1]
                    mid_p = [(a_p[0] + b_p[0]) * 0.5, (a_p[1] + b_p[1]) * 0.5]
                    if dist_m(pt, mid_p) <= 350.0 or dist_m(pt, a_p) <= 220.0 or dist_m(pt, b_p) <= 220.0:
                        sdx = (b_p[0] - a_p[0]) * M_PER_DEG_LON
                        sdy = (b_p[1] - a_p[1]) * M_PER_DEG_LAT
                        slen = math.hypot(sdx, sdy)
                        if slen > 1.0:
                            # Align direction consistently when summing adjacent segments
                            if (tx_acc * sdx + ty_acc * sdy) < 0.0:
                                sdx, sdy = -sdx, -sdy
                            tx_acc += sdx
                            ty_acc += sdy
            if math.hypot(tx_acc, ty_acc) > 1.0:
                dx, dy = tx_acc, ty_acc
            else:
                p_prev = st_list[idx_s - 1][2] if idx_s > 0 else None
                p_next = st_list[idx_s + 1][2] if idx_s + 1 < len(st_list) else None
                if p_prev and p_next:
                    dx = (p_next[0] - p_prev[0]) * M_PER_DEG_LON
                    dy = (p_next[1] - p_prev[1]) * M_PER_DEG_LAT
                elif p_next:
                    dx = (p_next[0] - pt[0]) * M_PER_DEG_LON
                    dy = (p_next[1] - pt[1]) * M_PER_DEG_LAT
                elif p_prev:
                    dx = (pt[0] - p_prev[0]) * M_PER_DEG_LON
                    dy = (pt[1] - p_prev[1]) * M_PER_DEG_LAT
                else:
                    dx, dy = 1.0, 0.0
            nrm = math.hypot(dx, dy) or 1.0
            ux, uy = dx / nrm, dy / nrm
            length_m = 220.0 if is_sub else 180.0
            width_m = 24.0 if is_sub else 20.0
            ring = make_oriented_box_ring(pt, ux, uy, length_m, width_m)
            _, arc_s, _, tot_m = project_pt_on_polyline(pt, best_seg["coordsDir"])
            u = max(0.0, min(1.0, arc_s / tot_m)) if tot_m > 1e-3 else 0.5
            seq_t = float(best_seg["startTime"]) + u * (float(best_seg["endTime"]) - float(best_seg["startTime"]))
            platform_features.append({
                "type": "Feature",
                "geometry": {"type": "Polygon", "coordinates": [ring]},
                "properties": {
                    "lid": lid,
                    "name": lname,
                    "stName": st_name,
                    "color": lcolor,
                    "ug": 0,
                    "kind": "platform",
                    "src": "fallback",
                    "ot": round(seq_t, 5),
                    "st": best_seg["meta"]["stage"],
                },
            })
            existing_plat_centers.append((lid, pt[0], pt[1]))
            fallback_plat_count += 1
            if st_name:
                synth_fallback_labels.append({"name": st_name, "lon": pt[0], "lat": pt[1], "kind": "metro", "ot": round(seq_t, 5)})

    # 3. 提取对齐后的站名与国铁标注（过滤纯数字股道编号与说明性长句）
    def is_station_label(text, size):
        if not text or len(text) > 14:
            return False
        if "-" in text or "—" in text or "–" in text or "～" in text:
            return False
        if not any("\u4e00" <= ch <= "\u9fff" for ch in text):
            return False
        if any(bad in text for bad in ("方向", "预留", "废弃", "车辆", "基地", "停车场", "出入", "专用线", "暂未", "启用", "建设中", "规划中", "更名为", "缺少", "上行", "下行", "图例", "版本", "虚线", "双层", "站台", "渡线", "往", "牵出", "延伸", "折返")):
            return False
        if re.match(r"^(检|洗|临)?\d+", text):
            return False
        return 2.2 <= size <= 5.2

    raw_labels = []
    for t, sx, sy, sz in raw_spans:
        if not is_station_label(t, sz):
            continue
        lon, lat = pdf_to_wgs(sx, sy)
        if not (120.7 <= lon <= 122.2 and 30.6 <= lat <= 31.9):
            continue
        kind = "rail" if sz >= 4.2 else ("tram" if sz < 2.75 else "metro")
        raw_labels.append({"name": t, "lon": lon, "lat": lat, "kind": kind})

    # 同名近距去重（保留地铁优先于有轨/国铁）并绑定与 index.html 一致的开通时刻 + 历史更名
    kind_prio = {"metro": 0, "rail": 1, "tram": 2}
    raw_labels.sort(key=lambda x: (kind_prio.get(x["kind"], 9), x["name"]))
    merged_labels = []
    # 建立站台质心时间索引，精确匹配每个站名标注的最早开通时刻
    plat_times = []
    for pf in platform_features:
        ring = pf["geometry"]["coordinates"][0]
        cx = sum(c[0] for c in ring) / len(ring)
        cy = sum(c[1] for c in ring) / len(ring)
        plat_times.append((cx, cy, pf["properties"]["ot"]))
    renames_map = timeline.get("stationRenames") or {}
    for lb in raw_labels:
        dup = False
        for ex in merged_labels:
            if ex["name"] == lb["name"] and dist_m([ex["lon"], ex["lat"]], [lb["lon"], lb["lat"]]) < 600.0:
                dup = True
                break
        if not dup:
            if lb["kind"] == "rail":
                lb["ot"] = 1990.0
            else:
                near_ots = [ot for cx, cy, ot in plat_times if dist_m([cx, cy], [lb["lon"], lb["lat"]]) < 320.0]
                lb["ot"] = round(min(near_ots), 5) if near_ots else 2020.0
                # 关联历史站名变更（按 index.html stationRenames 严格同步）
                rn = renames_map.get(lb["name"])
                if rn and isinstance(rn, list) and len(rn) >= 2:
                    lb["renames"] = [{"t": r["time"], "n": r["name"]} for r in rn]
            merged_labels.append(lb)
    # 补充规划/在建补全线路的车站站名标注（若 PDF 未含同名近距标注）
    for slb in synth_fallback_labels:
        dup = False
        for ex in merged_labels:
            if ex["name"] == slb["name"] and dist_m([ex["lon"], ex["lat"]], [slb["lon"], slb["lat"]]) < 600.0:
                dup = True
                break
        if not dup:
            rn = renames_map.get(slb["name"])
            if rn and isinstance(rn, list) and len(rn) >= 2:
                slb["renames"] = [{"t": r["time"], "n": r["name"]} for r in rn]
            merged_labels.append(slb)

    # 4. 为施工进度图构建 1:1 真实尺寸车站多边形 + 对齐且站点/区间分离的真实双轨几何
    con_geom = {
        "meta": {"source": "上海路轨配置图V1.0b-zh + construction_progress.json"},
        "pdfCoveredLineIds": sorted(set(CON_LINE_TO_PDF_LID.values())),
        "stations": {},
        "intervals": {},
    }
    con_stats = Counter()

    if CONSTRUCTION_PATH.exists():
        con_data = json.loads(CONSTRUCTION_PATH.read_text(encoding="utf-8"))

        # 将每条线的 PDF 站台多边形按 60m 距离聚类成完整物理车站（合并双侧式站台）
        clusters_by_lid = {}
        for lid, rings in raw_pdf_plats_by_lid.items():
            # 每个 ring 计算质心
            rc = [(polygon_metrics_m([r])[0], r) for r in rings]
            used = [False] * len(rc)
            clusters = []
            for i in range(len(rc)):
                if used[i]:
                    continue
                used[i] = True
                grp = [rc[i][1]]
                queue = [rc[i][0]]
                while queue:
                    cur = queue.pop()
                    for j in range(len(rc)):
                        if not used[j] and dist_m(cur, rc[j][0]) < 65.0:
                            used[j] = True
                            grp.append(rc[j][1])
                            queue.append(rc[j][0])
                ctr, axis, hlen = polygon_metrics_m(grp)
                clusters.append({"coord": ctr, "polygons": grp, "axis": axis, "halfLenM": hlen})
            clusters_by_lid[lid] = clusters

        label_by_clean = defaultdict(list)
        for lb in merged_labels:
            label_by_clean[clean_station_name(lb["name"])].append(lb)

        for ln in con_data.get("lines", []):
            cid = ln["id"]
            pdf_lid = CON_LINE_TO_PDF_LID.get(cid)
            clusters = clusters_by_lid.get(pdf_lid, []) if pdf_lid else []
            raw_polys = raw_pdf_tracks_by_lid.get(pdf_lid, []) if pdf_lid else []
            graph_cache = {}
            used_cluster = set()

            # 4a. 匹配每个在建车站到 PDF 真实站台多边形
            st_aligned = {}
            for st in ln.get("stations", []):
                st_id = st["id"]
                orig_coord = st.get("coord") or [121.47, 31.22]
                is_shaft = st.get("stationType") == "shaft"
                cname = clean_station_name(st.get("name", ""))

                matched_ci = -1
                if clusters and not is_shaft:
                    # 1) 优先按 PDF 站名标注精准定位同线站台簇
                    lbl_hits = [
                        lb for lb in label_by_clean.get(cname, [])
                        if dist_m([lb["lon"], lb["lat"]], orig_coord) < 950.0
                    ]
                    if lbl_hits:
                        lbl = min(lbl_hits, key=lambda l: dist_m([l["lon"], l["lat"]], orig_coord))
                        best_d = 260.0
                        for ci, cl in enumerate(clusters):
                            if ci in used_cluster:
                                continue
                            d = dist_m([lbl["lon"], lbl["lat"]], cl["coord"])
                            if d < best_d:
                                best_d = d
                                matched_ci = ci
                    # 2) 回退到距离原坐标最近的未占用同线站台簇（650m 内）
                    if matched_ci < 0:
                        best_d = 650.0
                        for ci, cl in enumerate(clusters):
                            if ci in used_cluster:
                                continue
                            d = dist_m(orig_coord, cl["coord"])
                            if d < best_d:
                                best_d = d
                                matched_ci = ci

                if matched_ci >= 0:
                    used_cluster.add(matched_ci)
                    cl = clusters[matched_ci]
                    st_aligned[st_id] = {
                        "coord": cl["coord"],
                        "polygons": cl["polygons"],
                        "halfLenM": cl["halfLenM"],
                        "src": "pdf",
                    }
                    con_stats["st_pdf"] += 1
                else:
                    # 若为风井但线上有 PDF 真实轨，将风井坐标贴合到最近的 PDF 轨线上
                    coord = [round(orig_coord[0], 5), round(orig_coord[1], 5)]
                    if raw_polys:
                        best_d = 400.0
                        best_p = None
                        for poly in raw_polys:
                            d, _, p, _ = project_pt_on_polyline(coord, poly)
                            if d < best_d:
                                best_d = d
                                best_p = p
                        if best_p is not None:
                            coord = [round(best_p[0], 5), round(best_p[1], 5)]
                    st_aligned[st_id] = {
                        "coord": coord,
                        "polygons": None,  # 下面按线路切线方向生成真实物理尺寸站体
                        "halfLenM": 20.0 if is_shaft else (110.0 if ln.get("category") in ("市域铁路", "环沪城际") else 90.0),
                        "src": "synth",
                        "isShaft": is_shaft,
                    }
                    con_stats["st_synth"] += 1

            # 4b. 为未命中 PDF 站台的车站/风井按前后站切线方向生成真实物理尺寸矩形站体
            sts = ln.get("stations", [])
            for i, st in enumerate(sts):
                info = st_aligned[st["id"]]
                if info["polygons"] is not None:
                    continue
                p_cur = info["coord"]
                p_prev = st_aligned[sts[i - 1]["id"]]["coord"] if i > 0 else None
                p_next = st_aligned[sts[i + 1]["id"]]["coord"] if i + 1 < len(sts) else None
                if p_prev and p_next:
                    dx = (p_next[0] - p_prev[0]) * M_PER_DEG_LON
                    dy = (p_next[1] - p_prev[1]) * M_PER_DEG_LAT
                elif p_next:
                    dx = (p_next[0] - p_cur[0]) * M_PER_DEG_LON
                    dy = (p_next[1] - p_cur[1]) * M_PER_DEG_LAT
                elif p_prev:
                    dx = (p_cur[0] - p_prev[0]) * M_PER_DEG_LON
                    dy = (p_cur[1] - p_prev[1]) * M_PER_DEG_LAT
                else:
                    dx, dy = 1.0, 0.0
                ln_v = math.hypot(dx, dy) or 1.0
                ux, uy = dx / ln_v, dy / ln_v
                if info.get("isShaft"):
                    length_m, width_m = 40.0, 28.0
                elif ln.get("category") in ("市域铁路", "环沪城际"):
                    length_m, width_m = 220.0, 28.0
                else:
                    length_m, width_m = 180.0, 22.0
                info["polygons"] = [make_oriented_box_ring(p_cur, ux, uy, length_m, width_m)]

            # 保存车站结果
            for st in sts:
                info = st_aligned[st["id"]]
                con_geom["stations"][st["id"]] = {
                    "coord": info["coord"],
                    "polygons": info["polygons"],
                    "halfLenM": info["halfLenM"],
                    "src": info["src"],
                }

            # 建立站名 -> st_aligned 索引
            by_name = {}
            for st in sts:
                by_name[clean_station_name(st.get("name", ""))] = st_aligned[st["id"]]

            # 4c. 为每个区间提取精准对齐、端墙裁切且上下行双轨分离的真实区间路轨
            for idx_iv, iv in enumerate(ln.get("intervals", [])):
                a_info = by_name.get(clean_station_name(iv.get("from", "")))
                b_info = by_name.get(clean_station_name(iv.get("to", "")))
                if not a_info or not b_info:
                    # 兜底按端点坐标寻找最近站
                    ic = iv.get("coords") or []
                    if len(ic) >= 2 and sts:
                        a_st = min(sts, key=lambda s: dist_m(s.get("coord") or ic[0], ic[0]))
                        b_st = min(sts, key=lambda s: dist_m(s.get("coord") or ic[-1], ic[-1]))
                        a_info = st_aligned[a_st["id"]]
                        b_info = st_aligned[b_st["id"]]
                if not a_info or not b_info:
                    continue
                res = extract_real_interval_tracks(a_info, b_info, iv, raw_polys, graph_cache)
                con_geom["intervals"][iv["id"]] = res
                con_stats["iv_" + res["src"]] += 1

    # 5. 写出产物并同步到 data/ 与 docs/net/
    tracks_fc = {"type": "FeatureCollection", "features": track_features}
    plats_fc = {"type": "FeatureCollection", "features": platform_features}
    labels_payload = {
        "calibration": calib_stats,
        "counts": {
            "pdfTracks": sum(1 for f in track_features if f["properties"]["src"] == "pdf"),
            "fallbackExistingGapFills": fallback_gap_count,
            "fallbackConfirmedFuture": fallback_future_count,
            "platforms": len(platform_features),
            "depotSheds": depot_shed_count,
            "fallbackPlatforms": fallback_plat_count,
            "clippedDualPlatforms": clipped_plat_count,
            "discardedStripeArtifacts": discarded_stripe_count,
            "labels": len(merged_labels),
            "timelineBatches": len(batches_meta),
            "constructionStationsPdf": con_stats["st_pdf"],
            "constructionStationsSynth": con_stats["st_synth"],
            "constructionIntervalsPdfTwin": con_stats["iv_pdf_twin"] + con_stats["iv_pdf_graph_twin"],
            "constructionIntervalsPdfOther": con_stats["iv_pdf_single"] + con_stats["iv_pdf_single_offset"] + con_stats["iv_pdf_graph_single"] + con_stats["iv_pdf_graph_offset"],
            "constructionIntervalsFallback": con_stats["iv_aligned_fallback_twin"] + con_stats["iv_aligned_fallback_single"],
        },
        "timelineBatches": batches_meta,
        "labels": merged_labels,
    }

    for out_dir in (ROOT / "data", ROOT / "docs" / "net"):
        out_dir.mkdir(parents=True, exist_ok=True)
        (out_dir / "real_tracks.geojson").write_text(
            json.dumps(tracks_fc, ensure_ascii=False, separators=(",", ":")), encoding="utf-8"
        )
        (out_dir / "real_platforms.geojson").write_text(
            json.dumps(plats_fc, ensure_ascii=False, separators=(",", ":")), encoding="utf-8"
        )
        (out_dir / "real_labels.json").write_text(
            json.dumps(labels_payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8"
        )
        (out_dir / "real_construction_geom.json").write_text(
            json.dumps(con_geom, ensure_ascii=False, separators=(",", ":")), encoding="utf-8"
        )

    print("Calibration:", json.dumps(calib_stats, ensure_ascii=False))
    print("Counts:", json.dumps(labels_payload["counts"], ensure_ascii=False))
    print("Construction breakdown:", dict(con_stats))
    for fn in ("real_tracks.geojson", "real_platforms.geojson", "real_labels.json", "real_construction_geom.json"):
        sz = (ROOT / "data" / fn).stat().st_size / 1024.0
        print(f"  {fn}: {sz:.1f} KB")


if __name__ == "__main__":
    main()
