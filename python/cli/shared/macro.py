"""宏观月度指标：PPI / M1 / M2 同比（akshare → 统计局/东财）。

为什么单独成文件：`data_complete.py` 已经贴着 500 行有效代码上限（`check_file_length.py`），
而连接口踩坑注释一起搬过来才不会让它超。

**实测的坑**：
- `macro_china_ppi()` 是**新→旧**，首行即最新；`macro_china_ppi_yearly()` 停在 2025-09 且末行是
  NaN，用它拿到的是十年前的数 —— 所以不用它。
- `macro_china_money_supply()` 的同比列名带括号与 `-`（如 `货币(M1)-同比增长`），必须**按列名**取；
  按位置取会把「数量(亿元)」当成同比。
- 取不到就抛异常（不返回空）：`file_cache` 只在正常返回时落盘，返回空会把「没有宏观数据」
  钉住 24 小时（板块那边踩过同一个坑）。
"""

import re

try:
    import akshare as ak
except ImportError:
    ak = None

from .file_cache import file_cache

_MONTH_RE = re.compile(r"(\d{4})年(\d{1,2})月")

# 看一年多一期就够判方向（同月对比 + 趋势），别把 20 年序列塞进工具输出
SERIES_LIMIT = 13


def _yoy_rows(df, column: str):
    """`2026年10月份` + 同比列 → [{"month": "2026-10", "value": 5.7}]，按月份降序。

    日期或数值解不出来的行（包括 NaN）直接丢掉 —— 拿 NaN 去排序会把「最新一期」换成上一期。
    """
    rows = []
    for _, row in df.iterrows():
        matched = _MONTH_RE.search(str(row["月份"]))
        if not matched:
            continue
        try:
            value = float(row[column])
        except (TypeError, ValueError):
            continue
        if value != value:  # NaN
            continue
        month = f"{matched.group(1)}-{int(matched.group(2)):02d}"
        rows.append({"month": month, "value": round(value, 2)})
    rows.sort(key=lambda item: item["month"], reverse=True)
    return rows


@file_cache("macro_indicators", ttl_hours=24)
def fetch_macro_indicators():
    """返回 `{as_of, ppi_as_of, ppi_yoy, m1_yoy, m2_yoy, m1_m2_gap, *_series}`。"""
    if not ak:
        raise RuntimeError("akshare not installed")

    ppi_rows = _yoy_rows(ak.macro_china_ppi(), "当月同比增长")
    supply = ak.macro_china_money_supply()
    m1_rows = _yoy_rows(supply, "货币(M1)-同比增长")
    m2_rows = _yoy_rows(supply, "货币和准货币(M2)-同比增长")
    if not ppi_rows or not m1_rows or not m2_rows:
        raise RuntimeError("macro data empty")

    ppi_series = ppi_rows[:SERIES_LIMIT]
    m1_series = m1_rows[:SERIES_LIMIT]
    m2_series = m2_rows[:SERIES_LIMIT]
    # 两列月份不一致时剪刀差没有意义，给 null 而不是硬减
    same_month = m1_series[0]["month"] == m2_series[0]["month"]
    return {
        "as_of": m1_series[0]["month"],
        "ppi_as_of": ppi_series[0]["month"],
        "ppi_yoy": ppi_series[0]["value"],
        "m1_yoy": m1_series[0]["value"],
        "m2_yoy": m2_series[0]["value"],
        "m1_m2_gap": round(m1_series[0]["value"] - m2_series[0]["value"], 2) if same_month else None,
        "ppi_series": ppi_series,
        "m1_series": m1_series,
        "m2_series": m2_series,
    }
