# GoFundBot — Agent Guide

## Architecture

> **权威说明看文档**：`docs/architecture/node-core.md`（分层 / 存储 / 共享内核 / 数据流 / 踩坑）与
> `docs/architecture/pi-tools.md`（工具面）。这里只留 agent 动手前必须知道的事实。

1. **service**（8310）— Node/Express/TS：数据获取（ProviderChain）+ SQLite 存储 + 计算（`packages/core`）+ 工具面 `/api/agent/*` + 策略代码沙箱。**不做 LLM、不持密钥**，只绑 `127.0.0.1`。
2. **frontend**（8517）— Vue 3 + Vite，只做展示与工作台（计算归 service / `packages/core`）；`/api` 走 Vite 代理。dev 服务**故意绑所有网卡**（用户要求保留局域网访问，见 node-core §7「有意接受的风险」）。
3. **Electron 桌面壳**（外部项目，可选）— 解禁 CORS 的浏览器窗口，加载运行中的前端 dev 服务；前端同一份代码、无运行时分支。
4. **Python**（`python/`）— 只做数据补全（akshare/eastmoney），无 HTTP 服务，由 service `child_process.spawn()` 调（stdin/stdout JSON）。

**User data lives in the service's SQLite**（P2，2026-10-07）；前端**已无 Dexie/IndexedDB**（2026-10-08 加固删掉）：
- 用户数据（归 service）：watchlist(+groups)、positions（`service/src/db/migrations/002_user_data.ts`）
- **例外①：策略记忆（strategies）已不在 SQLite**（2026-10-30）——一条策略 = 用户设置的那个 markdown 文件夹里的一个 `.md`
  （`service/src/services/strategyStore.ts`；路径落 `settings.strategy.dir`，默认空 = 未配置）。旧 `strategies` 表只在首次配置目录时导出一回，之后不再读。
- **例外②：回测方案（strategy_scripts）同理**（2026-11-28）——一个方案 = `settings.script.dir` 文件夹里的一个 `.md`
  （`service/src/services/scriptStore.ts`，代码在 ```js 块里；frontmatter 只动 `id/title/origin/时间戳`，
  知识库自己的 `source`/`description`/`tags` 原样保留；`.`/`_` 开头的 md 都不当作方案）。
  文件夹放在 OpenKnowledge 库内时，**骨架走 OK 的模板体系**（`@trading/.ok/templates/backtest-script.md`
  + 文件夹 `.ok/frontmatter.yml`），不要往方案文件夹里扔第二份手写模板。只有「上次运行」留在 DB 的 `strategy_script_runs`（迁移 008），
  不写进 frontmatter —— 否则每跑一次回测就脏一次 git diff。
- 缓存（**P3.4 起都在 service SQLite**）：净值序列（`nav_history`，覆盖度判断 + 10 年保留 / 300 万行上限）、筛选库（`screening_funds`）
- 记录形状（原 Dexie 接口）在 `frontend/src/types/records.ts`

## Data flow

> 完整链路见 `docs/architecture/node-core.md` §5 与 `docs/architecture/data-flow.md`。

- 实时行情/板块/资金流：ProviderChain → service → 前端（内存缓存，TTL 见 `/api/health`）。
- 用户数据与缓存**都在 service SQLite**（迁移 001~006）；前端只走 HTTP，**没有 IndexedDB**。
- 回测：页面在浏览器 Worker 跑、pi 走 `/api/agent/call` 的服务端沙箱，**同一份 `packages/core` 引擎**；净值都从 `/api/funds/:code/nav-history`（SQLite 切片）取。
- 筛选：`/api/screening/sync`（快照 + 4433 排名，**立即返回**）→ 前端/pi 循环 `/api/screening/compute` 分批富化风险指标。
- pi 工具面：`.pi/extensions/gofund` 通用桥 → `GET /api/agent/tools` → `POST /api/agent/call`；写/执行类要确认令牌。
- **AI 只在终端 pi**，service 不做 LLM，也**没有搜索网关**（旧 `POST /api/search` 已删）；联网搜索用 pi 的 `web_search`。

## Commands

> 包管理器是 **bun**（`bun.lock` 是唯一锁文件，`package-lock.json` 已删）。脚本文档一律写 `bun run <script>` ——
> 注意 `bun test` 是 Bun 自带的测试器，要跑本项目的 test 脚本必须写 `bun run test`。
> 根目录 `bun dev` 一键起全部三件（service + frontend + docs）。

```bash
# service (Node >= 22.19) — THE main backend
cd service && bun install
bun run dev              # tsx watch src/index.ts (port 8310)
bun run typecheck        # tsc --noEmit
bun run lint             # ESLint (max-lines 500)
bun run test             # vitest run

# frontend
cd frontend && bun install
bun run dev              # port 8517, proxy /api → localhost:8310
bun run lint             # ESLint (max-lines 500, Vue/TS)
bunx vue-tsc --noEmit    # TypeScript typecheck
bun run test             # vitest run
bun run build            # output in frontend/dist/

# Desktop (Electron shell — external project, CORS-free). 需先启动 Node + 前端 dev 服务：
cd frontend && bun run dev    # 前端 dev 服务 :8517
# 用 Electron 浏览器壳打开 http://localhost:8517

# Python scripts (standalone, no HTTP server)
cd python
# 数据补全（argparse CLI）
python/.venv/bin/python cli/data_complete.py --source akshare --type stocks
python/.venv/bin/python cli/fetch_fund.py --code 019667

# Docs (VitePress)
cd docs && bun install
bun run dev              # port 8574, proxied via frontend /docs/*
bun run build            # output in docs/.vitepress/dist/
```

## 本地校验（无 CI）

GitHub Actions 已移除（`.github/workflows/ci.yml` 已删）。**改完直接跑一条命令**（含 docs 构建，约 1 分钟）：

```bash
bun run check            # service lint/typecheck/test + frontend lint/vue-tsc/test/build + docs build
bun run gen:tools        # 改了 service/src/agent/ 必须重跑（否则漂移单测会失败）
```

单文件 ≤500 行（超限直接 lint 失败）；python 侧单独跑（ruff 配置在 `python/pyproject.toml`）：

```bash
# 分步（需要定位时）
cd service && bun run lint && bun run typecheck && bun run test
cd frontend && bun run lint && bunx vue-tsc --noEmit && bun run test && bun run build
cd docs && bun run build
python/.venv/bin/ruff check python/ && python/.venv/bin/ruff format python/ --check
python/.venv/bin/python python/cli/check_file_length.py
```

## Key details

- **Rate limiting**: `express-rate-limit` (300/15min)；**`/api/agent/*` 例外**（3000/15min）—— pi 一次分析会连着调十几个工具。
- **监听地址**: 默认 `127.0.0.1`（`HOST` 覆盖）。service 承载用户数据后不再默认暴露局域网。
- **策略代码沙箱（3.4③，2026-10-07）**: `node:worker_threads`，与浏览器 Worker 同款全局遮蔽 + 5s 超时 `terminate()`。**不是硬沙箱**（动态 `import()` 关不掉，见 `sandbox/strategyWorker.ts` 说明），所以 `run_strategy_code` 属**执行类**工具，需确认令牌。
- **pi 工具面（P4，2026-10-07；2026-10-08 加固 + 补全到 59 个，2026-10-22 加 `get_index_valuation` → 60 个，2026-11-27 加 `get_macro_indicators` → 61 个）**: service 是工具契约唯一真源 —— `GET /api/agent/tools`（**61 个工具**：市场/基金/快讯 20 + 宏观 1 + 自选 7 + 告警 6 + 实时组合 9 + 回测 3 + 筛选 3 + 投研 1 + 用户数据 11）、`POST /api/agent/call`（Zod 校验 → 执行 → 截断 30k 字符）。写/执行类（共 25 个：自选 6 + 告警 3 + 实时组合 8 + 持仓 3 + 策略/方案 4 + 代码回测 1）第一次只回 `CONFIRM_REQUIRED` + 令牌，参数一致才能落库（`agent/confirm.ts`）。扩展端不再抄任何映射。静态清单用 `bun run gen:tools` 重新生成。
- **策略记忆 = markdown 文件夹（2026-10-30）**: `/api/strategies` 仍然照旧，但存储层换成了 `strategyStore.ts` —— 每条策略一个 `.md`，
  frontmatter 存 `id/title/tags/active/source/时间戳`、正文就是内容。`id` 才是标识，**文件名随意**（改标题不重命名）；
  普通 md 丢进去也能读（`title` 取首个 `# `，缺 `id` 时读时补写，未知 frontmatter 键保留）；写入是临时文件 + `rename` 原子替换；删除移到 `<目录>/.trash/`。
  文件夹**默认空**（`settings.strategy.dir`，页面右上角「文件夹」弹窗配置，`GOFUND_STRATEGY_DIR` 可覆盖）→ 未配置时列表空、写入 400。
  首次配置会把旧 `strategies` 表导成 md（`id` 不变，`importedAt` 记标记防重复）。**副作用**：pi 用 bash 改这些 md 会绕过 `save_strategy` 的确认令牌。
- **服务端计算（P3.2，2026-10-07）**: `POST /api/backtest/fixed-investment` · `/portfolio` · `/compare-strategies` ——
  用 `packages/core` 的引擎（与前端同源同值），参数沿用**聊天时代的 snake_case**（`toolArgs.ts` 映射），
  净值走 `/api/funds/:code/nav-history` 的 provider 链 + 24h 缓存。语义：结构错误 → 400，取数/数据不足 → 200 + `data.error`。
- **共享计算内核**: `packages/core`（`@gofund/core`）—— 两边直连源码，service **用相对路径** import（别名只对 tsx/类型检查生效，`tsc` 产物会保留别名 specifier）。
- **SQLite**: `service/src/db/`（`node:sqlite`）。首次 `getDb()` 执行迁移；`transaction()` 为手工 BEGIN/COMMIT 包装（不支持嵌套）。
- **Input validation**: Zod schemas on key POST routes.
- **Security headers**: service uses `helmet` (CSP/COEP disabled).
- **Structured logging**: JSON via `core/logger.ts` (service) with `requestId` per request. Daily files `dataservice-YYYY-MM-DD.jsonl` under `python/Data/logs`.
- **Health check**: `GET /api/health` — includes cache stats.
- **Cache TTLs**: fund estimates 30s, market quotes 15s, history 24h, dividends 7d；**筛选整表**（进程内，写库即失效）与**投研看板**（60s + 数据版本）另算。
- **启动自检（2026-10-08）**: `service/src/index.ts` 启动时探测 `node:sqlite`（`new DatabaseSync(':memory:')`），不可用就打印人话并 `exit(1)`。
  运行时下限 `engines: >=22.19.0`（由 `undici@8` 决定）；`node:sqlite` 自 22.13 起免 flag。
- **净值缓存容量（2026-10-08）**: `navCacheService` 写入时裁掉 10 年以前（`NAV_RETENTION_DAYS`），全库 >300 万行按 `fetched_at` LRU 整只淘汰（`NAV_MAX_POINTS`）；
  `/api/health` 的 `nav_cache` 报 `maxPoints` / `retentionDays` / `trimmed` / `evicted`。
- **Vite proxy**: `frontend/vite.config.ts` proxies `/api` → `localhost:8310`, `/docs` → `localhost:8574`.
- **用户数据/缓存都在 service**：`service/src/db/`（SQLite，迁移 001~006）+ `services/{userDataService,screeningService,navCacheService,researchService,backtestService,alertService,portfolioService}.ts` +
  `routes/{watchlist,positions,strategies,backtest,research,alert,portfolio}.routes.ts`；前端 `db/*.ts` 只是 HTTP 薄封装（导出签名不变）。
  **Dexie 依赖与 `db/index.ts` / `db/migrateToServer.ts` 已删除**（2026-10-08），旧 IndexedDB 数据留在浏览器里但不再被读。
- **实时页组合/告警（2026-10-08）**：`/api/user/portfolio/*`（组合基金/分组/映射/交易）与 `/api/alerts`（规则 CRUD + 真评估 + 异动配置）**已从桩换成真 SQLite CRUD**（迁移 005/006）。持仓（share/cost）不落表，由已结算交易推导。
- **已知缺口**：实时页的「清除持仓」只改前端内存（不调接口）；异动检测的 `north_*` 阈值无数据可判（北向净流入已停止披露）。
- **Settings endpoint**: `GET/PUT /api/settings` — **仅 proxy 子域**（落 SQLite）。应用不持有任何密钥（pi 是唯一 AI）。
- **AI 定位（2026-10-07）**: 前端 AI 层（chatEngine / analysis / 两位分析师 / ChatPanel / 设置里的密钥页）**已全部删除**；AI 由**终端 pi** 承担（`.pi/extensions/` + `.pi/skills/`）。service 不做任何 LLM 调用。
- **搜索网关已删（2026-10-30）**: `service/src/ai/search.ts` + `/api/search` + 它的测试一起删掉（前端从未调用；联网搜索由 pi 的 `web_search` 承担）。设置页原来的「搜索」「AI 配置」两个 tab 本就是死链，现在合成一个 `AI 与扩展`（`/settings/pi`）。
- **投研看板（P3.4）**: `GET /api/research/dashboard`（core `buildDashboard`，读 SQLite 筛选行）。payload 里**不再带全量基金行**（曾经 1.6MB），汇总口径（`pass_4433` / `risk_ready`）由 core 算好，前端与 pi 工具共用紧凑版（`compactDashboard`）。进程内缓存 60s，key 含 `screeningDataVersion()`（同步/富化/排名后自动失效）。
- **Screening（P3.3 起在 service）**: `/api/screening/sync`（快照 + 行业标签 + 4433 排名；**默认 `enrich_limit=0`，不再阻塞首屏**）、`/compute`（分批富化风险指标，默认 300/批）、`/ranks`、`/query`（筛选/排序/分页，读进程内整表缓存）、`/status`、`/industry-tags`、`/screen-rows`（沙箱 `sdk.screen()` 的 7 列）。数据落 SQLite `screening_funds`；前端 `useScreeningDb` 只是薄客户端（本地 `screeningFunds` 表已删），同步后**后台**分批富化并把 `syncing` 保持到追平。`/query` 的过滤语义与迁移前逐条对齐（含 `max_drawdown_*_max` 都读 `max_drawdown_1y` 这类历史口径）。
- **Proxy（2026-10-09 修正）**: 东财全系、腾讯、Binance、黄金（`api.jijinhao.com`）一律 `proxy: 'never'` = **真直连**；只有 Yahoo 兜底走 `proxy: 'auto'`。
  ⚠️ 以前 `never` 返回 `undefined`（= 随全局 `EnvHttpProxyAgent`）→ **标了直连其实仍然过代理**，这才是「push2 被反爬切断」的真正成因（09-29 的结论是在带代理的环境下测的）。实测：过代理时 push2 七个路径 0/3 全 RST，真直连时 `stock/get`、`clist/get`、`91.push2`、`push2his fflow` 都 3/3 通。详见 `.pi/plans/push2-resilience.md`。
- **东财端点熔断**: `eastmoneyRequest.ts` 按 `host + pathname` 计数，连续 3 次失败 → 冷却 60s（快速失败，让上层立刻降级，而不是等满超时）。日志里出现 `eastmoney breaker open` 就说明该端点正被限流。粒度必须按端点：`ulist.np` 挂了不能连累 `clist/get`。
- **IPv4 优先（2026-10-14）**: `core/fetch.ts` 导入时执行 `dns.setDefaultResultOrder('ipv4first')`。原因：`push2.eastmoney.com` 是多边缘双栈域名（CNAME 到 `push2ipv6.trafficmanager.cn`，A/AAAA 都有且每次都变），Node 默认 `verbatim` 会把 IPv6 边缘排前面，而 `net.connect` 的 Happy Eyeballs **首个候选被拒时不换族重试** → 直接 `UND_ERR_SOCKET`。
  - **机制已本地确定性复现**（不需要外网）：同一 hostname 的 `::1` 边缘 accept 后立刻 `destroy()`、`127.0.0.1` 边缘正常 → `verbatim` **0/3 失败**（`autoSelectFamily` 默认为 true 也没用），`ipv4first` **3/3 成功**且只命中 IPv4。回归测试 `service/__tests__/core/ipv4-first-fallback.test.ts`（反证：注释掉那行 → 用例红）。
  - 外网同刻交错 A/B 也一致：默认 0/5、`ipv4first` 5/5、`family:4` 5/5（诊断脚本 `service/scripts/probe-push2.mts`，**不要连发**）。
  - 这是**偏好不是排除**（只有 AAAA 的主机照常走 IPv6）。详见 `.pi/plans/push2-resilience.md` §5。
- **海外行情源（2026-10-09）**: 全球指数主源是**腾讯** `qt.gtimg.cn`（覆盖 `usNDX/usDJI/usINX/hkHSI/hkHSCEI`），海外 K 线走腾讯 `newfqkline`，加密货币走 **Binance** `api.binance.com`；Yahoo 从主源降为「腾讯未收录标的」的兜底（本机实测直连与代理都不通）。标的真源在 `service/src/providers/globalIndexDefs.ts`，别在别处再抄一份代码表。详见 `.pi/plans/global-market-sources.md` 与 `docs/market-global.md`。
- **Docs**: VitePress 构建的文档站，配置在 `docs/.vitepress/config.ts`（nav + sidebar）。模块级详细文档按功能目录组织（如 `docs/fund-screening/`），在侧边栏对应分组。文档通过 frontend `/docs/*` 代理访问。

> 模块级详细文档见 `docs/` 目录（VitePress 构建），每个功能模块对应独立的 `.md` 文件或目录，侧边栏分组见 `docs/.vitepress/config.ts`。

## Monorepo hot spots

| Directory | What |
|-----------|------|
| `service/src/` | Express app with ProviderChain, all routes |
| `service/src/app.ts` | App bootstrap — route registration, middleware |
| `service/src/routes/` | All Express route handlers (fund, market, screening, backtest, research, agent, settings, etc.) |
| `service/src/services/` | 数据层与计算服务（fundService, marketService, pythonRunner, settingsService（SQLite）, **userDataService**（用户数据 CRUD）, **strategyStore**（策略记忆 = markdown 文件夹，fs 读写）, **scriptStore**（回测方案 = markdown 文件夹，代码在 ```js 块里，「上次运行」进 DB）, **backtestService**（core 回测引擎）, **screeningService**（筛选存储+富化+查询）, **navCacheService**（净值缓存 + 覆盖度）, **researchService**（投研看板聚合））|
| `service/src/providers/` | ProviderChain implementations (stock-sdk, eastmoney, tencent, yahoo, binance)；海外标的真源 `globalIndexDefs.ts`；eastmoney 的涨跌家数/北向资金实现在 `eastmoney/marketBreadth.ts`、`eastmoney/marketNorthFlow.ts` |
| `service/src/core/` | Infrastructure (logger, cache, errors, response, providerChain) |
| `service/src/db/` | **SQLite 连接与迁移**（Node 内置 `node:sqlite`，零依赖）。用户数据/设置/缓存的唯一真源；文件路径由 `core/dbPaths.ts` 决定（`GOFUND_DB_PATH`，默认 `service/data/gofund.db`，测试用 `:memory:`）。迁移只追加不改，`schema_version` 记版本 |
| `service/src/types/` | DTO interfaces (fund.ts, common.ts) |
| `python/cli/` | Python CLI scripts (data_complete, fetch_fund) |
| `python/cli/shared/` | Shared Python utilities (file_cache) |
| `frontend/src/services/backtest/` | **回测的「取数/执行」胶水**（计算本体在 `packages/core`）：`runBacktestForFund.ts`（取 NAV + 调 core 引擎）、`runPortfolioBacktest.ts`、`dataBroker.ts`（向 service 要净值 + 限并发/每轮预算）、`runStrategyCode.ts` + `strategyWorker.ts`（Worker 两段调用 plan/run，5s 超时）、`scriptRun.ts`、`backtestTypes.ts`（兼容性转出 core）。方案代码落 markdown 文件夹（`scriptStore.ts`，`/api/backtest-scripts` 接口不变）、运行元数据落 `strategy_script_runs`；净值缓存在 service `nav_history` 表 |
| `frontend/src/composables/useScreeningDb.ts` | 筛选的**薄 HTTP 客户端**（P3.3）：`syncFromServer`（/sync → 循环 /compute 富化到底）/ `getStatus` / `queryFunds` / `compute4433`，签名与迁移前一致；4433 算法已移到 `@gofund/core/screeningEnrich` |
| `frontend/src/services/screeningRows.ts` | 沙箱 `screen()` 的基金池（`GET /api/screening/screen-rows`，进程内缓存 10min） |
| `frontend/src/services/researchComputation.ts` | 投研看板聚合计算（市场统计/基金看板/ETF/板块/行业表现） |
| `frontend/src/services/httpClient.ts` | HTTP 适配器（统一浏览器 fetch；Electron 壳侧解禁 CORS，无运行时分支） |
| `frontend/src/db/` | **服务端数据客户端的薄封装**：`positions.ts` / `strategyMemory.ts` / `strategyScripts.ts` 内部转发到 `services/userDataApi.ts`（保留原签名）。Dexie schema 与一次性导入已删除（2026-10-08） |
| `frontend/src/types/records.ts` | 用户数据 / 筛选结果的记录形状（原 `db/index.ts` 的类型定义） |
| `frontend/src/db/positions.ts` | 持仓 CRUD（**内部走 `/api/positions`**）：`useMyPositions` 使用 |
| `frontend/src/composables/` | Vue composables (useFundScreening, useResearchDashboard, useFundDetail, useAppSettings, etc.) |
| `frontend/src/stores/` | Pinia stores (watchlistStore 内部走 `/api/watchlist`) |
| `frontend/src/services/` | API client（api.ts 基于 httpClient 环境路由、portfolioApi.ts、docLink.ts） |
| `docs/` | VitePress 文档站（`docs/.vitepress/config.ts` 导航/侧边栏配置） |
| `service/src/agent/` | **工具注册表（工具契约的唯一真源）**：`tools.ts`（清单组装）+ `toolsMarket/toolsMacro/toolsFund/toolsWatchlist/toolsAlert/toolsPortfolio/toolsPositions/toolsCompute.ts`（61 个工具，Zod 参数 + 直接调 service 内部函数）+ `fundLookup.ts`（按代码补名称）+ `confirm.ts`（写操作确认令牌）。参数用 **Zod**，`z.toJSONSchema()` 派生成 pi/OpenAI 的 JSON Schema |
| `service/src/routes/agent.routes.ts` | `GET /api/agent/tools`（清单）、`POST /api/agent/call`（校验 + 执行 + 结果截断 + 写操作确认门） |
| `service/src/sandbox/` | **策略代码沙箱（Node）**：`strategyWorker.ts`（worker 入口，抹掉宿主全局）+ `runStrategyCode.ts`（宿主：plan → 取净值 → portfolio，5s 超时 `terminate()`）。隔离是 **best-effort**：`new Function` 里关不掉动态 `import()`（浏览器里是语法错误，Node 不是）→ 真正边界是「用户确认令牌」。worker 文件后缀按当前模块推断（dev `.ts` / dist `.js`） |
| `.pi/extensions/gofund/` | **pi 通用桥**（不再定义具体工具）：启动时拉 `/api/agent/tools`（**61 个工具**）逐个 `registerTool`；服务离线 → 用 `tools.manifest.ts`（`bun run gen:tools` 生成）；都没有 → 只注册 `gofund_call(tool, args)`。配套 skill `.pi/skills/gofund-data/SKILL.md` |
| `.pi/skills/gofund-strategy/SKILL.md` | 策略读写工作流（`list_strategies` / `save_strategy` + 确认门），以及「给用户看页面就调 bow 的 `browser_*`」 |
| `packages/core/` | **共享计算内核 `@gofund/core`**（纯 TS，仅依赖 decimal.js）：回测引擎、组合引擎、策略沙箱、CPython 兼容、风险指标（`computeRiskMetricsLocal`）、行业分类、投研聚合。**前端与 service 同源同值**（前端走 vite alias/vitest alias 直连 src；service 用相对路径引 `packages/core/src`，不做 dist）；core 内相对 import 必须带 `.js` 后缀。黄金 fixtures 两侧各跑一次（`frontend/src/__tests__` + `service/src/__tests__/services/core-golden.test.ts`）。见 `packages/core/README.md` |
| `~/Workspace/ui`（**仓外**） | **跨项目 UI 库 `@ruinb0w/ui`** — 2026-10-24 从本仓 `packages/ui` 迁出，与 bow / exp1 共用同一套视觉尺度、四套语义主题、三档密度；VitePress 文档站（组件页内是真实可交互组件）+ `AI.md` / `ai/manifest.json` 给 AI 读。frontend 经 vite/tsconfig 别名直连 `../../ui/src/index.ts`（`@ruinb0w/ui` 单一名字），开发 HMR 与构建均从源；`file:../../ui` 仅为依赖声明。规范见该仓 `DESIGN.md` |
| `docs/fund-screening/` | 基金筛选模块细分文档（概览/数据流/筛选面板/指标丰富化/4433法则） |
| `docs/market-*.md` | 市场数据各功能模块说明文档 |
| `docs/architecture/` | 技术架构文档（数据源/数据流/回退策略/AI分析等） |
| `docs/strategy/` | 策略板块文档（概览/策略记忆与AI注入） |
| `frontend/src/db/strategyMemory.ts` | 策略记忆 CRUD（**内部走 `/api/strategies`**）+ `buildStrategyContext()` 上下文格式化 |
| `frontend/src/views/StrategyView.vue` | 策略板块 UI（记忆列表/编辑表单；供 pi 通过 dev 桥读写） |

## Testing

```bash
# service (Vitest)
cd service && bun run test

# frontend (Vitest + @vue/test-utils)
cd frontend && bunx vue-tsc --noEmit && bun run test
```

## Known issues

### 今日资金流向 (market money flow)

EastMoney `push2*` 子域名的 `/api/qt/stock/fflow/daykline/get` 接口被反爬封锁（SSL EOF），
无法获取分订单规模（主力/超大单/大单/中单/小单）的沪深合计资金流数据。

> **2026-10-09 更正**：所谓「反爬封锁」多半是**我们自己经代理访问**导致的（见 `AGENTS.md` 的 Proxy 条与
> `.pi/plans/push2-resilience.md`）。真直连后 `push2his .../fflow/daykline` 实测 3/3 有数据
> （`/api/market/money-flow` 现在 provider=eastmoney）；个股口径的 `push2 .../fflow/daykline` 直连下仍返回
> `rc:100, data:null`（且**全仓库无调用方**，计划里建议直接删）。

**现状**：
- EastMoney push2 不可用后自动走 Akshare 回退（`data_complete.py --source akshare --type money_flow`）
- Akshare 返回格式与 EastMoney 一致（`MarketMoneyFlowDto`），覆盖 5 个字段
- `getMarketMoneyFlow()` 在两种数据源均失败时返回空数据，前端显示"暂无数据"

**历史修复**：
- **2026-07-28** — 前端资金流向图表修复：`categories` 从 `['主力', '机构', '大户', '散户']` 改为 `['机构', '大户', '中户', '散户']`，values 映射从 `[mainNetInflow, superLargeNetInflow, largeNetInflow, smallNetInflow]` 改为 `[superLargeNetInflow, largeNetInflow, mediumNetInflow, smallNetInflow]`
  - 修复前：`mainNetInflow = superLargeNetInflow + largeNetInflow`，买入侧重复计算翻倍，且遗漏 `mediumNetInflow`
  - 修复后：4 栏互斥，标签与订单分类对齐，详见 `docs/market-money-flow.md`

### 北向资金 (market north flow)

2024-08-19 起沪深交易所调整沪深港通交易信息披露机制：**北向资金不再披露实时买入额/卖出额/净买入**，
只在每交易日收市后公布当日成交总额。因此 `push2 .../kamt.kline/get` 的净额字段恒为 `0.00`
（注意是 `0` 而不是 `null`，容易被误读成「北向零流入」），`datacenter RPT_MUTUAL_DEAL_HISTORY` 的
`FUND_INFLOW` / `NET_DEAL_AMT` 也恒为 `null`。南向（港股通沪/深）仍完整披露。

**现状**：
- 主源改为 datacenter `RPT_MUTUAL_DEAL_HISTORY`（`marketNorthFlow.ts`），只取 `DEAL_AMT`（当日成交总额）
- **`DEAL_AMT` 的单位是百万元（亿元 = 值 / 100），不是万元**——实测 2026-09-21 北向 `283911.86` / 沪股通 `133832.25` / 深股通 `150079.61`，与新闻口径「沪深股通合计成交 2839.12 亿、沪股通 1338.32 亿」完全吻合。对比：`push2 kamt/get` 的字段才是万元（它的 `dayAmtThreshold=5200000` 即 520 亿额度）。
- `NorthFlowDto` 的 `shNetInflow/szNetInflow/totalNetInflow` **恒为 null**；新增 `shDealAmount/szDealAmount/totalDealAmount`（百万元）
- 前端 `get_north_flow` 固定返回 `data_status: 'unavailable'` + note（避免模型把 null 当 0），成交总额以亿元写在字段与 note 里
- 回退：datacenter 抛错时走 `data_complete.py --source akshare --type north_flow`（同一端点，不同 client）
- `push2 .../kamt.kline/get` 已彻底不用（对本场景无任何有效字段）

**历史修复**：
- **2026-09-22** — 涨跌家数口径修复：`breadth()` 原来读 `f168/f169/f170`（实测是上证指数的**换手率/涨跌额/涨跌幅**，未传 `fltt=2` 时放大 100 倍），返回「68/873/22、合计 963」这种半截数据；改为 `ulist.np/get` 的 `f104/f105/f106`（上证指数=沪市全体、深证成指=深市全体），沪深合计约 5286 只，新增 `scope`/`date` 字段。涨跌停家数原来取 `f292/f293`（实测与涨跌停无关，指数与个股都返回 `3`/`-1|0`），改为 push2ex 涨/跌停池的 `tc`。详见 `service/src/providers/eastmoney/marketBreadth.ts`

### 海外行情 (global indices & crypto)

**2026-10-09 换源**：`/api/market/indices/combined` 一天出现 **15 次 ≈84.0s**、`/api/market/crypto` **30 次 = 30.00s**
（日志 `dataservice-2026-10-08.jsonl`）。根因**不是「Yahoo 慢」而是「Yahoo 不可达 + 代码把 11 个代码按 2 并发串行等 15s」**：
`fetchYahooGlobalIndices` 的 `concurrency = 2` → 6 批 × 15s ≈ 84s（crypto 4 个代码 = 2 批 = 30.00s，与日志分秒不差）；
`getGlobalIndices` 调 `chain.run()` 时**没传 `timeoutMs`**（对比 `getMarketQuotes` 传了 5000）；
`getCombinedIndices` 又把全球分支的 rejection 静默丢弃 → 白天空卡片、日志里一条错误都没有。

**实测（2026-10-09）**：Yahoo 直连 16.1s 超时、**走代理 7890 也 15.8s 超时**（同一代理访问 google 204 @0.88s、binance 200 @0.75s）→
是 Yahoo 被封；东财 push2 的「全挂」**后来查明是经代理访问所致**（`eastmoneyRequest` 当时写 `proxy: 'auto'`，改成真直连后 `ulist.np`/`clist/get`/`stock/get` 都能用）——见 AGENTS「Known issues」与 `.pi/plans/push2-resilience.md`。

**修复**：
- 全球指数主源 → 腾讯 `qt.gtimg.cn`（`usNDX/usDJI/usINX/hkHSI/hkHSCEI`，国内直连 0.2s）；加密 → **Binance** `api.binance.com`（直连 0.75s）；
  Yahoo 降为腾讯未收录标的（日经/韩国/英德法/印度）的兜底，单请求预算 **3500ms**、11 个代码**一次性并发**。
- 海外指数 K 线 chain 改 `[tencent, yahoo]` + `validate: length > 0`（腾讯对未收录代码返回 `[]`，没有 validate 就会被当成成功、不再降级）。
- `getGlobalIndices` 加 `timeoutMs: 6000`；`getCombinedIndices` 的全球分支失败改成 `logger.warn`。
- 港股（HSI/HSCEI）在腾讯 provider 里标 `market: '港股'`，前端才会归到「中国市场（A股/港股）」栏；标成「全球」会因 `chinaNames` 与 globalNames 同时命中而两栏重复。
- 标的真源 `service/src/providers/globalIndexDefs.ts`（含 `tencentSymbol`/`yahooSymbol`/`binanceSymbol`），**别在别处再抄一份代码表**。

**验收**：`/indices/combined` 0.20s（原先 84s）、`/crypto` 0.76s、`GET /api/market/kline/global/DJI` 0.22s、`/api/market/index/BTC/detail` 0.14s。
**回归测试**：`service/src/__tests__/providers/{tencent-global-indices,yahoo-global-budget,binance-client}.test.ts`
（`yahoo-global-budget` 断言「同一波次发出」+「总耗时 ≈ 单次超时」，专门拦住退回串行分批）。
**2026-11-01 补齐日经/韩国/英德法/印度**（此前「全球只有 3 种」）：根因不是数据源死了，是**用错了链** ——
`getGlobalIndices()` 走 ProviderChain，而链只返回第一个「非空」结果；腾讯永远非空（只有 NDX/DJI/SPX/HSI/HSCEI 5 个），
后面东财永远轮不到。现在改成 `tencent` + `eastmoney` **并行合并**（`mergeGlobalIndexItems()`，同 code 腾讯优先，
按 `GLOBAL_INDEX_DEFS` 排序），Yahoo 从行情腿里摘掉（本机不可达）。东财用批量 `push2 …/ulist.np/get` 一次拿 11 个，
secid 写进 `globalIndexDefs.ts`（`DJI` ↔ `100.DJIA`）。**注意它的字段是 `f15=最高/f16=最低/f17=今开/f18=昨收`**，
与 `stock/get` 的 `f44/f45/f46` 不是一套（套错过一次，详情页 open/high/low 全乱）。
海外指数 K 线链 `tencent → eastmoney → yahoo`；东财 kline **必须带 `beg`/`end`**（缺了回 `rc:102`，所有历史用 `beg=0&end=20500101`），
它的行是 `[7]=振幅、[8]=涨跌幅、[9]=涨跌额、[10]=换手率`（原来的 parser 错位成 `[7]=涨跌额`，已修）。
残余风险：push2 路径级限流时这 6 只仍会整段消失（不是 0，也不是配置丢）。

### 涨跌家数 (market breadth)

`/api/market/breadth` 的 `MarketBreadthDto` **带 `data_status: 'available' | 'unavailable'`**（2026-10-09 新增）：
上游取不到时三个家数仍是 `0`，那是**占位不是数据**，`unavailable` 时才附 `error` 说明原因（上游限流 / 半截数据 / 非交易日）。

- 规则：HTTP 仍 `200`（与 `get_north_flow` 的 `data_status` 同一约定），但 **`unavailable` 结果不进 15s 缓存**
  —— 否则一次瞬时失败会把「0 家上涨」钉住 15s。
- 消费方：pi 工具 `get_market_breadth` 直接读 DTO 的 `data_status`（不再用 `total > 0` 反推）；前端无 breadth UI。工具输出带 `provider`/`fallback`，回退时 `note` 会提醒口径不同。
- 排查：`upCount/downCount` 全 0 时先看 `data_status`/`error`，**不要**读成「今天 0 家上涨」。
- **回退源（2026-10-14）**：东财 push2 `ulist.np/get` 是**主机级限流**的（密集请求后 IPv4/IPv6 一起被拒，实测 >3 小时），而它原本是 breadth 的**唯一**来源 → 期间只能报 unavailable。现已加第二源：`data_complete.py --type breadth` = akshare `stock_market_activity_legu()`（乐咕乐股）→ `上涨/下跌/平盘/涨停/跌停` + 统计日期（~2s）。
  - 回退结果的 `provider` 是 `akshare_legu`、`fallback: true`，缓存 **60s**（东财正宗那条仍 15s）。全源都挂时仍 `200 + unavailable`，`error` 里同时带两边的失败原因。
  - **口径不同，别逐位对齐**：东财是「上证指数/深证成指成分的 f104/f105/f106 相加」（沪深合计 ~5290），乐咕是它自己统计的全市场家数（~5210，还单列「停牌」）；涨停/跌停东财取 push2ex 涨跌停池，乐咕取它的「涨停/跌停」列（含 ST）。2026-10-14 两边对比：东财 13:36 盘中 1372/3796/123，乐咕收盘 918/4213/83（时间点不同，不能直接当差异）。

### 板块数据 (market sectors)

- **`push2.eastmoney.com/api/qt/clist/get`（行业+概念板块列表）被反爬切断**：直连/代理、IPv4/IPv6、curl/undici 全部 `SSL_read: unexpected eof`（`other side closed`）；同一 host 的 `ulist.np/get`（涨跌家数）与 `push2ex`/`datacenter-web` 正常（`push2his` 的 kline 接口后来也被切断，见「K 线 / 近7日A股成交量」）。实测 2026-09-29 是当日唯一持续报错的调用（26/26）。**行业板块因此长期走 akshare 同花顺降级**（`source: 'akshare_ths'`），代价是 `code` 为空串（→ 见下条：成分股已改成可按**板块名**查），**不打算再绕网络**。
- **板块成分股现在有两条路（2026-10-14）**：`getMarketSectorConstituents(code, name?)` —— `code` 是 `BKxxxx` → 东财 `clist/get`（15s 缓存）；失败/空结果、或参数里带汉字（当**板块名**处理）→ 同花顺成分股页（`python/cli/shared/ths_board_cons.py`，60s 缓存，`provider: 'akshare_ths'`）。HTTP 路由是 `/api/market/sectors/:code/constituents`（`:code` 可为板块名）+ 可选 `?name=`；pi 工具 `get_sector_constituents(sector_code?, sector_name?)`。
  - 这条回退**不依赖 push2**，所以它同时修了「同花顺降级的行业板块根本没 code 可查」这个真空（以前那个数据源的成分股完全查不了）。
  - 踩到的坑：① 板块名→同花顺代码要 join 两张表（`stock_board_industry_name_ths` 90 个 / `stock_board_concept_name_ths` 375 个，后者 7s，都 `file_cache` 24h）；② 成分股页要用**普通页 + `page/N/`**，ajax 变体（`.../ajax/1/...`）要 `hexin-v` 会 **401**；③ **不能取 `tables[0]`**（概念页表顺序不定，`gn/detail/code/301050/` 的 `[0]` 是「开发商/运营商/其他」分类表，成分股在 `[1]`），要挑「有 `代码` 列且至少一行真代码」的表（无成分股时同花顺会回一行「暂无成份股数据」占位）；④ `代码` 列被 pandas 读成整数（`002371` → `2371`）→ 必须 `zfill(6)`；⑤ `流通市值` 是带「亿/万」的字符串 → 换算成元。
- **个股参考信息（`/api/stocks/:code/reference`）已有兜底**，不用再补：`tencent` 在前、`eastmoney` 在后（`stockService` 的 chain）。东财那份多出来的 `industry`/`region`/`concepts` 在 push2 限流时会变 null/[]，但 name/market/code 仍由腾讯供着。
  > **2026-10-09 更正**：上述「直连/代理都不通」实际测的是**经代理**的路径（`eastmoneyRequest.ts` 当时写的是 `proxy: 'auto'`）。修正后（`never` 真直连 + 端点熔断）实测 `clist/get` **直连可用**（`main_inflow`/`code` 都有值，如 `种子 BK1518`），行业板块应回到 `source: 'eastmoney'`；但 push2 是**限流式**的（密集请求后整段 RST），所以 akshare 降级必须继续留着，靠 `eastmoney breaker open` 观测。
- **概念板块只有 API/pi 工具，没有页面**：`GET /api/market/concept-sectors`（`getMarketConceptSectorsFromAkshare`）→ `data_complete.py --type concept_spot` = 同花顺概念资金流主表（按涨跌幅降序，每次现取 ~2s）**自己翻页抓**（`python/cli/shared/ths_concept_flow.py`，见下条）+ `stock_board_concept_summary_ths()` 驱动事件（约 10s，单独 `file_cache` 24h；失败不落盘，降级为空事件表，不牵连行情主表）。**不走 EastMoney**。
- **概念板块的两层坑（2026-10-14 修复）**：
  1. **pi 工具永远返回空**（与数据源无关）：`toolsMarket.ts` 的 `get_concept_sectors` 曾读 `body?.data`，而 `getMarketConceptSectorsFromAkshare` 返回的是 `{ items, source, data_date }`（**不是** ServiceResult / 路由信封，`unwrapServiceResult` 会原样穿透）→ `items` 恒空、`data_status` 恒 `unavailable`，**而 HTTP 路由一直正常**。判据：工具返回里 `date`/`source` 有值但 `count: 0` 就是这个 bug。同一个错来自 2026-10-07 从已删除的 `toolHandlers.ts` 迁移时照抄了「路由信封」的访问路径。**教训：工具 handler 的 mock 必须按服务函数真实返回形状写，别用 `serviceResult()` 信封包。**
  2. **akshare 的 `stock_fund_flow_concept` 依赖 `span.page_info`**：它先请求列表页、从 HTML 里取分页控件的总页数，而同花顺在 CDN/限流下经常**只给表格、不给分页控件**（实测同一分钟内 5/5 没有 page_info、但 25 行数据都在）→ `AttributeError: 'NoneType' object has no attribute 'text'`。已改成自己翻页（`_fetch_page` 拿不到表格才重试、**0 行表 = 正常终止页不重试**；`page_info` 有就用、没有就翻到空页），并补了 15s 超时（akshare 那条是裸 `requests` 无 timeout）。实测该端点**不校验 `hexin-v`**（无 token/假 token/无 UA 都一样），所以不需要 py_mini_racer。
  - **同花顺会同时发多个数据版本**：同一分钟内 `page_info` 时而 8、时而 3，连续三次取数得到 337/250/200 行、甚至榜首不同 → **头部（前几页）可靠、尾部可能被截短**，按 limit 取前 N 名不受影响，别当「全量概念清单」用。
  - **兜底**：`getMarketConceptSectorsFromAkshare` 带 25s 新鲜缓存 + 10min serve-stale（失败返回上一份好结果并标 `stale: true` / `stale_reason`，路由与 pi 工具都会透出 `stale`）——一次瞬时抖动不再变成空卡片。
- **push2 现状（2026-10-14 复测，更正下文多条旧结论）**：
  - 有两层**独立**故障：① **边缘选择**（默认 IPv6 优先 → 被拒边缘 → 不换族重试）已由 `ipv4first` 治（本地确定性复现 0/3 → 3/3，见「IPv4 优先」条）；② **路径级限流**治不了——密集请求（约 30+ 次，含**探测**）后**该路径**整段拒绝，**IPv4/IPv6 一起挂**，实测持续 >3 小时；粒度是 `host + path`（17:12 实测同一 host 上 `stock/get` 200 而 `clist/get`/`ulist.np` 仍 000），所以端点级熔断必须保留。
  - 所以「东财已恢复」这个结论**反复不成立**；行业板块仍在 akshare 降级、`breadth` 已加乐咕回退（见「涨跌家数」）。**排查忌讳：不要对 push2 连发探测请求**（用 `service/scripts/probe-push2.mts`，默认只有 9 个请求），那正是触发 ② 的原因（今天就是探测把这几条路径打挂的）。
- **踩过的坑（2026-09-29 修复）**：`toolHandlers.get_concept_sectors` 曾误按 `unpack(res)?.data?.items` 解析，而该路由的 `data` 是**扁平数组**（和 `/market/sectors` 同款信封），所以恒返回空 `items`；并且它早期直接复用了**行业**板块端点（`m:90+t:2`），契约里写的「驱动事件/成分股数量」从未接通。旧文件已删，**同类错在 2026-10-14 又犯了一次**（见上）。
- **板块条数天花板比 `limit` 小得多（2026-10-13 核实）**：`/market/sectors` 的 `limit` 在 route 与 service 都 clamp 到 1..`MARKET_SECTOR_MAX_LIMIT`（=120），但东财 `clist/get` **单页硬上限 100**（`pz` 传 200/500 也只回 100，要 `pn` 翻页）而 `EastMoneyMarketProvider.sectors()` 固定 `pn=1&pz=100` → 实际只拿得到「按涨跌幅降序的前 100 名」（`fs=m:90+t:2` 实测 `total=496`，含 Ⅱ/Ⅲ 级细分行业）；同花顺回退 90 个。所以**调大 `limit` 没用**（原先在无人引用的旧组件 `MarketDashboard.vue` 里有个无效的 `:limit="500"`，该文件 2026-10-13 已删）。要全部 496 个得加翻页，尚未做。
- **涨跌幅字段是「字符串 + 数值」双份**（`change_pct: "+11.94%"` / `raw_change: 11.94`）：前端展示一律用 `fmtPercentPreferNumber(raw_change, change_pct)`，直接 `fmtPercent(change_pct)` 会因 `isFiniteNumber` 类型检查整列显示 `--`（2026-10-13 修，仅前端，API 契约不变）。
- **踩过的坑（2026-09-29 修复）**：`toolHandlers.get_concept_sectors` 曾误按 `unpack(res)?.data?.items` 解析（见上条「概念板块的两层坑」）。
- **踩过的坑（2026-10-08 修复）——「空结果被当成成功缓存」**：`complete_sector_spot` 曾 `except → return {"date":"","items":[]}`，而 `cli/shared/file_cache.py` 对返回值**没有门槛**，空结果照样落盘 → 一次瞬时故障（当天 15:17 同一分钟 kline/money_flow 也全挂）变成**整整 1 小时的「所有板块数据源均不可用」**；页面「暂无数据」但上游其实一直正常。修法：**失败时 `raise`（含空 DataFrame）而不是 return 空** —— `file_cache` 只在正常返回时落盘，所以抛异常天然不写缓存，service 端立刻看到错误并可重试（顺带让被 `runPython` 丢弃的 python stderr/traceback 进了 service 日志）。同一模式已修 `_concept_events` / `complete_concept_spot`。**排查口诀**：板块为空先看 `python/Data/cache/sector_spot.json` 是不是 `{"date":"","items":[]}`，是就删掉它再试（别再怀疑上游）。遗留同类：`complete_market_money_flow` 也是 `except → return {}`，只是它没有 `@file_cache`。

### K 线 / 近7日A股成交量 (market kline & volume)

2026-09-29 起 A 股 K 线链路曾整体失效，连带「近7日A股成交量」为空。

**链路**：`/api/market/volume/7days` → `getAVolume7Days()` → `getMarketKline('sh000001'|'sz399001')`
→ `ProviderChain([joinquant, tencent, stock-sdk, eastmoney])` → 失败才落 Python `data_complete.py --type kline`。

**根因（两层）**：
1. 4 个 provider 全挂：joinquant 无 key；旧的腾讯端点 `web.ifzq.gtimg.cn/app/app/kline/kline` 失效（返回 `{"code":11,"msg":"No dispatch info found"}`）；stock-sdk 与 eastmoney 的 kline 都走 `push2his.eastmoney.com`，而该 host（含 `33/63/7/91.push2his` 子域）已被反爬切断（`RemoteDisconnected` / `ERR_EMPTY_RESPONSE`），只剩 `push2ex`/`datacenter-web` 可用。
2. 唯一能用的回退 akshare（`stock_zh_index_daily`，新浪源）在 `python/cli/data_complete.py:95` 硬编码 `"amount": None`，而 `getAVolume7Days()` 只收 `amount != null` 的行 → 全部被过滤，返回 `{success:true, data:[]}`。

**修复**：
- `TencentMarketProvider.kline()` 改用腾讯新格式端点 `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get?param=<code>,<period>,<start>,<end>,<count>,<fq>`（备用 `web.ifzq.gtimg.cn/appstock/app/fqkline/get`，但只有 6 列、无成交额）。行内 **`[8]` = 成交额（万元）**，写回 `KlineDto.amount` 时 `×1e4` 转**元**（与 EastMoney/akshare 对齐）；`[5]` = 成交量（手）、`[7]` = 换手率。指数 node 键为 `day/week/month`，个股复权为 `qfqday/hfqday`。`count` 才是返回条数（`start` 只是钳制），所以先取足量、再按 `[startDate,endDate]` 过滤。
- **腾讯 `count` 硬上限 2000**（2002 起直接返回空 data）→ 时间选「所有」（不带 `startDate`）时按 2000 分页往回取（`end` = 上一页最早一根的前一天，最多 12 页）。上证指数 1990 起 8738 根 ≈ 5 次请求 0.9s，缓存 1h。改之前「所有」只有 320 根日 K / 200 根周 K（周 K 正好从 2022-12 开始，看着像「数据只到 2022 年」）。
- `getAVolume7Days()` 不再谎报：`allSettled` 的 rejection 与「结果为空」都会 `logger.error`，空结果返回 `success:false`。
- 同一修复也恢复了个股 K 线（`StockPopup` 走 `/api/market/kline/:code`）。

**测算/验证口径**：2026-09-29 上证 `[8]=66170429.28` 万元 == 同响应 `qt` 的 `661704292801` 元；`sz600000` `[8]=73974.10` 万元 ≈ `805097 手 × 100 × 9.18 元`。

**注意**：`market:kline:*` TTL 1h 且为内存缓存，改完需重启 service 才能即时看到新数据。

**仍存在**：`python/cli/data_complete.py` 的 akshare kline 只支持指数且无 `amount`（`stock_zh_index_daily`），个股 Python 回退会返回空；baostock 分支当前也无输出。

### A 股报价的成交量/成交额字段（2026-10-15 修复）

腾讯 `qt.gtimg.cn` 报价行的硬事实（实测）：`[6]`=成交量（**手**）、`[7]`=**外盘**（指数恒 0）、
`[35]`=`价/成交量/成交额` 三段式（末段**元**）、`[37]`=成交额（**万元**）。

- 现象：指数详情页「成交额」恒 `--`（`amount=0`）、成交量裸数字；个股成交额显示成外盘手数（茅台 32619）。
- 修法：`parseQtQuotes` 改用 `[35]` 末段，退化 `[37]×1e4`（新增 `parseQtAmount()`）。
- **影响面超出指数页**：`/api/market/quotes` 的所有消费方（`getCombinedIndices` / `getMarketOverview` / 组合）都曾拿到错误的 `amount`。
- 海外**不能照抄这张表**（见 `.pi/plans/index-detail-volume-amount.md` §2.6）：港股 `[37]` 是万港元（×1e4 对）；美股个股 `[37]` 已是美元（**不能乘**）；美股**指数** `[37]` ≈ 成交量×指数点位（腾讯合成值，东财 `f48` 也不提供）→ 应返回 `null`，**别当成交额展示**。
- 前端展示用 `fmtVolumeLots`（手→万手/亿手）/ `fmtAmountYi`（元→亿）；K 线 tooltip 用 `fmtMagnitude`（不带单位，避免给港股/美股贴错「手」）。

> 回归测试：`service/src/__tests__/providers/tencent-a-share-quotes.test.ts`（真实行 fixture）。

### 全球指数/加密的成交量成交额（2026-10-15，Step 2）

`qt.gtimg.cn` 的**指数行**字段（与 A 股行不同）：`[36]`=成交量、`[37]`=成交额；单位按市场：

- **港股指数**（HSI/HSCEI）：`[36]/[37]` 是「万」（×1e4 → 股 / 港元）。
  ⚠️ 港股**个股**行不是这样（`hk00700` 的 `[6]/[37]` 直接是股/元、kline `row[8]` 才是万元），别把个股结论套到指数上。
- **美股指数**（DJI/NDX/SPX）：`[37]` 恒等于「成交量 × 指数点位」（腾讯合成值），**不是货币成交额** → 一律 `null`；
  东财 `push2 stock/get?secid=100.DJIA` 的 `f48` 也是 `0`（不提供）。`[36]` 是真实成分股成交量（新浪 `gb_$dji` 同值）→ 保留。
- **加密**（Binance 24hr ticker）：`volume` = base asset（BTC）、`quoteVolume` = USDT → `amount`。

➡️ `GlobalIndexDto` 因此加了 `volume`/`amount`（可选）；`getGlobalIndexDetail` / `getCryptoIndexDetail` 只拿 K 线兜底 **volume**
（K 线 amount 对美股是脏值，见下条）。前端 `fmtVolume(val, unit)` 的单位按 market 选：A 股手 / 港股·美股股 / 加密币种代码；
美股指数成交额为 `null` 时卡片带 tooltip 说明「数据源不提供」，避免看起来像故障。

> 已修（Step 3）：`fetchKlineFromTencent` 现调 `parseTencentKlineAmount(row[8], qtCode)` ——
> `sh/sz/bj/hk` ×1e4，`us*` 个股原值，`us*` **指数**（`GLOBAL_INDEX_DEFS` 里那三个）直接 `null`。
> 回归测试：`tencent-market-kline.test.ts`（HK ×1e4 / 美股指数 null / A 股不变）。详见 `.pi/plans/index-detail-volume-amount.md`。

### 回测净值口径：份额拆分 / 分红（2026-10-08 修复）

**现象**：一只有过**份额拆分**的 ETF，整条回测都是错的 —— 512010 六年「−80.6%」（实际 −22.3%）、
513500 六年「+10.2%」（实际 +120.5%）、159928「−78.8%」（实际 −15.0%）。带止损的策略更惨：
拆分当天被读成 −75% 的暴跌，直接触发清仓。

**根因**：取数时只用了 `items[].nav`（**单位净值**）。份额拆分当天单位净值本身就是腰斩的
（512010 在 2021-06-24 由 3.206 → 0.8207，1:4；513500 在 2022-03-28 由 2.7551 → 1.3924，1:2；
515220 在 2024-04-10、512800 在 2025-07-03、515000 在 2025-09-04、512480 在 2021-03-25 与 2026-07-01），
而 `nav_history.acc_nav`（**累计净值**）在拆分当天是连续的、且已把分红累计进来（004102 债券六年
单位净值 +9.8% / 累计净值 +23.6%）—— 数据一直在库里，只是没有消费方。

**修复**：新增 `packages/core/src/backtest/navSeries.ts` 的 `toReturnNavPoints()`：**优先 `accNav`**，
累计净值覆盖 <95% 的点时才退回 `nav`（货币基金两者相同）。三个取数点全部接上：
`service/src/services/backtestService.ts`（pi 工具 + 代码沙箱）、
`service/src/services/fundService.ts:getFundNavBatch`（筛选库风险指标）、
`frontend/src/services/backtest/runBacktestForFund.ts`（页面）。
**别把两者混用**：展示口径（实时估值、持仓成本、净值曲线）仍读单位净值 `nav`。
排查口诀：回测里某个 ETF 出现 −50%/−75% 的单日跳变或「长期巨亏」，先去 `nav_history` 对一下 `acc_nav/nav` 的比值有没有跳台阶。

### 基金重仓股（持仓明细）数据源（2026-10-13 修复）

**现象**：基金详情页「持仓明细」的**名称列显示成代码**、「占比」整列消失、「行业」恒空。

**根因（两层）**：
1. 东财已从 `fund.eastmoney.com/pingzhongdata/<code>.js` **删掉 `Data_InverstPositionDetail`**（现在只剩
   `var stockCodes` / `stockCodesNew` / `zqCodes`，全脚本无任何股票名/占比字段）。`EastMoneyFundProvider.holdings()`
   仍按旧变量解析 → `detailMap` 恒空 → 名称回退成 `cleanCode`、占比全 `null`。
2. holdings DTO（`FundHoldingItemDto`）与 `fundService` 的 `portfolio.stock_codes_new` **根本没有行业字段**，
   前端 `FundPortfolio.vue` 的 `displayIndustry()` 永远取不到 → 行业列恒空。

**修复**：`holdings()` 主源改成**东财移动 F10**
`https://fundmobapi.eastmoney.com/FundMNewApi/FundMNInverstPosition?FCODE=<code>&deviceid=1&plat=Android&product=EFund&version=6.2.8`
一次请求给 `GPDM`(代码)/`GPJC`(名称)/`JZBL`(占净值比)/`TEXCH`(1=上海,2=深圳,其余=海外)/`INDEXNAME`(行业)。
失败才回退 pingzhongdata 的代码 + `push2 .../ulist.np/get?fields=f12,f13,f14,f100` 一次批量补名称/行业
（占比在回退路径拿不到，老实给 null，**不再编造 0**）。DTO 加 `industry`；`fundService` 的 `stock_codes_new` 带上它。

**两个必须记住的坑**：
- **UA 必须是非桌面浏览器**：带上 `core/fetch.ts` 默认的桌面 Chrome UA 会被 fundmobapi 回
  `{"Datas":null,"ErrCode":61136403,"ErrMsg":"网络繁忙，请稍后重试！"}`（实测 chrome=false；
  okhttp/android/mobile-chrome/curl/空 UA 都=true）→ provider 里显式用 `okhttp/4.9.0`。
- **占比口径是百分数**（`JZBL:"9.77"` = 9.77%）。旧代码对 `zhanbijjzc` 做 `ratio/100` 存小数、而前端
  `formatRatio`/`useFundRealtimeBase` 都按 `${num}%` 渲染 —— 修数据源时**不要**再 /100，否则差 100 倍。
- 边界：`fundStocks: []` 是合法结果（ETF 联接/FOF 没有直接持股），不能当失败去回退；QDII 代码是美股 ticker
  （`TEXCH=7`、`INDEXNAME="--"`）→ market/symbol/industry 全 null。

**回归测试**：`service/src/__tests__/providers/eastmoney-fund-provider.test.ts` 的 `holdings` 组
（主源映射 / 空列表合法 / 回退补名称行业 / push2 失败仍返回代码）。

### 指数估值 PE 分位（2026-10-22 新增）

`GET /api/market/index/:code/valuation` → 指数详情页底部的估值卡（当前 PE、窗口分位、机会/中位/危险值 = 20/50/80 分位 PE）。

- **唯一数据源**是蛋卷 `danjuanfunds.com/djapi/index_eva/pe_history/<SH000300>?day=all`（周频、2016-10 起、无 key，0.3s/17.8KB）。
  乐咕是月频 + 等权/加权两套口径，中证官方只有最近 20 个交易日，韭圈儿要签名 —— **换源会让分位和分档值不可比**，所以不做备源、不做多源平均。
- **口径差 1–2 倍（2026-10-22 实测）**：沪深300 蛋卷 12.73 / 乐咕加权 12.06 / 乐咕**等权 28.62** / 中证官方 13.76；科创50 64.22~106.02。
  分位窗口同样是口径的一部分：同一口径下沪深300 全历史（2005 起）分位 41%、近 10 年 50%。
- 分位算法在 `packages/core/src/valuation.ts`（`count(pe<当前)/n`，并列不取中点；分档值用线性插值 = PERCENTILE.INC）。
  蛋卷自带 `pe_percentile` 是它内部日频算的（0.498），我们按周频复现 0.496 —— 差 0.2pp 属正常，别当成 bug。
- **时间戳按北京时间格式化**：`ts` 是北京 00:00（UTC 前一天 16:00），直接 `toISOString()` 会退一天（与快讯那个 8 小时坑同源）。
- **未覆盖**（显示「暂无估值数据」）：`sh000001 上证指数`、`sh000510 中证A500`、`sh000698 科创100`、`sz399673 创业板50`、`sz399005 深证100`、`sz399295 科创创业50`。
  **不要**拿乐咕「沪市平均市盈率 15.94」冒充上证指数（中证官方 14.93，历史分位完全不同）。
  **已覆盖但容易被漏记**：`sh000015 上证红利`、`sh000903 中证100`（2026-11-27 扫 15 个代码时实测有数据）。蛋卷到底收录多少个（旧注释说 63 个）没扫完，**别凭印象断定某只「没数据」**，先请求一次。
- 降级：任何失败都是 `200 + data_status: 'unavailable'`，且 **`unavailable` 不进缓存**（成功缓存 6h）。日志关键字 `index valuation unavailable`。
- 回归测试：`service/src/__tests__/{core/valuation,providers/danjuan-valuation,services/index-valuation}.test.ts` + `frontend/src/__tests__/components/IndexValuation.test.ts`；黄金数字钉在 `service/src/__tests__/fixtures/danjuan-pe.ts`（516 个真实周频 PE）。详见 `docs/market-index-valuation.md`。
- **2026-11-27 加 PB/ROE/股息率/分红率**：同源另一个端点 `/djapi/index_eva/detail/<SH000300>`（0.3s，匿名可用，`/percent` 才要登录）一次给 `pe/pb/roe/yeild`。`ROE` 就是 `PB/PE` 的恒等式（不是独立财报统计），`分红率 = 股息率 × PE`（沪深300 实测 3.03%×13.37 = 40.5%）。
  - **这几项是附加项**：detail 挂了只让 4 个字段变 null，PE 分位不受影响（`Promise.all` 里单独 `.catch(() => null)`）。
  - **`metrics_as_of` ≠ `as_of`**：PE 序列是周频、detail 是日更，两者可能差几天 —— DTO 故意给两个日期字段，别合成一个。
  - 跨源口径实测（沪深300 同一天）：PE 蛋卷 13.37 / 乐咕 12.60 / 中证官方 13.84，PB 1.3285 / 1.31 —— 差 6%~20%，所以仍坚持单一源，不混用。乐咕（`stock_index_pe_lg`/`stock_index_pb_lg`）是**月频 260 行 ≈ 21 年**且多两套口径（等权/中位数），只能做长窗口对照，不做分位。
  - 全A **没有加权** ROE：`stock_a_all_pb`/`stock_a_ttm_lyr` 只给等权与中位数，加权全A 无免费源（拼 300/500/1000 是三个不同总体，不是全A）。
  - **分位 ≠ 贵贱**（2026-11-27 实测）：上证红利分位 98.8% 而 PE 仅 9.48、上证50 分位 92.1% 而 PE 仅 12.05、创业板指分位 5.8%。分位只是相对自身 10 年历史的排名，红利/价值类因盈利增长慢，PE 上升会把分位推到极值而绝对值仍很低。工具 note 已带这句警告，改描述时别删。

### 宏观月度指标（2026-11-27 新增）

`GET /api/agent/tools` 里的 `get_macro_indicators`（无 HTTP 路由，只给 pi 用）：PPI / M1 / M2 同比 + `M1−M2` 剪刀差 + 近 13 个月序列。

- 链路：`agent/toolsMacro.ts` → `services/macroService.ts` → `runPython data_complete.py --type macro` → akshare（`macro_china_ppi` + `macro_china_money_supply`，各 0.3s）。
- 缓存：python 侧 `file_cache` 24h，service 再挡 24h（`ttl.marketMacro`，月度数据不需要更短）；**`unavailable` 不进缓存**（同 breadth）。`runPython` 显式传 `timeoutMs: 15_000`（接口正常 0.3s，默认 30s 只会让卡住变缺点）。
- **DTO 有两个月份**：`as_of` 是 M1/M2 的、`ppi_as_of` 是 PPI 的。两者发布节奏不严格同步，别合并成一个字段（合并后 PPI 会被标成别的月份）。`m1_m2_gap: null` 表示两列不同期，**不是 0**。
- **三个实测坑**：① `macro_china_ppi()` 是**新→旧**（首行最新），而 `macro_china_ppi_yearly()` 停在 2025-09 且末行 NaN —— 用错会拿到十年前的数；② `macro_china_money_supply()` 的同比列名带括号和 `-`，**按位置取会取成「数量(亿元)」**；③ 取不到要 `raise` 不能 `return {}`，否则 `file_cache` 把「没有宏观数据」钉住 24h（板块那边踩过同一个坑）。
- 单源，没有交叉校验：口径只有统计局/东财一套，同比不是环比，M1 是新口径。
- 2026-10 实测：PPI 同比 +5.7（连续 13 个月回升、2026-03 转正）、M1 +4.4、M2 +7.1、剪刀差 −2.7pp —— **PPI 同比为正 ≠ 内需回暖**，出厂价回升也可能与需求无关，别直接这么读。

### 快讯 (flash news)

`GET /api/news/flash` 聚合 **东方财富 / 百度股市通 / 财联社** 三家（`Promise.allSettled` → 按标题去重 → `publishedAt` 降序 → 切片），**不写缓存**。

- **财联社 provider 曾整条死掉（2026-10-10 → 2026-10-14）**：`https://www.cls.cn/nodeapi/telegraphList` 变成 **404**（回 Next.js 的 404 页），
  每次调用都被 `eastmoneyRequest` 的熔断器记账 → 日志里 `eastmoney breaker open: www.cls.cn/nodeapi/telegraphList` **每小时 20–60 条**
  （快讯靠东财/百度顶着，用户侧无感，所以一直没人发现）。新端点是 `/v1/roll/get_roll_list`，**必须带签名**。
- **签名算法**（照抄 akshare `stock_info_global_cls`，参数顺序进 hash 不能改）：
  `md5(sha1(urlencode({app,category,last_time,os,refresh_type,rn,sv})))`，`last_time` = 当前秒级时间戳。
  `buildClsSignedQuery(count, nowMs)` 暴露出来就是给测试用的，`cls-news.test.ts` 里钉了一个**由 python 算出**的对照 hash —— 算法漂了会红。
- **两个静默坑**：① `rn` 上限 **50**（50 可用、**51 直接回 0 条且不报错**），而调用方传的是 `count*2` → count ≥ 26 时整批丢；
  ② 该接口 `title` 常是**空串**、正文在 `brief`/`content`（同一段），`ctime` 是**秒级时间戳**。
  ③ 时间戳必须按**东八区**格式化：`formatNewsTime` 原来用 `toISOString()`（UTC），会让这些条目凭空差 8 小时、在「最新在前」的排序里沉到列表底部（这正是外面看不见财联社的原因）。
- 熔断器是**按 host+pathname** 记账，但日志前缀写着 `eastmoney` —— 出现非东财域名的 `eastmoney breaker open` 不要觉得奇怪。

### 移动端布局（2026-10-30 修复）

**触摸尺寸只用 density，不用断点**：`frontend/src/main.ts` 按 `<768px` 设 `html[data-density="touch"]`（44px 控件）。
库里那条 `@media (max-width:768px){ button,a,input…{min-height:44px} }` 已删除 —— 它只改高度不改内距，把
`.r-btn--small` 压成 28×44 的畸形形状。新增控件请靠 density，**别再写全局 min-height**。

**页面滚动收在 `.app-main` 内部（2026-11-28）**：`#app { height: 100dvh; overflow: hidden }` + `.app-main { overflow-y: auto; min-height: 0 }`。
文档一旦滚起来，6px 细滚动条会缩窄视口，底部 `RTabBar`（`position: fixed; left/right: 0`）就比窗口窄 6px（390 窗 → tabbar 384.6）。
连带的两条约定：路由切换自己 `appMain.scrollTo({ top: 0 })`（router 的 `scrollBehavior` 只管文档，已失效）；
`max-width: 1920px` 也从 `.app-main` 挪到 `.dashboard-layout / .main-layout`，滚动条才贴窗口右边而不是内容中间。

手机上的 6 个根因（都是「量一下就知道」的类型，别凭肉眼断言）：

- **`1fr` 带 min-content 下限**：`FundDetail.css` 的 `.dashboard{1fr 380px}` 把宽内容顶出屏幕（390 宽下整页横溢 36px）
  → 一律写 `minmax(0,1fr)`。
- **flex 项缺 `min-width:0`**：`.header-search .search-box` 里的 `.search-bar` 自动最小宽 = 内容宽 267px，
  360 宽下整页横溢 13px（顺带把刷新圆按钮挤成 18px）→ 两边都要 `min-width:0` + 按钮 `flex-shrink:0`。
- **不换行 + 外层 `overflow:hidden`**：`.screening-header` 不换行时「更新数据」按钮被 `.fund-screening` 裁掉（手机上点不到）。
- **写死列数**：`.overview-grid` 6 列、`FundBasicInfo` 的左右两组、`MarketOverview` 的 `.section-header`
  在手机上互相压字 → 各自加 ≤768 / ≤480 覆盖。
- **CodeMirror 要父容器定高**：`.code-editor{height:100%}` 在 `height:auto` 的父容器里会按全文撑开（实测 2886px）。
- **库侧同类**：`RAlertBell` 面板 320px 右对齐在 390 宽下 x=**-110**（已改成 ≤480 贴边浮层）；`RModal` 的数值 width
  现在带 `max-width:100%`，否则 680px 弹窗只能靠 flex 硬挤。

**验收方式**：Electron（bow 自带）离屏渲染 360/390 × 9 条路由，断言 `documentElement.scrollWidth <= innerWidth`、
无 `overflow:hidden` 裁切、无 <32px 点击目标。改完页面先跑这个再看截图，比猜快。
