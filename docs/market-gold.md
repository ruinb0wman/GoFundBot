# 实时贵金属 (Real-time Precious Metals)

## 一、概述

展示黄金 9999、现货黄金、现货白银三档贵金属的实时价格、涨跌额、涨跌幅。点击黄金/白银卡片弹出历史走势折线图（7/10/30 天可切换，金价图含黄金9999 / 中国黄金 / 周大福三条线，同为元/克）。

## 二、数据流路径

```
GET /api/market/gold/realtime
  → market.routes.ts → fetchGoldRealtime()
    → api.jijinhao.com/quoteCenter/realTime.htm
    → JSONP 解析 → 字段映射 → 返回 + 缓存 60s
  → 前端 goldPoller → MarketOverview 金价卡片渲染

点击卡片 → openGoldHistory()
  → GET /api/market/gold/history?days=N
    → api.jijinhao.com/quoteCenter/history.htm (JO_52683 + JO_42660)
  → 前端 metalChartOption → ECharts 折线图弹窗
```

### 回退方案

**无** — jijinhao 是贵金属行情的唯一数据源，无 ProviderChain 回退。

## 三、关键文件

| 层 | 文件 | 职责 |
|----|------|------|
| Route | `service/src/routes/market.routes.ts:148` | `GET /api/market/gold/history` |
| Route | `service/src/routes/market.routes.ts:156` | `GET /api/market/silver/history` |
| Route | `service/src/routes/market.routes.ts:171` | `GET /api/market/gold/realtime` |
| service | `service/src/services/marketService.ts:633` | `fetchGoldRealtime()` 实时行情 |
| service | `service/src/services/marketService.ts:694` | `getGoldHistory()` 金价历史 |
| service | `service/src/services/marketService.ts:756` | `getSilverHistory()` 银价历史 |
| 缓存 | `service/src/core/cache.ts:178` | `goldRealtime` TTL 60s, `goldHistory` TTL 1h |
| frontend API | `frontend/src/services/api.ts:87-89` | `getGoldRealtime()`, `getGoldHistory()`, `getSilverHistory()` |
| 前端渲染 | `frontend/src/components/MarketOverview.vue:84-98` | gold 卡片模板 |
| 前端 Composable | `frontend/src/composables/useMarketOverview.ts:23-102` | goldPoller、模态框、ECharts option |
| 前端样式 | `frontend/src/components/MarketOverview.css:30-49` | gold 卡片/弹窗样式 |

## 四、API 数据源 — jijinhao

### 4.1 实时行情端点

```
GET https://api.jijinhao.com/quoteCenter/realTime.htm
```

### 4.2 请求参数

| 参数 | 值 | 说明 |
|------|----|------|
| `codes` | `JO_71,JO_92233,JO_92232` | 黄金T+D, 国际黄金, 国际白银 |
| `_` | `Date.now()` | 时间戳防缓存 |

返回格式为 JSONP：`var quote_json = {...}`

### 4.3 字段映射

| jijinhao 字段 | DTO 字段 | 说明 |
|--------------|---------|------|
| `showName` | `name` | 显示名称 |
| `q63` | `price` | 最新价 |
| `q70` | `change` | 涨跌额 |
| `q80` | `change_pct` | 涨跌幅（原始数值，前端 `fmtPercent` 格式化） |
| `q1` | `open` | 今开盘 |
| `q3` | `high` | 最高价 |
| `q4` | `low` | 最低价 |
| `q2` | `prev_close` | 昨收盘 |
| `unit` | `unit` | 计价单位 |

### 4.4 标的代码

| 代码 | 名称（`showName`） | 数据类型 |
|------|------|---------|
| `JO_71` | 黄金9999（`showCode: Au9999`） | 实时 + 历史 |
| `JO_92233` | 现货黄金（`showCode: XAU`） | 实时 |
| `JO_92232` | 现货白银（`showCode: XAG`） | 实时 + 历史 |
| `JO_52683` | 中国黄金基础金价 | 历史（金价走势） |
| `JO_42660` | 接口原名「黄金价格」，项目内标为周大福 | 历史（金价走势） |

> 代码里的 `codeMap` 把 `JO_71` 回落成「黄金T+D」，但接口实际返回的 `showName` 是「黄金9999」；取的是 `d.showName || codeMap[code]`。

### 4.5 历史数据端点

```
GET https://api.jijinhao.com/quoteCenter/history.htm
```

| 参数 | 值 | 说明 |
|------|----|------|
| `code` | `JO_71` / `JO_52683` / `JO_42660` / `JO_92233` / `JO_92232` | 标的代码（`JO_92233` = 现货黄金，美元/盎司） |
| `style` | `3` | 数据样式 |
| `pageSize` | `7` / `10` / `30` | 天数 |
| `needField` | `128,129,70` (金) / `70` (银) | 返回字段 |

返回同样为 JSONP 格式。

**四个金价序列的日历并不一致**（Au9999 会缺某些交易日、品牌金价缺盘中 bar、现货黄金周末无 bar），所以 `getGoldHistory` 是**按日期合并**而不是按下标配对，某序列当天没数据时对应字段缺省。

**现货黄金（`JO_92233`）在图表里折算成元/克**（卡片仍按 `美元/盎司` 展示，那是它的原生报价）：

- 折算：`元/克 = 美元/盎司 × USD/CNY ÷ 31.1034768`，字段 `spot_gold_cny_price`（原始美元价另存 `spot_gold_price`）
- 汇率源：新浪 `hq.sinajs.cn/list=fx_susdcny`（在岸人民币即期，GBK，字段 `[8]` = 最新价）—— 东财 push2 的外汇 secid（`119.USDCNY` 等）实测全部取不到数。汇率缓存 1h（`gold:usdcny`），且**只有当前值没有历史**，所以整条折算线用的是同一个汇率（一周内误差 <1%）
- 换算完的量级先验证过：2026-10-30 现货 4020.5 美元/盎司 → 860.34 元/克，同日 Au9999 是 863.8 元/克（差 0.4%），说明口径对得上
- **任一环节失败都不影响国内三条线**：现货接口挂 → 少一条线；汇率取不到 → 没有 `spot_gold_cny_price`（前端整条隐藏），不会折成 0 / NaN

> `time` 是**北京零点**的时间戳（= UTC 前一天 16:00），必须按东八区格式化 —— 用 `toISOString()` 会把每条数据的日期整体**退一天**（与快讯、蛋卷估值同一个坑）。
> 合并后 x 轴是三者日期的**并集**：Au9999（上金所）只在周一~周五有 bar，品牌金价周六也更新，所以周六那两列没有 9999 的点 —— 前端三条折线都用 `connectNulls: true` 跨过，否则线会断。

## 五、前端渲染

| 项 | 说明 |
|----|------|
| 组件 | `frontend/src/components/MarketOverview.vue` — `第 84-98 行` "实时贵金属" section |
| Composable | `frontend/src/composables/useMarketOverview.ts:158` — `goldPoller` 轮询 |
| 卡片 | flex 卡片布局，显示名称、价格(单位)、涨跌额 + 涨跌幅 |
| 颜色规则 | 涨跌额 ≥ 0 红色（up），< 0 绿色（down） |
| 弹窗图表 | ECharts 折线图（银：单线 + 面积；金：黄金9999 + **现货黄金(折人民币)** + 中国黄金 + 周大福，均元/克；折算线为紫色虚线，tooltip 同时给美元原价） |
| 历史天数 | 下拉选择 7/10/30 天，默认 10 天 |
| 轮询间隔 | 每 600s 刷新一次（`goldPoller`） |
| 弹窗切换 | 根据名称包含"白银"/"银"自动判断调用 `getSilverHistory` 或 `getGoldHistory` |

## 六、缓存配置

| 缓存键 | TTL | 说明 |
|--------|-----|------|
| `gold:realtime` | 60s | 实时行情 1 分钟过期 |
| `gold:history:{days}` | 1h | 金价历史 1 小时过期 |
| `silver:history:{days}` | 1h | 银价历史 1 小时过期 |

## 七、已知问题

1. **单源依赖，无回退**：贵金属数据仅来源于 `api.jijinhao.com`，该接口不可用时直接返回空数据，不经过 ProviderChain 降级。
2. **JSONP 劫持解析**：后端通过 `text.replace('var quote_json = ', '')` 剥离 JSONP 包裹，对格式变化敏感。
3. **`change_pct` 格式 Bug（已修复 — 2026-07-28）**：
   - 修复前：server 端 `${to2(d.q80)}%` 预拼接 `%`，client 端 `fmtPercent("0.55%")` 因 `isFiniteNumber` 校验失败返回 `--`
   - 修复后：server 端返回原始数值 `to2(d.q80)`，由 `fmtPercent` 统一格式化
   - 涉及文件：`service/src/services/marketService.ts:667`
4. **历史数据非交易日缺失**：周末和节假日无数据，图表可能出现断点。
5. **盘中 bar 的日期是源站标的**：`JO_71` 的最新一条是当天正在走的 bar，源站给它打的时间戳可能比当前日期晚 1~2 天（实测 10-31 凌晨拿到 `2026-11-01`），且该 bar 的 `q1` 是**开盘价**而非最新价。图上表现为最右端只有一个点、且与卡片实时价不一致。
6. **两个品牌价序列不能跟 Au9999 混为一谈**：`JO_52683` 是「中国黄金基础金价」（零售基准，一天一价），`JO_42660` 接口只叫「黄金价格」（饰品零售价，含工费品牌溢价）。三者是同一条价格阶梯的不同层级，不是同一价格的多个来源。
