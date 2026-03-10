#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Smogon Chaos 格式对战统计数据抓取与清洗脚本。
输出极简 JSON，供前端大模型 RAG 使用。
"""

import json
import sys
from pathlib import Path

try:
    import requests
except ImportError:
    print("请先安装 requests: pip install requests")
    sys.exit(1)


# ============ 可配置变量 ============
# 目标数据源 URL（可改为其他月份/格式，如 gen9ou 等）
STATS_URL = "https://www.smogon.com/stats/2024-01/chaos/gen9vgc2024regf-1760.json"
# 保留使用率/数量排名前 N 的宝可梦
TOP_POKEMON = 100
# 每只宝可梦保留的配置数量
TOP_ABILITIES = 3
TOP_ITEMS = 3
TOP_MOVES = 4
TOP_TERA_TYPES = 3
# 输出文件名
OUTPUT_FILE = "vgc_meta_lite.json"
# 请求超时（秒）
REQUEST_TIMEOUT = 30


def fetch_json(url: str) -> dict:
    """下载并解析 JSON，失败时抛出异常或退出。"""
    try:
        resp = requests.get(url, timeout=REQUEST_TIMEOUT)
        resp.raise_for_status()
        return resp.json()
    except requests.exceptions.Timeout:
        print(f"错误: 请求超时（{REQUEST_TIMEOUT}s）")
        sys.exit(1)
    except requests.exceptions.HTTPError as e:
        print(f"错误: HTTP 请求失败 {e.response.status_code} - {url}")
        sys.exit(1)
    except requests.exceptions.RequestException as e:
        print(f"错误: 网络请求失败 - {e}")
        sys.exit(1)
    except json.JSONDecodeError as e:
        print(f"错误: 响应不是合法 JSON - {e}")
        sys.exit(1)


def total_usage(raw: dict) -> float:
    """从 chaos 单只宝可梦数据中得到用于排序的「使用总量」。
    优先用 data 里的 usage（小数），若无则用 Abilities 等计数之和近似。"""
    if "usage" in raw and raw["usage"] is not None:
        return float(raw["usage"])
    total = 0
    for key in ("Abilities", "Items", "Moves", "TeraTypes"):
        if key in raw and isinstance(raw[key], dict):
            total += sum(raw[key].values())
    return total


def top_n(d: dict, n: int) -> list[str]:
    """从 { name: count } 字典中取出使用次数排名前 n 的键（保持原名）。"""
    if not d or not isinstance(d, dict):
        return []
    sorted_items = sorted(d.items(), key=lambda x: (-x[1], x[0]))
    return [k for k, _ in sorted_items[:n]]


def build_lite_meta(full_data: dict) -> dict:
    """从 chaos 的 data 节点构建轻量 meta 字典。"""
    data = full_data.get("data") or {}
    if not data:
        print("警告: 未找到 'data' 节点，返回空结果")

    # 按使用量降序，取前 TOP_POKEMON
    ordered = sorted(
        data.items(),
        key=lambda x: total_usage(x[1]),
        reverse=True,
    )[:TOP_POKEMON]

    result = {}
    for name, raw in ordered:
        if not isinstance(raw, dict):
            continue
        abilities = top_n(raw.get("Abilities") or {}, TOP_ABILITIES)
        items = top_n(raw.get("Items") or {}, TOP_ITEMS)
        moves = top_n(raw.get("Moves") or {}, TOP_MOVES)
        tera = top_n(raw.get("TeraTypes") or {}, TOP_TERA_TYPES)
        result[name.lower()] = {
            "abilities": abilities,
            "items": items,
            "moves": moves,
            "teratypes": tera,
        }
    return result


def main() -> None:
    print(f"正在请求: {STATS_URL}")
    full = fetch_json(STATS_URL)
    print("下载完成，开始清洗...")

    lite = build_lite_meta(full)
    out_path = Path(OUTPUT_FILE)

    try:
        with open(out_path, "w", encoding="utf-8") as f:
            json.dump(lite, f, ensure_ascii=False, indent=2)
    except OSError as e:
        print(f"错误: 无法写入文件 {out_path} - {e}")
        sys.exit(1)

    print(f"已保存: {out_path}（共 {len(lite)} 只宝可梦）")


if __name__ == "__main__":
    main()
