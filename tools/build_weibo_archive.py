#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
1) 归档 @J_C_Y114 全部 5,445 条微博（2019-10-06 至 2026-11-28）到 data/jcy_weibo_archive.json 与 docs/net/jcy_weibo_archive.json；
2) 从微博正文中挖掘精确到日（YYYY.MM.DD）的实际工程作业时间，按线路/车站/区间/基地/车辆/既有线改造建立严格关联的事件流 data/construction_events.json；
3) 生成精确作业时间汇总报告 scratch/jcy_exact_dates_summary.json。
"""

import gzip
import json
import os
import re
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CP_PATH = ROOT / "data" / "construction_progress.json"
OUT_ARCHIVE_DATA = ROOT / "data" / "jcy_weibo_archive.json"
OUT_ARCHIVE_DOCS = ROOT / "docs" / "net" / "jcy_weibo_archive.json"
OUT_EVENTS = ROOT / "data" / "construction_events.json"

SRC_GZ = Path(os.environ.get("JCY_WEIBO_JSONL_GZ", str(ROOT / "data" / "jcy_complete_history.jsonl.gz")))
OUT_SUMMARY = ROOT / "data" / "jcy_exact_dates_summary.json"

B62 = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"


def base62_encode(num: int) -> str:
    if num == 0:
        return "0"
    chars = []
    while num > 0:
        num, rem = divmod(num, 62)
        chars.append(B62[rem])
    return "".join(reversed(chars))


def id_to_mid(idstr: str) -> str:
    """新浪微博标准 7 位分块 base62 mid 编码：https://weibo.com/7312394339/<mid>"""
    s = str(idstr).strip()
    if not s.isdigit():
        return s
    parts = []
    i = len(s)
    while i > 0:
        start = max(0, i - 7)
        chunk = int(s[start:i])
        enc = base62_encode(chunk)
        if start > 0:
            enc = enc.rjust(4, "0")
        parts.append(enc)
        i = start
    return "".join(reversed(parts))


def parse_created_at(s: str) -> str:
    if not s:
        return ""
    if re.match(r"^\d{4}-\d{2}-\d{2}", s):
        return s[:10]
    try:
        return datetime.strptime(s, "%a %b %d %H:%M:%S %z %Y").strftime("%Y-%m-%d")
    except Exception:
        return s[:10]


def clean_headline(text: str, max_len: int = 44) -> str:
    line = text.strip().split("\n")[0].strip()
    line = re.sub(r"#[^#]+#", "", line)
    line = re.sub(r"【[^】]+】", "", line)
    line = re.sub(r"https?://\S+", "", line)
    line = line.replace("·", " ").replace("•", " ")
    line = re.sub(r"\s+", " ", line).strip(" ：:|-")
    if len(line) > max_len:
        line = line[:max_len].rstrip("，、；： ")
    return line


# 工程实际作业动作关键词与分类
WORK_VERBS = [
    ("开通运营", r"开通初期运营|开通运营|正式开通|载客试运营"),
    ("安全评估", r"安全评估|初期运营前"),
    ("联调/热滑", r"热滑|联调联试|行车指挥权临管|上线调试|动车调试"),
    ("电通/送电", r"电通|送电成功|受电成功|变电所受电|接触网受电"),
    ("轨通/铺轨", r"长轨通|短轨通|铺轨|焊轨|限界检测"),
    ("贯通/合龙", r"双线贯通|区间贯通|顺利贯通|全线贯通|洞通|右线贯通|左线贯通|下行.*贯通|上行.*贯通|顺利合龙|合龙|盾构接收"),
    ("盾构始发", r"盾构.*始发|顺利始发|刀盘.*转动|首台盾构始发|顶盾一体机.*始发|始发掘进"),
    ("盾构进场/下井", r"盾构.*下线|盾构.*下井|盾构.*进场|吊装下井|验收进场"),
    ("主体封顶", r"主体结构.*封顶|顺利封顶|全部封顶|顶板.*浇筑|结构封顶|首栋.*封顶"),
    ("基坑封底", r"基坑封底|封底施工|底板.*浇筑|首块底板"),
    ("基坑开挖", r"基坑开挖|开挖施工|土方开挖|沉井.*下沉|开始下沉"),
    ("围护/地墙", r"地下连续墙|地连墙|地墙.*开工|首幅.*入槽|围护结构|咬合桩|钻孔桩|首桩开钻|桩基.*完工|桩基施工|承台.*浇筑|0号块"),
    ("进场开工", r"正式开工|开工仪式|实质性开工|进场施工|全面开工|拨接完成|停运.*改造"),
    ("车辆交付/招标", r"首列车.*交付|全部交付|上线试运营|招标公告|评标结果|中标候选人|选址.*公示|环评.*公示|大修|延寿|声屏障|站台门|屏蔽门|重联|增能|停用改造"),
]

COMPILED_VERBS = [(label, re.compile(pat)) for label, pat in WORK_VERBS]

DATE_FULL_RX = re.compile(r"(20\d{2})\s*[年./-]\s*(\d{1,2})\s*[月./-]\s*(\d{1,2})\s*日?")
DATE_MD_RX = re.compile(r"(?<!\d)(\d{1,2})\s*月\s*(\d{1,2})\s*日")


FUTURE_OPEN_PREFIX = re.compile(r"(?:计划|预计|力争|争取|有望|拟于|将于|目标|冲刺|计划于|预计于)")


def extract_work_date(text: str, post_ymd: str):
    """
    从微博正文中提取精确到 YYYY.MM.DD 的实际作业日期。
    排除“预计202X年X月开通”等未来计划日期，只取位于实际作业句中的有效历史日期。
    返回 (date_str, is_exact_body_date, verb_label)
    """
    verb_label = None
    for lbl, rx in COMPILED_VERBS:
        m = rx.search(text)
        if m:
            if lbl == "开通运营":
                ctx = text[max(0, m.start() - 18):m.start()]
                if FUTURE_OPEN_PREFIX.search(ctx):
                    continue
            verb_label = lbl
            break
    if not verb_label:
        return None, False, None

    try:
        py, pm, pd = [int(x) for x in post_ymd.split("-")]
        post_ord = py * 10000 + pm * 100 + pd
    except Exception:
        return post_ymd.replace("-", "."), False, verb_label

    # 优先在前 260 字正文（通常是主新闻导语）中找精确日期
    head = text[:300]
    candidates = []

    for m in DATE_FULL_RX.finditer(head):
        y, mo, da = int(m.group(1)), int(m.group(2)), int(m.group(3))
        if not (2019 <= y <= 2026 and 1 <= mo <= 12 and 1 <= da <= 31):
            continue
        ctx = head[max(0, m.start() - 10):min(len(head), m.end() + 10)]
        if any(k in ctx for k in ["预计", "计划于", "计划在", "力争", "目标", "工期至"]):
            continue
        cand_ord = y * 10000 + mo * 100 + da
        # 实际施工时间不能明显晚于发博时间（容许+2天如预通知次日开通/停运）
        if cand_ord <= post_ord + 3:
            candidates.append((m.start(), f"{y:04d}.{mo:02d}.{da:02d}"))

    if not candidates:
        for m in DATE_MD_RX.finditer(head):
            mo, da = int(m.group(1)), int(m.group(2))
            if not (1 <= mo <= 12 and 1 <= da <= 31):
                continue
            ctx = head[max(0, m.start() - 10):min(len(head), m.end() + 10)]
            if any(k in ctx for k in ["预计", "计划于", "计划在", "力争", "目标", "拟于"]):
                continue
            y = py - 1 if mo > pm + 1 else py
            cand_ord = y * 10000 + mo * 100 + da
            if cand_ord <= post_ord + 3 and cand_ord >= post_ord - 10000:
                candidates.append((m.start(), f"{y:04d}.{mo:02d}.{da:02d}"))

    if candidates:
        candidates.sort(key=lambda x: x[0])
        return candidates[0][1], True, verb_label

    return post_ymd.replace("-", "."), False, verb_label


# 每条线路的严格匹配正则（防止跨线误匹配同名站如景洪路、张江、东方绿舟、水乡客厅等）
LINE_PATTERNS = {
    "line22": r"22号线|崇明线",
    "line13w": r"13号线西延伸|13西|十三号线西延伸",
    "line13e": r"13号线东延伸|13东|十三号线东延伸",
    "line21": r"21号线|二十一号线",
    "nanhui_jcl": r"南汇支线|两港快线|机场联络线.*后通|浦东3号航站楼|上海东站.*机场联络",
    "line12w": r"12号线西延伸|12西|十二号线西延伸",
    "line15s": r"15号线南延伸|15南|十五号线南延伸",
    "line23": r"23号线|二十三号线",
    "jiamin": r"嘉闵线",
    "shifanqu": r"示范区线",
    "line19": r"19号线|十九号线",
    "line20": r"20号线|二十号线",
    "nanfeng": r"南枫线",
    "line2s": r"2号线南延伸|T4滑行道",
    "line18p2": r"18号线二期|十八号线二期",
    "jcl_p1": r"机场联络线|市域机场线",
    "line2w": r"2号线西延伸|蟠祥路",
    "line17w": r"17号线西延伸|17西",
    "jiafeng": r"嘉枫线|嘉兴至枫南",
    "xitang": r"西塘线|嘉善至西塘",
    "sxc_tc": r"苏锡常|太仓先导段",
    "rtsh_hz": r"如通苏湖.*(湖州|南浔|织里|八里店|桥南|银山|太湖路|图影|洪桥|长兴|天空壹号)",
    "rtsh_sz": r"如通苏湖.*(苏州北|苏州东|苏州园区)|苏州东站.*(封顶|封底|地墙)",
    "sxly_js": r"水乡旅游线",
}

RENO_PATTERNS = {
    "reno-1": r"1号线.*(信号|屏蔽门|站台门|01A02|延寿|锦江乐园|常熟路)",
    "reno-34": r"(3/4号线|3号线|4号线).*(宝山路|TACS|信号|03A01|04A02|延寿|接轨|屏蔽门)",
    "reno-6": r"6号线.*(信号|屏蔽门|站台门|06C01|延寿|港城路)",
    "reno-9": r"9号线.*(道床|大修|09A01|延寿|杨高中路|松江新城|轨行区)",
    "reno-njxl": r"南京西路.*换乘|张园.*换乘",
    "reno-16": r"16号线.*(万祥|增能|直达车|6A-120|购车)",
    "reno-18": r"18号线二期.*(呼兰路|江杨南路|暂缓|开通)",
    "reno-2cbtc": r"2号线.*(CBTC|信号改造|02A01)",
    "reno-5": r"5号线.*(声屏障|闵浦二桥|江川路|莘庄)",
    "reno-10": r"10号线.*江湾体育场|江湾体育场.*(屏蔽门|站台门|改造|停用)",
    "reno-jcl44": r"(机场联络线|市域机场线).*(4\+4|重联|站台门重编)",
}


def strip_paren(name: str) -> str:
    return re.sub(r"（[^）]*）|\([^)]*\)", "", name).strip()


def station_aliases(name: str):
    base = strip_paren(name)
    out = [base]
    m = re.search(r"（([^）]+)）", name)
    if m:
        inner = m.group(1)
        if not any(w in inner for w in ["既有", "暂缓", "预留", "先行", "共站", "衔接", "接嘉闵", "合流"]):
            out.append(inner)
    # 特殊别名
    alias_map = {
        "景洪路": ["华泾"],
        "康文路": ["大康路"],
        "芳乐路": ["前湾公园"],
        "康桥东": ["张江"],
        "浦东1号2号航站楼": ["浦东机场"],
        "浦东3号航站楼": ["T3航站楼"],
        "桥南村": ["桥南"],
        "祥符荡": ["北祥符荡"],
        "嘉兴南": ["嘉兴南站"],
        "新园路": ["北新园路"],
        "三林南": ["三林南站"],
    }
    for k, vs in alias_map.items():
        if base == k:
            out.extend(vs)
    return [x for x in dict.fromkeys(out) if len(x) >= 2]


def main():
    ds = json.loads(CP_PATH.read_text(encoding="utf-8"))

    posts = []
    with gzip.open(SRC_GZ, "rt", encoding="utf-8") as f:
        for line in f:
            if not line.strip():
                continue
            p = json.loads(line)
            pid = str(p.get("idstr") or p.get("id") or "")
            if not pid:
                continue
            ymd = parse_created_at(p.get("created_at", ""))
            txt = (p.get("text") or "").strip()
            posts.append({
                "id": pid,
                "mid": id_to_mid(pid),
                "date": ymd,
                "text": txt,
            })

    posts.sort(key=lambda x: (x["date"], x["id"]))
    print(f"Loaded {len(posts)} JCY posts ({posts[0]['date']} .. {posts[-1]['date']})")

    # 1. 导出全量微博归档 JSON（按 id 索引，前端按需懒加载）
    archive = {
        "uid": "7312394339",
        "screenName": "J_C_Y114",
        "dateRange": [posts[0]["date"], posts[-1]["date"]],
        "count": len(posts),
        "posts": {p["id"]: [p["mid"], p["date"], p["text"]] for p in posts},
    }
    arch_str = json.dumps(archive, ensure_ascii=False, separators=(",", ":"))
    OUT_ARCHIVE_DATA.write_text(arch_str, encoding="utf-8")
    OUT_ARCHIVE_DOCS.write_text(arch_str, encoding="utf-8")
    print(f"Wrote Weibo archive: {len(arch_str):,} B ({archive['count']} posts)")

    # 2. 预编译线路/改造正则
    line_rx = {lid: re.compile(pat) for lid, pat in LINE_PATTERNS.items()}
    reno_rx = {rid: re.compile(pat) for rid, pat in RENO_PATTERNS.items()}

    ev_lines = {}
    ev_stations = {}
    ev_intervals = {}
    ev_depots = {}
    ev_rs = {}
    ev_renos = {}

    exact_date_hits = 0
    exact_by_line = {}

    def add_ev(bucket, key, ev):
        arr = bucket.setdefault(key, [])
        # 去重：同日同微博或同日同标题跳过
        for x in arr:
            if x["w"] == ev["w"] or (x["d"] == ev["d"] and x["m"] == ev["m"]):
                return
        arr.append(ev)

    # 预处理工点别名索引
    line_by_id = {ln["id"]: ln for ln in ds["lines"]}
    st_aliases_by_line = {}
    iv_pairs_by_line = {}
    for ln in ds["lines"]:
        lid = ln["id"]
        st_aliases_by_line[lid] = [(st["id"], station_aliases(st["name"])) for st in ln["stations"]]
        iv_pairs_by_line[lid] = [
            (iv["id"], station_aliases(iv["from"]), station_aliases(iv["to"]), iv.get("tbm"))
            for iv in ln["intervals"]
        ]

    depot_aliases = []
    for dp in ds["depots"]:
        nm = strip_paren(dp["name"])
        kws = [nm]
        for suffix in ["车辆段", "停车场", "动车运用所", "动车所", "车辆基地"]:
            if nm.endswith(suffix) and len(nm) > len(suffix) + 1:
                kws.append(nm[:-len(suffix)] + suffix[:2])
        depot_aliases.append((dp["id"], dp.get("lineIds", []), list(dict.fromkeys(kws))))

    rs_rules = []
    for rs in ds["rollingStock"]:
        kws = [strip_paren(rs["lineName"])]
        if "13A03" in rs["lineName"]:
            kws.append("13A03")
        if "01A02" in rs["lineName"]:
            kws.append("01A02")
        if "03A01" in rs["lineName"]:
            kws.append("03A01")
        if "06C01" in rs["lineName"] or "09A01" in rs["lineName"]:
            kws.extend(["06C01", "09A01"])
        rs_rules.append((rs["id"], rs.get("lineId", ""), kws))

    for p in posts:
        txt = p["text"]
        # 跳过纯月度汇总简报里的长串跨线列举（保留具体单条工点事件 & 线路主简报）
        is_multi_brief = bool(re.search(r"多线路进度简报|前期工作进度表|运营筹备进度表|车辆采购进度表", txt[:60]))

        work_date, is_exact, verb = extract_work_date(txt, p["date"])
        if not verb:
            continue
        headline = clean_headline(txt)
        if not headline:
            continue
        ev_obj = {"d": work_date, "m": verb, "t": headline, "w": p["id"], "x": 1 if is_exact else 0}

        # 匹配既有线改造
        for rid, rx in reno_rx.items():
            if rx.search(txt):
                add_ev(ev_renos, rid, ev_obj)

        # 匹配线路
        matched_lids = [lid for lid, rx in line_rx.items() if rx.search(txt)]
        if not matched_lids:
            continue
        if is_multi_brief and len(matched_lids) > 3:
            continue

        if is_exact:
            exact_date_hits += 1

        head_txt = txt[:220]
        for lid in matched_lids:
            if is_exact:
                exact_by_line.setdefault(lid, []).append({
                    "date": work_date, "postDate": p["date"], "stage": verb,
                    "title": headline, "weiboId": p["id"], "url": f"https://weibo.com/7312394339/{p['mid']}"
                })

            # 线路级大事记（优先精确日期 / 全线节点 / 简报）
            if is_exact or any(k in head_txt for k in ["全线", "首台", "首座", "开通", "简报", "热滑", "长轨通", "电通", "安全评估", "招标"]):
                add_ev(ev_lines, lid, ev_obj)

            # 匹配该线的车站与区间（只在导语前240字内精准匹配站名，避免背景段落误关联）
            st_hits = []
            for st_id, aliases in st_aliases_by_line.get(lid, []):
                if any(a in head_txt for a in aliases):
                    st_hits.append(st_id)
            iv_hits = []
            for iv_id, fa, ta, tbm in iv_pairs_by_line.get(lid, []):
                has_f = any(a in head_txt for a in fa)
                has_t = any(a in head_txt for a in ta)
                has_tbm = False
                if isinstance(tbm, dict):
                    for side in ("up", "down"):
                        nm = (tbm.get(side) or {}).get("name", "")
                        if nm and len(nm) >= 3 and nm in head_txt:
                            has_tbm = True
                if (has_f and has_t) or has_tbm:
                    iv_hits.append(iv_id)

            for iv_id in iv_hits:
                add_ev(ev_intervals, iv_id, ev_obj)
            # 若明确是区间盾构事件，不重复污染两端车站（除非文中明确提到车站封顶/开挖/地墙/封底）
            is_station_work = any(k in head_txt for k in ["站主体", "站基坑", "站地墙", "站地下连续墙", "站封顶", "站封底", "站开挖", "站出入口", "站桩基", "站沉井", "站二期", "站一期", "站正式开工", "换乘通道"])
            if not iv_hits or is_station_work:
                for st_id in st_hits[:3]:
                    add_ev(ev_stations, st_id, ev_obj)

        # 匹配车辆基地
        for dp_id, dp_lids, kws in depot_aliases:
            if any(k in head_txt for k in kws):
                if not dp_lids or any(l in matched_lids for l in dp_lids) or any(k in txt[:80] for k in kws):
                    add_ev(ev_depots, dp_id, ev_obj)

        # 匹配车辆采购
        if any(k in head_txt for k in ["列车", "车辆", "新车", "交付", "中车", "编组", "动车组", "延寿", "13A03", "01A02", "03A01", "06C01", "09A01", "21001"]):
            for rs_id, rs_lid, kws in rs_rules:
                if (rs_lid and rs_lid in matched_lids) or any(k in head_txt for k in kws if len(k) >= 4):
                    add_ev(ev_rs, rs_id, ev_obj)

    # 排序并精简每项最多保留 12 条最有代表性的时间线事件（精确日期优先，确保首条开工与最新进展必保留）
    def trim_events(bucket, max_n=12):
        out = {}
        for k, arr in bucket.items():
            arr.sort(key=lambda e: (e["d"], e["w"]))
            if len(arr) > max_n:
                # 保留最早2条 + 最新4条 + 中间优先 exact 日期均匀抽样
                exact_mid = [e for e in arr[2:-4] if e.get("x")]
                pool = exact_mid if len(exact_mid) >= max_n - 6 else arr[2:-4]
                need = max_n - 6
                if len(pool) > need:
                    step = len(pool) / need
                    picked = [pool[int(i * step)] for i in range(need)]
                else:
                    picked = pool
                arr = arr[:2] + picked + arr[-4:]
            # 移除内部辅助字段 x 节省体积（按日期字段长度即可识别精度，保留 compact 格式）
            out[k] = [{"d": e["d"], "m": e["m"], "t": e["t"], "w": e["w"]} for e in arr]
        return out

    events_out = {
        "lines": trim_events(ev_lines, 16),
        "stations": trim_events(ev_stations, 10),
        "intervals": trim_events(ev_intervals, 10),
        "depots": trim_events(ev_depots, 10),
        "rollingStock": trim_events(ev_rs, 10),
        "renovations": trim_events(ev_renos, 12),
    }

    ev_str = json.dumps(events_out, ensure_ascii=False, separators=(",", ":"))
    OUT_EVENTS.write_text(ev_str, encoding="utf-8")

    # 3. 写出 Item #1 精确作业时间梳理报告
    summary = {
        "totalPostsArchived": len(posts),
        "dateRange": [posts[0]["date"], posts[-1]["date"]],
        "exactBodyDateEventsMatched": exact_date_hits,
        "coverage": {
            "lines": len(events_out["lines"]),
            "stations": len(events_out["stations"]),
            "intervals": len(events_out["intervals"]),
            "depots": len(events_out["depots"]),
            "rollingStock": len(events_out["rollingStock"]),
            "renovations": len(events_out["renovations"]),
        },
        "sampleMidCheck": [
            {"id": posts[-1]["id"], "mid": posts[-1]["mid"], "url": f"https://weibo.com/7312394339/{posts[-1]['mid']}", "date": posts[-1]["date"]}
        ],
        "exactByLine": {
            line_by_id[lid]["name"]: {
                "count": len(arr),
                "earliest": arr[0],
                "latest": arr[-1],
                "highlights": arr[-5:],
            }
            for lid, arr in exact_by_line.items()
            if lid in line_by_id and arr
        },
    }
    OUT_SUMMARY.write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")

    print(f"Wrote {OUT_EVENTS} ({len(ev_str):,} B)")
    print("Coverage:", summary["coverage"], "exactBodyDateEventsMatched:", exact_date_hits)
    print("Sample URL:", summary["sampleMidCheck"][0])


if __name__ == "__main__":
    main()
