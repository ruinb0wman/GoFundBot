import { cache, cacheThrough, ttl } from '../core/cache.js';
import { AppError, assertCode } from '../core/errors.js';
import { logger } from '../core/logger.js';
import { ProviderChain } from '../core/providerChain.js';
import { dataSourceScorer } from '../core/dataSourceScorer.js';
import { runPython } from './pythonRunner.js';
import { fetchUrl } from '../core/fetch.js';
import type { ServiceResult } from '../types/common.js';
import { StockSdkMarketProvider } from '../providers/stock-sdk/stockSdkMarketProvider.js';
import { EastMoneyMarketProvider } from '../providers/eastmoney/eastmoneyMarketProvider.js';
import { YahooMarketProvider } from '../providers/yahoo/yahooMarketProvider.js';
import { TencentMarketProvider } from '../providers/tencent/tencentMarketProvider.js';
import { JoinQuantMarketProvider } from '../providers/joinquant/joinquantMarketProvider.js';
import { fetchBinanceCryptoKline, fetchBinanceCryptoQuotes } from '../providers/binance/binanceClient.js';
import {
  GLOBAL_INDEX_DEFS,
  findCryptoDef,
  findGlobalIndexDef,
  isCryptoSymbol,
  isGlobalIndexSymbol,
} from '../providers/globalIndexDefs.js';
import type {
  ConstituentDto,
  ConstituentListDto,
  GlobalIndexDto,
  GlobalIndexListDto,
  IndexDto,
  IndexListDto,
  KlineDto,
  KlineOptions,
  MarketBreadthDto,
  MarketMoneyFlowDto,
  MarketProvider,
  MarketQuoteDto,
  NorthFlowDto,
  ProviderChainResult,
  ProviderErrorSummary,
  SectorListDto,
  StockMoneyFlowDto,
} from '../providers/types.js';

export type { KlineDto, MarketQuoteDto } from '../providers/types.js';
export type { ConstituentListDto, IndexListDto, SectorListDto } from '../providers/types.js';

export interface IndexDetailDto {
  code: string;
  name: string;
  price: number | null;
  change_amt: number | null;
  change_pct: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  prev_close: number | null;
  volume: number | null;
  amount: number | null;
  amplitude: number | null;
  market: string;
}

export interface KlineQuery {
  period?: string;
  adjust?: string;
  startDate?: string;
  endDate?: string;
}

const tencentMarketProvider = new TencentMarketProvider();
const joinQuantMarketProvider = new JoinQuantMarketProvider();
const stockSdkMarketProvider = new StockSdkMarketProvider();
const eastMoneyMarketProvider = new EastMoneyMarketProvider();
const yahooMarketProvider = new YahooMarketProvider();

export async function getMarketQuotes(symbolsParam: string | undefined): Promise<ServiceResult<MarketQuoteDto[]>> {
  const symbols = parseSymbols(symbolsParam);
  const key = `market:quotes:${symbols.join(',')}`;
    const chain = new ProviderChain<MarketProvider>([tencentMarketProvider, stockSdkMarketProvider, eastMoneyMarketProvider], dataSourceScorer);
  const result = await cacheThrough(key, ttl.marketQuotes, () =>
    chain.run('market.quotes', (provider) => provider.quotes(symbols), { timeoutMs: 5000 })
  );

  return toServiceResult(result);
}

export async function getMarketKline(symbol: string, query: KlineQuery): Promise<ServiceResult<KlineDto[]>> {
  if (isGlobalIndexSymbol(symbol)) {
    return getGlobalIndexKline(symbol, query);
  }
  if (isCryptoSymbol(symbol)) {
    return getCryptoKline(symbol, query);
  }
  const stockSymbol = assertStockSymbol(symbol);
  const options = parseKlineOptions(query);
  const key = `market:kline:${stockSymbol}:${JSON.stringify(options)}`;

  const cached = cache.get<ProviderChainResult<KlineDto[]>>(key);
  if (cached) return toServiceResult(cached);

  try {
    const chain = new ProviderChain<MarketProvider>([joinQuantMarketProvider, tencentMarketProvider, stockSdkMarketProvider, eastMoneyMarketProvider], dataSourceScorer);
    const result = await chain.run('market.kline', (provider) => provider.kline(stockSymbol, options), { timeoutMs: 5000, validate: (data) => Array.isArray(data) && data.length > 0 });
    return toServiceResult(cache.set(key, result, ttl.marketKline));
  } catch (err) {
    logger.error('All kline providers failed, trying akshare fallback', {
      symbol: stockSymbol,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  try {
    const { data, source } = await getMarketKlineFromPython(stockSymbol, options);
    const result: ProviderChainResult<KlineDto[]> = {
      data,
      provider: source,
      fallback: true,
      stale: false,
      providerErrors: [],
    };
    return toServiceResult(cache.set(key, result, ttl.marketKline));
  } catch (fallbackErr) {
    logger.error('Python kline fallback also failed', {
      error: fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
    });
    throw new AppError('PROVIDER_UNAVAILABLE', 'All providers failed for market.kline', 503);
  }
}

async function getMarketKlineFromPython(stockSymbol: string, options: KlineOptions): Promise<{ data: KlineDto[]; source: string }> {
  const sources = ['baostock', 'akshare'];
  for (const source of sources) {
    const data = await _tryPythonKlineSource(source, stockSymbol, options);
    if (data.length > 0) return { data, source };
  }
  return { data: [], source: 'none' };
}

async function _tryPythonKlineSource(source: string, stockSymbol: string, options: KlineOptions): Promise<KlineDto[]> {
  const startDate = options.startDate ?? '';
  const endDate = options.endDate ?? '';
  try {
    const result = await runPython<Record<string, unknown>>('data_complete.py', {
      args: [
        '--source', source,
        '--type', 'kline',
        '--code', stockSymbol,
        '--start_date', startDate,
        '--end_date', endDate,
      ],
      timeoutMs: 60_000,
    });
    const rawItems = (result?.kline ?? []) as Record<string, unknown>[];
    return rawItems.map((item) => {
      const date = String(item.date ?? '');
      const timestamp = date ? new Date(date).getTime() : null;
      return {
        code: stockSymbol,
        date,
        timestamp,
        open: toNullableNumber(item.open),
        close: toNullableNumber(item.close),
        high: toNullableNumber(item.high),
        low: toNullableNumber(item.low),
        volume: toNullableNumber(item.volume),
        amount: toNullableNumber(item.amount),
        change: toNullableNumber(item.change),
        changePercent: toNullableNumber(item.changePercent),
        turnoverRate: null,
      } as KlineDto;
    });
  } catch {
    return [];
  }
}

async function getNorthFlowFromAkshare(): Promise<NorthFlowDto> {
  const result = await runPython<Record<string, unknown>>('data_complete.py', {
    args: ['--source', 'akshare', '--type', 'north_flow'],
    timeoutMs: 60_000,
  });

  const northFlow = (result?.north_flow ?? {}) as Record<string, unknown>;
  const total = (northFlow.total ?? {}) as Record<string, unknown>;
  const sh = (northFlow.sh ?? {}) as Record<string, unknown>;
  const sz = (northFlow.sz ?? {}) as Record<string, unknown>;

  // 北向资金净流入自 2024-08-19 起停止披露（NET_DEAL_AMT 恒为 null），只有成交总额还有值。
  // 单位：deal_amt 是百万元（亿元 = 值 / 100），不是万元。
  return {
    date: String(total.date ?? ''),
    shNetInflow: toNullableNumber(sh.net_deal_amt),
    szNetInflow: toNullableNumber(sz.net_deal_amt),
    totalNetInflow: toNullableNumber(total.net_deal_amt),
    shDealAmount: toNullableNumber(sh.deal_amt),
    szDealAmount: toNullableNumber(sz.deal_amt),
    totalDealAmount: toNullableNumber(total.deal_amt),
  };
}

async function getMarketMoneyFlowFromAkshare(): Promise<MarketMoneyFlowDto> {
  const result = await runPython<Record<string, unknown>>('data_complete.py', {
    args: ['--source', 'akshare', '--type', 'money_flow'],
    timeoutMs: 30_000,
  });

  const mf = (result?.money_flow ?? {}) as Record<string, unknown>;
  return {
    date: String(mf.date ?? ''),
    mainNetInflow: toNullableNumber(mf.mainNetInflow),
    superLargeNetInflow: toNullableNumber(mf.superLargeNetInflow),
    largeNetInflow: toNullableNumber(mf.largeNetInflow),
    mediumNetInflow: toNullableNumber(mf.mediumNetInflow),
    smallNetInflow: toNullableNumber(mf.smallNetInflow),
  };
}

export async function getGlobalIndexKline(symbol: string, query: KlineQuery): Promise<ServiceResult<KlineDto[]>> {
  const globalSymbol = assertGlobalIndexSymbol(symbol);
  const options = parseGlobalKlineOptions(query);
  const key = `market:kline:global:${globalSymbol}:${JSON.stringify(options)}`;
  // 腾讯覆盖美股/港股指数（秒回），东财补日经/韩国/英德法/印度（`100.<code>`），Yahoo 末位兜底。
  // validate 必须有：腾讯对未收录代码返回空数组，否则会被当成成功、不再降级。
  const chain = new ProviderChain<MarketProvider>([tencentMarketProvider, eastMoneyMarketProvider, yahooMarketProvider], dataSourceScorer);
  const result = await cacheThrough(key, ttl.marketGlobalKline, () =>
    chain.run('market.kline', (provider) => provider.kline(globalSymbol, options), {
      timeoutMs: 6000,
      validate: (data) => Array.isArray(data) && data.length > 0,
    })
  );

  return toServiceResult(result);
}

export async function getCryptoKline(symbol: string, query: KlineQuery): Promise<ServiceResult<KlineDto[]>> {
  const cryptoSymbol = symbol.toUpperCase();
  const options = parseGlobalKlineOptions(query);
  const key = `market:kline:crypto:${cryptoSymbol}:${JSON.stringify(options)}`;

  const cached = cache.get<ProviderChainResult<KlineDto[]>>(key);
  if (cached) return toServiceResult(cached);

  try {
    // Binance 直接支持 startTime/endTime —— 顺手补上原 Yahoo 路径把 startDate/endDate 丢掉的问题。
    const points = await fetchBinanceCryptoKline(cryptoSymbol, {
      period: options.period,
      startDate: options.startDate,
      endDate: options.endDate,
    });

    const data: KlineDto[] = points.map(point => ({
      code: cryptoSymbol,
      date: point.timestamp ? new Date(point.timestamp).toISOString().slice(0, 10) : '',
      timestamp: point.timestamp,
      open: point.open,
      close: point.close,
      high: point.high,
      low: point.low,
      volume: point.volume,
      amount: null,
      change: null,
      changePercent: null,
      turnoverRate: null,
    }));

    // Calculate change and changePercent
    for (let i = 1; i < data.length; i++) {
      const prev = data[i - 1].close;
      const curr = data[i].close;
      if (prev != null && curr != null && prev !== 0) {
        data[i].change = Math.round((curr - prev) * 100) / 100;
        data[i].changePercent = Math.round(((curr - prev) / prev) * 10000) / 100;
      }
    }

    const result: ProviderChainResult<KlineDto[]> = {
      data,
      provider: 'binance',
      fallback: false,
      stale: false,
      providerErrors: [],
    };
    return toServiceResult(cache.set(key, result, ttl.marketGlobalKline));
  } catch (err) {
    logger.error('Crypto kline fetch failed', {
      symbol: cryptoSymbol,
      error: err instanceof Error ? err.message : String(err),
    });
    throw new AppError('PROVIDER_UNAVAILABLE', `Failed to fetch crypto kline for ${cryptoSymbol}`, 503);
  }
}

async function getGlobalIndexDetail(def: { code: string; name: string }): Promise<ServiceResult<IndexDetailDto>> {
  // 报价直接复用批量结果（15s 缓存、腾讯一次请求拿 5 只），不再单独打 Yahoo 单只接口。
  const [quoteResult, klineResult] = await Promise.allSettled([
    getGlobalIndices(),
    getGlobalIndexKline(def.code, { period: 'daily' }),
  ]);

  let code = def.code;
  let name = def.name;
  let price: number | null = null;
  let changeAmt: number | null = null;
  let changePct: number | null = null;
  let open: number | null = null;
  let high: number | null = null;
  let low: number | null = null;
  let prevClose: number | null = null;
  let volume: number | null = null;
  let amount: number | null = null;
  let market = '全球';

  if (quoteResult.status === 'fulfilled') {
    const q = (quoteResult.value.data.items ?? []).find(
      (item) => item.code.toUpperCase() === def.code.toUpperCase()
    );
    if (q) {
      price = q.price;
      changeAmt = q.changeAmount;
      changePct = q.changePercent;
      open = q.open;
      high = q.high;
      low = q.low;
      prevClose = q.prevClose;
      volume = q.volume ?? null;
      // 美股指数没有可用的成交额（腾讯是合成值，见 `parseTencentGlobalQuotes`）
      amount = q.amount ?? null;
      if (q.market) market = q.market;
    }
  }

  if (klineResult.status === 'fulfilled' && klineResult.value.data?.length) {
    const data = klineResult.value.data;
    const latest = data[data.length - 1];
    if (open == null) open = latest.open;
    if (high == null) high = latest.high;
    if (low == null) low = latest.low;
    prevClose = data.length >= 2 ? data[data.length - 2].close : (prevClose ?? latest.close);
    // 只拿 K 线兜底成交量：K 线的 amount 对美股是脏值（Step 3 未修），不能回填。
    // 东财的海外指数 K 线 volume 恒为 0 → 当未知（null），别把 0 当「没成交」。
    if (!volume) volume = latest.volume || null;
  }

  const amplitude = high != null && low != null && prevClose != null && prevClose !== 0
    ? +(((high - low) / prevClose) * 100).toFixed(2)
    : null;

  const data: IndexDetailDto = {
    code,
    name,
    price,
    change_amt: changeAmt,
    change_pct: changePct,
    open,
    high,
    low,
    prev_close: prevClose,
    volume,
    amount,
    amplitude,
    market,
  };

  return {
    data,
    provider: quoteResult.status === 'fulfilled' ? quoteResult.value.provider : 'none',
    fallback: quoteResult.status !== 'fulfilled' || klineResult.status !== 'fulfilled',
    cached: false,
    stale: false,
    updatedAt: new Date(),
  };
}

export function normalizeIndexSymbol(symbol: string): string {
  const m = symbol.match(/^(\d)\.(\d{6})$/);
  if (m) {
    const prefix = m[1] === '1' ? 'sh' : 'sz';
    return prefix + m[2];
  }
  return symbol.toLowerCase();
}

export async function getIndexDetail(symbol: string): Promise<ServiceResult<IndexDetailDto>> {
  const globalDef = GLOBAL_INDEX_DEFS.find(d => d.code === symbol.toUpperCase());
  if (globalDef) {
    return getGlobalIndexDetail(globalDef);
  }

  if (isCryptoSymbol(symbol)) {
    return getCryptoIndexDetail(symbol);
  }

  const normalized = normalizeIndexSymbol(symbol);
  const [quoteResult, klineResult] = await Promise.allSettled([
    getMarketQuotes(normalized),
    getMarketKline(normalized, { period: 'daily' }),
  ]);

  let code = normalized;
  let name = '';
  let price: number | null = null;
  let changeAmt: number | null = null;
  let changePct: number | null = null;
  let open: number | null = null;
  let high: number | null = null;
  let low: number | null = null;
  let prevClose: number | null = null;
  let volume: number | null = null;
  let amount: number | null = null;
  let market = '';

  if (quoteResult.status === 'fulfilled' && quoteResult.value.data?.length) {
    const q = quoteResult.value.data[0];
    code = q.code;
    name = q.name;
    price = q.price;
    changeAmt = q.change;
    changePct = q.changePercent;
    volume = q.volume;
    amount = q.amount;
    market = q.market;
  }

  if (klineResult.status === 'fulfilled' && klineResult.value.data?.length) {
    const data = klineResult.value.data;
    const latest = data[data.length - 1];
    open = latest.open;
    high = latest.high;
    low = latest.low;
    prevClose = data.length >= 2 ? data[data.length - 2].close : latest.close;
    // 报价行缺字段时用最近一根日 K 兜底（两者同口径：成交量手 / 成交额元）
    if (!volume) volume = latest.volume ?? volume;
    if (!amount) amount = latest.amount ?? amount;
  }

  const amplitude = high != null && low != null && prevClose != null && prevClose !== 0
    ? +(((high - low) / prevClose) * 100).toFixed(2)
    : null;

  const data: IndexDetailDto = {
    code,
    name,
    price,
    change_amt: changeAmt,
    change_pct: changePct,
    open,
    high,
    low,
    prev_close: prevClose,
    volume,
    amount,
    amplitude,
    market,
  };

  return {
    data,
    provider: quoteResult.status === 'fulfilled' ? quoteResult.value.provider : (klineResult.status === 'fulfilled' ? klineResult.value.provider : 'none'),
    fallback: quoteResult.status !== 'fulfilled' || klineResult.status !== 'fulfilled',
    cached: false,
    stale: false,
    updatedAt: new Date(),
  };
}

function parseSymbols(value: string | undefined): string[] {
  if (!value) {
    throw new AppError('INVALID_ARGUMENT', 'symbols query is required', 400, { symbols: value });
  }

  const symbols = value
    .split(',')
    .map((symbol) => symbol.trim())
    .filter(Boolean);

  if (symbols.length === 0) {
    throw new AppError('INVALID_ARGUMENT', 'symbols query must contain at least one symbol', 400, { symbols: value });
  }

  return symbols.map((symbol) => assertStockSymbol(symbol));
}

function assertStockSymbol(value: string | undefined): string {
  const symbol = assertCode(value, 'symbol');
  if (!/^(sh|sz)?\d{6}$/i.test(symbol)) {
    throw new AppError('INVALID_ARGUMENT', 'A-share symbol must look like sh600519, sz000001, or 600519', 400, {
      symbol: value,
    });
  }
  return symbol.toLowerCase();
}

function assertGlobalIndexSymbol(value: string | undefined): string {
  const symbol = assertCode(value, 'symbol');
  const lower = symbol.toLowerCase();
  if (!isGlobalIndexSymbol(lower)) {
    throw new AppError('INVALID_ARGUMENT', `Unsupported global index symbol: ${symbol}`, 400, { symbol });
  }
  return lower;
}

function parseGlobalKlineOptions(query: KlineQuery): KlineOptions {
  const period = query.period ?? 'daily';
  if (!['daily', 'weekly', 'monthly'].includes(period)) {
    throw new AppError('INVALID_ARGUMENT', 'period must be daily, weekly, or monthly', 400, { period });
  }
  return {
    period: period as 'daily' | 'weekly' | 'monthly',
    adjust: '' as const,
    startDate: query.startDate ? normalizeDate(query.startDate) : undefined,
    endDate: query.endDate ? normalizeDate(query.endDate) : undefined,
  };
}

function parseKlineOptions(query: KlineQuery): KlineOptions {
  const period = query.period ?? 'daily';
  const adjust = query.adjust ?? 'none';

  if (!['daily', 'weekly', 'monthly'].includes(period)) {
    throw new AppError('INVALID_ARGUMENT', 'period must be daily, weekly, or monthly', 400, { period });
  }

  if (!['none', 'qfq', 'hfq'].includes(adjust)) {
    throw new AppError('INVALID_ARGUMENT', 'adjust must be none, qfq, or hfq', 400, { adjust });
  }

  if (query.startDate && !isDateLike(query.startDate)) {
    throw new AppError('INVALID_ARGUMENT', 'startDate must be YYYY-MM-DD or YYYYMMDD', 400, {
      startDate: query.startDate,
    });
  }

  if (query.endDate && !isDateLike(query.endDate)) {
    throw new AppError('INVALID_ARGUMENT', 'endDate must be YYYY-MM-DD or YYYYMMDD', 400, {
      endDate: query.endDate,
    });
  }

  const normalizedAdjust: '' | 'qfq' | 'hfq' = adjust === 'none' ? '' : (adjust as 'qfq' | 'hfq');

  return {
    period: period as 'daily' | 'weekly' | 'monthly',
    adjust: normalizedAdjust,
    startDate: query.startDate ? normalizeDate(query.startDate) : undefined,
    endDate: query.endDate ? normalizeDate(query.endDate) : (query.startDate ? normalizeDate(new Date().toISOString().slice(0, 10)) : undefined),
  };
}

function isDateLike(value: string): boolean {
  return /^\d{4}-?\d{2}-?\d{2}$/.test(value);
}

function normalizeDate(value: string): string {
  return value.replaceAll('-', '');
}

export async function getMarketSectors(): Promise<ServiceResult<SectorListDto>> {
  const chain = new ProviderChain<MarketProvider>([eastMoneyMarketProvider], dataSourceScorer);
  const result = await cacheThrough('market:sectors', ttl.marketQuotes, () =>
    chain.run('market.sectors', (provider) => {
      if (!provider.sectors) {
        throw new AppError('PROVIDER_UNAVAILABLE', `${provider.name} does not implement sectors`, 501);
      }
      return provider.sectors();
    })
  );

  return toServiceResult(result);
}

/** 板块成分股回退（同花顺，按板块名）结果的缓存：现抓是 0.3–5s/次（20 行/页要翻好几页），15s 太贵。 */
const CONSTITUENTS_FALLBACK_TTL = 60_000;

/** 参数里带汉字就当成**板块名**（THS 降级的行业板块 `code` 是空串，调用方只能拿到名字）。 */
function looksLikeSectorName(value: string): boolean {
  return /[^\x00-\x7F]/.test(value);
}

/**
 * 板块成分股回退（同花顺 `q.10jqka.com.cn`，按**板块名**）。
 *
 * 为什么需要：`sectors/:code/constituents` 原本只有东财 push2 `clist/get` 一条路——
 * 它既会路径级限流（见 `.pi/plans/push2-resilience.md` §5），又在行业板块走 THS 降级时
 * **根本没有 code 可用**（那个数据源只给名字）。同花顺这条路只要名字，正好补上这个真空。
 */
export async function getSectorConstituentsFromAkshare(sectorName: string): Promise<ConstituentListDto> {
  const name = sectorName.trim();
  const raw = await runPython<Record<string, unknown>>('data_complete.py', {
    args: ['--source', 'akshare', '--type', 'sector_cons', '--name', name],
    timeoutMs: 60_000,
  });
  const body = (raw?.sector_cons ?? {}) as Record<string, unknown>;
  const rawItems = Array.isArray(body.items) ? (body.items as Record<string, unknown>[]) : [];
  const toNum = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

  const items: ConstituentDto[] = rawItems
    .map((item) => ({
      code: String(item.code ?? ''),
      name: String(item.name ?? ''),
      price: toNum(item.price),
      changePercent: toNum(item.change_pct),
      marketValue: toNum(item.market_value),
      pe: toNum(item.pe),
      turnoverRate: toNum(item.turnover_rate),
    }))
    .filter((item) => item.code && item.name);

  if (items.length === 0) {
    throw new AppError('PROVIDER_UNAVAILABLE', `同花顺板块「${name}」没有取到成分股`, 502, { name });
  }

  return {
    items,
    sectorCode: typeof body.code === 'string' ? body.code : '',
    sectorName: typeof body.name === 'string' && body.name ? body.name : name,
  };
}

/**
 * 板块成分股。`code` 可以是东财的 `BKxxxx`，也可以是**板块名**（带汉字则当名字处理）；
 * `sectorName` 用于「有 BK 代码但东财取不到时回退同花顺」。
 */
export async function getMarketSectorConstituents(
  code: string,
  sectorName?: string,
): Promise<ServiceResult<ConstituentListDto>> {
  const rawCode = (code ?? '').trim();
  const bkCode = /^BK\d+$/i.test(rawCode) ? assertCode(rawCode, 'code') : '';
  const name = (sectorName ?? '').trim() || (looksLikeSectorName(rawCode) ? rawCode : '');

  if (bkCode) {
    try {
      const chain = new ProviderChain<MarketProvider>([eastMoneyMarketProvider], dataSourceScorer);
      const result = await cacheThrough(`market:sector:${bkCode}:constituents`, ttl.marketQuotes, () =>
        chain.run('market.sectorConstituents', (provider) => {
          if (!provider.sectorConstituents) {
            throw new AppError('PROVIDER_UNAVAILABLE', `${provider.name} does not implement sector constituents`, 501);
          }
          return provider.sectorConstituents(bkCode);
        })
      );
      if (result.value.data.items.length > 0) {
        return toServiceResult(result);
      }
      logger.warn('EastMoney sector constituents came back empty, trying akshare fallback', { code: bkCode });
    } catch (err) {
      logger.error('EastMoney sector constituents failed, trying akshare fallback', {
        code: bkCode,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (!name) {
    throw new AppError(
      'PROVIDER_UNAVAILABLE',
      '板块成分股：东财不可用，且没有板块名可回退到同花顺（传 sector_name 或把板块名当 code 传）',
      503,
    );
  }

  const cacheKey = `market:sector:ths:${name}:constituents`;
  const cached = cache.get<ProviderChainResult<ConstituentListDto>>(cacheKey);
  if (cached) return toServiceResult(cached);

  const data = await getSectorConstituentsFromAkshare(name);
  const result: ProviderChainResult<ConstituentListDto> = {
    data,
    provider: 'akshare_ths',
    fallback: true,
    stale: false,
    providerErrors: bkCode ? [{ provider: 'eastmoney', message: `sector constituents unavailable for ${bkCode}` }] : [],
  };
  return toServiceResult(cache.set(cacheKey, result, CONSTITUENTS_FALLBACK_TTL));
}

export async function getMarketIndices(): Promise<ServiceResult<IndexListDto>> {
  const chain = new ProviderChain<MarketProvider>([stockSdkMarketProvider, eastMoneyMarketProvider], dataSourceScorer);
  const result = await cacheThrough('market:indices', ttl.marketQuotes, () =>
    chain.run('market.indices', (provider) => {
      if (!provider.indices) {
        throw new AppError('PROVIDER_UNAVAILABLE', `${provider.name} does not implement indices`, 501);
      }
      return provider.indices();
    }, {
      timeoutMs: 5000,
      // A provider can "succeed" while returning all-null prices (e.g. a symbol
      // mismatch between the client and the upstream feed). Treat that as a
      // failure so the chain falls through to the next provider instead of
      // silently serving nulls to the frontend / AI chat tools.
      validate: (data) => data.items.some((item) => item.price != null),
    })
  );

  return toServiceResult({
    ...result,
    value: { ...result.value, data: normalizeIndexCodes(result.value.data) },
  });
}

/**
 * Normalize index codes to the canonical prefixed form ("sh000001"). Providers
 * sometimes report numeric codes ("000001", e.g. the EastMoney fallback), which
 * would break consumers that pass the code on to the kline / index-detail
 * routes. Unknown items pass through unchanged.
 */
export function normalizeIndexCodes(data: IndexListDto): IndexListDto {
  return {
    items: data.items.map((item) => {
      const canonical = CN_INDEX_MAP.get(item.code) ?? A_SHARE_INDICES.find((idx) => idx.name === item.name);
      return canonical ? { ...item, code: canonical.symbol, market: canonical.market } : item;
    }),
  };
}

export async function getStockMoneyFlow(code: string, days?: number): Promise<ServiceResult<StockMoneyFlowDto>> {
  const stockSymbol = assertStockSymbol(code);
  const key = `market:money-flow:${stockSymbol}:${days ?? 1}`;
  const chain = new ProviderChain<MarketProvider>([eastMoneyMarketProvider], dataSourceScorer);
  const result = await cacheThrough(key, ttl.marketMoneyFlow, () =>
    chain.run('market.moneyFlow', (provider) => {
      if (!provider.moneyFlow) {
        throw new AppError('PROVIDER_UNAVAILABLE', `${provider.name} does not implement moneyFlow`, 501);
      }
      return provider.moneyFlow(stockSymbol, days);
    })
  );

  return toServiceResult(result);
}

export async function getMarketMoneyFlow(): Promise<ServiceResult<MarketMoneyFlowDto>> {
  const key = 'market:money-flow:market';

  const cached = cache.get<ProviderChainResult<MarketMoneyFlowDto>>(key);
  if (cached) return toServiceResult(cached);

  try {
    const chain = new ProviderChain<MarketProvider>([eastMoneyMarketProvider], dataSourceScorer);
    const result = await chain.run('market.marketMoneyFlow', (provider) => {
      if (!provider.marketMoneyFlow) {
        throw new AppError('PROVIDER_UNAVAILABLE', `${provider.name} does not implement marketMoneyFlow`, 501);
      }
      return provider.marketMoneyFlow();
    });
    if (result.data.date) {
      return toServiceResult(cache.set(key, result, ttl.marketMoneyFlow));
    }
    logger.warn('EastMoney market money flow returned empty date, trying akshare fallback', {
      provider: result.provider,
    });
  } catch (err) {
    logger.error('Market money flow providers failed, trying akshare fallback', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  try {
    const data = await getMarketMoneyFlowFromAkshare();
    const result: ProviderChainResult<MarketMoneyFlowDto> = {
      data,
      provider: 'akshare',
      fallback: true,
      stale: false,
      providerErrors: [],
    };
    return toServiceResult(cache.set(key, result, ttl.marketMoneyFlow));
  } catch (fallbackErr) {
    logger.error('Akshare market money flow fallback also failed', {
      error: fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
    });
    throw new AppError('PROVIDER_UNAVAILABLE', 'All providers failed for market money flow', 503);
  }
}

/** 涨跌家数回退结果的缓存时长：乐咕那份是慢变的快照，15s 会白打第三方。 */
const BREADTH_FALLBACK_TTL = 60_000;

function emptyBreadth(error: string): MarketBreadthDto {
  return {
    upCount: 0,
    downCount: 0,
    flatCount: 0,
    limitUp: null,
    limitDown: null,
    total: 0,
    scope: '沪深两市',
    date: '',
    data_status: 'unavailable',
    error,
  };
}

/**
 * 涨跌家数回退（乐咕乐股，经 Python akshare `stock_market_activity_legu`）。
 *
 * 为什么需要：`breadth` 原本只有东财 push2 `ulist.np/get` 一个源，而 push2 会**主机级限流**
 * （密集请求后整段拒绝，IPv4/IPv6 一起挂，2026-10-14 实测持续 >3 小时），期间只能报 unavailable。
 *
 * 口径差异：东财那份是「上证指数/深证成指成分家数相加」，这里是乐咕统计的全市场家数，
 * 两者会差几十只；涨跌停取它的「涨停/跌停」列（含 ST），与 push2ex 涨跌停池也不完全同口径。
 * 所以**不要**拿两边的数字逐位对比。
 */
export async function getMarketBreadthFromAkshare(): Promise<MarketBreadthDto> {
  const raw = await runPython<Record<string, unknown>>('data_complete.py', {
    args: ['--source', 'akshare', '--type', 'breadth'],
    timeoutMs: 30_000,
  });
  const body = (raw?.breadth ?? {}) as Record<string, unknown>;
  const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

  const upCount = num(body.up_count);
  const downCount = num(body.down_count);
  const flatCount = num(body.flat_count);
  const date = typeof body.date === 'string' ? body.date : '';
  if (upCount + downCount === 0 || !date) {
    return emptyBreadth(`乐咕涨跌家数异常（上涨 ${upCount} / 下跌 ${downCount}，日期「${date}」）`);
  }

  return {
    upCount,
    downCount,
    flatCount,
    limitUp: body.limit_up == null ? null : num(body.limit_up),
    limitDown: body.limit_down == null ? null : num(body.limit_down),
    total: num(body.total) || upCount + downCount + flatCount,
    scope: typeof body.scope === 'string' && body.scope ? body.scope : '沪深两市',
    date,
    data_status: 'available',
  };
}

export async function getMarketBreadth(): Promise<ServiceResult<MarketBreadthDto>> {
  const key = 'market:breadth';
  const cached = cache.get<ProviderChainResult<MarketBreadthDto>>(key);
  if (cached) return toServiceResult(cached);

  let eastmoneyIssue = '';
  try {
    const chain = new ProviderChain<MarketProvider>([eastMoneyMarketProvider], dataSourceScorer);
    const result = await chain.run('market.breadth', (provider) => {
      if (!provider.breadth) {
        throw new AppError('PROVIDER_UNAVAILABLE', `${provider.name} does not implement breadth`, 501);
      }
      return provider.breadth();
    });

    // 只有真的取到才缓存：`unavailable` 一旦进 15s 缓存，一次瞬时失败就会把「0 家上涨」钉住。
    // （负峰由 `eastmoneyRequest` 的端点级熔断负责，见 .pi/plans/push2-resilience.md）
    if (result.data.data_status === 'available') {
      return toServiceResult(cache.set(key, result, ttl.marketBreadth));
    }
    eastmoneyIssue = result.data.error ?? 'eastmoney 返回不可用';
  } catch (err) {
    eastmoneyIssue = err instanceof Error ? err.message : String(err);
  }
  logger.warn('EastMoney breadth unavailable, trying akshare fallback', { error: eastmoneyIssue });

  try {
    const data = await getMarketBreadthFromAkshare();
    const result: ProviderChainResult<MarketBreadthDto> = {
      data,
      provider: 'akshare_legu',
      fallback: true,
      stale: false,
      providerErrors: [{ provider: 'eastmoney', message: eastmoneyIssue }],
    };
    if (data.data_status === 'available') {
      return toServiceResult(cache.set(key, result, BREADTH_FALLBACK_TTL));
    }
    return toServiceResult({ value: result, cached: false, updatedAt: new Date() });
  } catch (fallbackErr) {
    const reason = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
    logger.error('Akshare breadth fallback also failed', { error: reason });
    // 与既有约定一致：全部失败仍然 200 + `data_status: unavailable`（不抛），
    // 否则消费方会把 0 当成真数据。
    const result: ProviderChainResult<MarketBreadthDto> = {
      data: emptyBreadth(`涨跌家数所有数据源均失败（eastmoney: ${eastmoneyIssue}；akshare: ${reason}）`),
      provider: 'akshare_legu',
      fallback: true,
      stale: false,
      providerErrors: [
        { provider: 'eastmoney', message: eastmoneyIssue },
        { provider: 'akshare_legu', message: reason },
      ],
    };
    return toServiceResult({ value: result, cached: false, updatedAt: new Date() });
  }
}

export async function getNorthFlow(): Promise<ServiceResult<NorthFlowDto>> {
  const key = 'market:north-flow';

  const cached = cache.get<ProviderChainResult<NorthFlowDto>>(key);
  if (cached) return toServiceResult(cached);

  try {
    const chain = new ProviderChain<MarketProvider>([eastMoneyMarketProvider], dataSourceScorer);
    const result = await chain.run('market.northFlow', (provider) => {
      if (!provider.northFlow) {
        throw new AppError('PROVIDER_UNAVAILABLE', `${provider.name} does not implement northFlow`, 501);
      }
      return provider.northFlow();
    });
    return toServiceResult(cache.set(key, result, ttl.marketNorthFlow));
  } catch (err) {
    logger.error('NorthFlow datacenter source failed, trying akshare fallback', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  try {
    const data = await getNorthFlowFromAkshare();
    const result: ProviderChainResult<NorthFlowDto> = {
      data,
      provider: 'akshare',
      fallback: true,
      stale: false,
      providerErrors: [],
    };
    return toServiceResult(cache.set(key, result, ttl.marketNorthFlow));
  } catch (fallbackErr) {
    logger.error('Akshare north flow fallback also failed', {
      error: fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
    });
    throw new AppError('PROVIDER_UNAVAILABLE', 'All providers failed for north flow', 503);
  }
}

/**
 * 腾讯（5 个，带成交量/成交额）+ 东财（11 个）合并：同一个 code 腾讯优先，东财只补腾讯未收录的。
 * 输出顺序跟 `GLOBAL_INDEX_DEFS` 一致，避免前端两栏分类跟着数据源顺序变。
 */
export function mergeGlobalIndexItems(...sources: GlobalIndexDto[][]): GlobalIndexDto[] {
  const byCode = new Map<string, GlobalIndexDto>();
  for (const items of sources) {
    for (const item of items) if (!byCode.has(item.code)) byCode.set(item.code, item);
  }
  return GLOBAL_INDEX_DEFS.flatMap((def) => {
    const hit = byCode.get(def.code);
    return hit ? [hit] : [];
  });
}

export async function getGlobalIndices(): Promise<ServiceResult<GlobalIndexListDto>> {
  // 两家**并行**再合并，不走 ProviderChain：链只会返回第一个「非空」的结果，而腾讯永远非空
  // （只有 5 个），日经/韩国/英德法/印度就永远轮不到东财。Yahoo 已从这条腿拿掉：
  // 本机直连与代理都超时，留着只会让每次缺数时白等 3.5s（见 AGENTS「海外行情」）。
  const result = await cacheThrough('market:global-indices', ttl.marketGlobalIndices, async () => {
    const providers = [tencentMarketProvider, eastMoneyMarketProvider];
    const settled = await Promise.allSettled(
      providers.map((provider) => provider.globalIndices?.() ?? Promise.reject(new Error(`${provider.name} 不支持 globalIndices`)))
    );

    const providerErrors: ProviderErrorSummary[] = [];
    const sources: GlobalIndexDto[][] = [];
    settled.forEach((r, i) => {
      if (r.status === 'fulfilled') sources.push(r.value.items ?? []);
      else providerErrors.push({ provider: providers[i].name, message: r.reason instanceof Error ? r.reason.message : String(r.reason) });
    });

    const items = mergeGlobalIndexItems(...sources);
    if (items.length === 0) {
      throw new AppError('PROVIDER_UNAVAILABLE', 'All providers failed for global indices', 503, { providerErrors });
    }

    return {
      data: { items },
      provider: providers.map((p) => p.name).join('+'),
      fallback: sources.length < providers.length,
      stale: false,
      providerErrors,
    } satisfies ProviderChainResult<GlobalIndexListDto>;
  });

  return toServiceResult(result);
}

export async function getCryptoQuotes(): Promise<ServiceResult<GlobalIndexListDto>> {
  const key = 'market:crypto-quotes';
  const cached = cache.get<ProviderChainResult<GlobalIndexListDto>>(key);
  if (cached) return toServiceResult(cached);

  try {
    const data = await fetchBinanceCryptoQuotes();
    const result: ProviderChainResult<GlobalIndexListDto> = {
      data,
      provider: 'binance',
      fallback: false,
      stale: false,
      providerErrors: [],
    };
    return toServiceResult(cache.set(key, result, ttl.marketGlobalIndices));
  } catch (err) {
    logger.error('Crypto quotes fetch failed', {
      provider: 'binance',
      error: err instanceof Error ? err.message : String(err),
    });
    throw new AppError('PROVIDER_UNAVAILABLE', 'Failed to fetch crypto quotes', 503);
  }
}

export async function getCryptoIndexDetail(symbol: string): Promise<ServiceResult<IndexDetailDto>> {
  const cryptoDef = findCryptoDef(symbol);
  if (!cryptoDef) {
    throw new AppError('INVALID_ARGUMENT', `Unsupported crypto symbol: ${symbol}`, 400, { symbol });
  }

  const [quoteResult, klineResult] = await Promise.allSettled([
    fetchBinanceCryptoQuotes(),
    getMarketKline(cryptoDef.code, { period: 'daily' }),
  ]);

  let code = cryptoDef.code;
  let name = cryptoDef.name;
  let price: number | null = null;
  let changeAmt: number | null = null;
  let changePct: number | null = null;
  let open: number | null = null;
  let high: number | null = null;
  let low: number | null = null;
  let prevClose: number | null = null;
  let volume: number | null = null;
  let amount: number | null = null;
  let market = '加密货币';

  if (quoteResult.status === 'fulfilled') {
    const q = quoteResult.value.items.find((i: GlobalIndexDto) => i.code === cryptoDef.code);
    if (q) {
      price = q.price;
      changeAmt = q.changeAmount;
      changePct = q.changePercent;
      open = q.open;
      high = q.high;
      low = q.low;
      prevClose = q.prevClose;
      volume = q.volume ?? null;
      amount = q.amount ?? null;
    }
  }

  if (klineResult.status === 'fulfilled' && klineResult.value.data?.length) {
    const data = klineResult.value.data;
    const latest = data[data.length - 1];
    if (open == null) open = latest.open;
    if (high == null) high = latest.high;
    if (low == null) low = latest.low;
    prevClose = data.length >= 2 ? data[data.length - 2].close : (prevClose ?? latest.close);
    // Binance K 线的 volume 也是 base asset（与 ticker.volume 同口径），可兜底
    if (volume == null) volume = latest.volume ?? null;
  }

  const amplitude = high != null && low != null && prevClose != null && prevClose !== 0
    ? +(((high - low) / prevClose) * 100).toFixed(2)
    : null;

  const data: IndexDetailDto = {
    code,
    name,
    price,
    change_amt: changeAmt,
    change_pct: changePct,
    open,
    high,
    low,
    prev_close: prevClose,
    volume,
    amount,
    amplitude,
    market,
  };

  return {
    data,
    provider: 'binance',
    fallback: quoteResult.status !== 'fulfilled' || klineResult.status !== 'fulfilled',
    cached: false,
    stale: false,
    updatedAt: new Date(),
  };
}

export async function fetchGoldRealtime(): Promise<Record<string, any>> {
  const cached = cache.get<Record<string, any>>('gold:realtime');
  if (cached) return cached.value;

  try {
    const url = new URL('https://api.jijinhao.com/quoteCenter/realTime.htm');
    url.searchParams.set('codes', 'JO_71,JO_92233,JO_92232');
    url.searchParams.set('_', String(Date.now()));

    const text = await fetchUrl(url.toString(), {
      timeoutMs: 10000,
      proxy: 'never',
      headers: { 'referer': 'https://quote.cngold.org/gjs/gjhj.html' },
    });

    const json = JSON.parse(text.replace('var quote_json = ', ''));

    const codeMap: Record<string, string> = {
      'JO_71': '黄金T+D',
      'JO_92233': '国际黄金',
      'JO_92232': '国际白银',
    };

    const codes = ['JO_71', 'JO_92233', 'JO_92232'];
    const result: any[] = [];

    for (const code of codes) {
      const d = json[code];
      if (!d) continue;
      const to2 = (v: any) => Math.round((v || 0) * 100) / 100;
      result.push({
        name: d.showName || codeMap[code] || code,
        price: to2(d.q63),
        change: to2(d.q70),
        change_pct: to2(d.q80),
        open: to2(d.q1),
        high: to2(d.q3),
        low: to2(d.q4),
        prev_close: to2(d.q2),
        update_time: d.time ? new Date(d.time).toISOString() : '',
        unit: d.unit || '',
      });
    }

    const data = {
      success: true,
      data: result,
      update_time: new Date().toISOString(),
    };
    cache.set('gold:realtime', data, ttl.goldRealtime);
    return data;
  } catch (error) {
    return {
      success: false,
      data: [],
      update_time: new Date().toISOString(),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** 1 金衡盎司 = 31.1034768 克 */
const TROY_OUNCE_GRAMS = 31.1034768;

/**
 * 现货黄金是美元/盎司，折算成元/克要一个 USD/CNY 汇率。
 * 新浪 `fx_susdcny` 是当前唯一不用 key 的现成源（东财 push2 的外汇 secid 已取不到数）。
 * 拿不到就返回 null —— 图表少一条折算线，不影响其它三条。
 */
async function fetchUsdCnyRate(): Promise<number | null> {
  const key = 'gold:usdcny';
  const cached = cache.get<number>(key);
  if (cached) return cached.value;

  try {
    const text = await fetchUrl('https://hq.sinajs.cn/list=fx_susdcny', {
      timeoutMs: 5000,
      proxy: 'never',
      encoding: 'gbk',
      headers: { Referer: 'https://finance.sina.com.cn' },
    });
    // 字段：0 时间、1 昨收、5 今开、6 最高、7 最低、8 最新价
    const rate = parseFloat((String(text).match(/"([^"]*)"/)?.[1] ?? '').split(',')[8]);
    if (!(rate > 1 && rate < 20)) throw new Error(`unexpected USD/CNY from sina: ${rate}`);
    return cache.set(key, rate, ttl.goldHistory).value;
  } catch (error) {
    logger.warn('USD/CNY rate unavailable, spot gold will not be converted', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export async function getGoldHistory(days: number = 10): Promise<Record<string, any>> {
  const cacheKey = `gold:history:${days}`;
  const cached = cache.get<Record<string, any>>(cacheKey);
  if (cached) return cached.value;

  try {
    const fetchMetalHistory = async (code: string, needField = '128,129,70') => {
      const url = new URL('https://api.jijinhao.com/quoteCenter/history.htm');
      url.searchParams.set('code', code);
      url.searchParams.set('style', '3');
      url.searchParams.set('pageSize', String(days));
      url.searchParams.set('needField', needField);
      url.searchParams.set('currentPage', '1');
      url.searchParams.set('_', String(Date.now()));

      const text = await fetchUrl(url.toString(), {
        timeoutMs: 10000,
        proxy: 'never',
        headers: { 'referer': 'https://quote.cngold.org/gjs/swhj_zghj.html' },
      });

      return JSON.parse(text.replace('var quote_json = ', ''));
    };

    const [data1, data2, data3, data4, usdCny] = await Promise.all([
      fetchMetalHistory('JO_52683'),
      fetchMetalHistory('JO_42660'),
      fetchMetalHistory('JO_71'),
      // 现货黄金（伦敦金）是美元/盎司；卡片照旧按美元展示，只有图表折算成元/克。
      // 它只是多出来的对比线 —— 挂了不能连累上面三条国内金价。
      fetchMetalHistory('JO_92233').catch(() => null),
      fetchUsdCnyRate(),
    ]);

    // 三个报价的日历不一致（Au9999 只在交易日有 bar、品牌价周末也更新），按数组下标配对会错位，只能按日期合并。
    // `time` 是**北京零点**的时间戳（UTC 前一天 16:00），直接 toISOString 会整体退一天。
    const rows = new Map<string, Record<string, any>>();
    const merge = (parsed: any, priceKey: string, changeKey: string) => {
      for (const item of parsed?.data || []) {
        const t = item.time || 0;
        const date = t ? new Date(t + 8 * 3600 * 1000).toISOString().slice(0, 10) : '';
        if (!date) continue;
        const row = rows.get(date) ?? { date };
        row[priceKey] = item.q1 ?? 'N/A';
        row[changeKey] = String(item.q70 ?? 'N/A');
        rows.set(date, row);
      }
    };
    merge(data1, 'china_gold_price', 'china_gold_change');
    merge(data2, 'zhoudafu_price', 'zhoudafu_change');
    merge(data3, 'au9999_price', 'au9999_change');
    merge(data4, 'spot_gold_price', 'spot_gold_change');

    // 美元/盎司 → 元/克（三个国内序列都是元/克，折算后才能同轴比较）。汇率取不到就不出折列。
    if (usdCny) {
      for (const row of rows.values()) {
        const usd = parseFloat(row.spot_gold_price);
        if (Number.isFinite(usd) && usd > 0) {
          row.spot_gold_cny_price = +(usd * usdCny / TROY_OUNCE_GRAMS).toFixed(2);
        }
      }
    }

    const result = [...rows.values()].sort((a, b) => String(a.date).localeCompare(String(b.date)));

    const data = {
      success: true,
      data: result,
      usd_cny: usdCny,
      update_time: new Date().toISOString(),
    };
    cache.set(cacheKey, data, ttl.goldHistory);
    return data;
  } catch (error) {
    return {
      success: false,
      data: [],
      update_time: new Date().toISOString(),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function getSilverHistory(days: number = 10): Promise<Record<string, any>> {
  const cacheKey = `silver:history:${days}`;
  const cached = cache.get<Record<string, any>>(cacheKey);
  if (cached) return cached.value;

  try {
    const url = new URL('https://api.jijinhao.com/quoteCenter/history.htm');
    url.searchParams.set('code', 'JO_92232');
    url.searchParams.set('style', '3');
    url.searchParams.set('pageSize', String(days));
    url.searchParams.set('needField', '70');
    url.searchParams.set('currentPage', '1');
    url.searchParams.set('_', String(Date.now()));

    const text = await fetchUrl(url.toString(), {
      timeoutMs: 10000,
      proxy: 'never',
      headers: { 'referer': 'https://quote.cngold.org/gjs/swhj_zghj.html' },
    });

    const parsed = JSON.parse(text.replace('var quote_json = ', ''));
    const raw = parsed?.data || [];
    const unit = parsed?.unit || '美元/盎司';

    const result = raw.map((item: any) => {
      const t = item.time || 0;
      const date = t ? new Date(t).toISOString().slice(0, 10) : '';
      return {
        date,
        price: item.q1 ?? 'N/A',
        change: String(item.q70 ?? 'N/A'),
        high: item.q3 ?? 'N/A',
        low: item.q4 ?? 'N/A',
        volume: item.q60 ?? 0,
        unit,
      };
    });

    const data = {
      success: true,
      data: result,
      update_time: new Date().toISOString(),
    };
    cache.set(cacheKey, data, ttl.goldHistory);
    return data;
  } catch (error) {
    return {
      success: false,
      data: [],
      update_time: new Date().toISOString(),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface SectorSpotItem {
  name: string;
  code: string;
  change_pct: string;
  main_inflow: string;
  raw_change: number | null;
  raw_main_inflow: number | null;
}

/**
 * `/api/market/sectors` 的条数上限（route 与 service 共用，避免两处漂移）。
 *
 * 注意这不是真实天花板：东财 `clist/get` 单页硬上限 **100**（`pz` 传 200/500 也只回 100，要 `pn` 翻页），
 * 而同花顺回退只有 90 个行业板块 —— 调大 `limit` 拿不到更多，见 `docs/market-sector-rank.md` §七.1。
 */
export const MARKET_SECTOR_MAX_LIMIT = 120;

export async function getMarketSectorsFromAkshare(limit = 90): Promise<{
  items: SectorSpotItem[];
  source: string;
  data_date?: string;
  error?: string;
}> {
  const clampedLimit = Math.min(Math.max(limit, 1), MARKET_SECTOR_MAX_LIMIT);

  // Primary: EastMoney via provider
  try {
    const result = await getMarketSectors();
    const items = result.data.items ?? [];
    if (items.length > 0) {
      const dates = items.map(s => s.date).filter((d): d is string => !!d);
      const dataDate = dates.length ? dates.sort().slice(-1)[0] : '';
      return {
        source: result.provider,
        data_date: dataDate,
        items: items.slice(0, clampedLimit).map(s => ({
          name: s.name,
          code: s.code,
          change_pct: s.changePercent != null ? `${s.changePercent >= 0 ? '+' : ''}${s.changePercent.toFixed(2)}%` : '',
          main_inflow: s.mainNetInflow != null ? `${s.mainNetInflow >= 0 ? '+' : ''}${(s.mainNetInflow / 1e8).toFixed(2)}亿` : '',
          raw_change: s.changePercent,
          raw_main_inflow: s.mainNetInflow,
        })),
      };
    }
  } catch (err) {
    logger.error('EastMoney sectors failed, trying akshare fallback', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // Fallback: Python akshare (THS source)
  try {
    const spotResult = await runPython<Record<string, unknown>>('data_complete.py', {
      args: ['--source', 'akshare', '--type', 'sector_spot'],
      timeoutMs: 60_000,
    });
    const rawSpot = spotResult?.sector_spot;
    const spotItems = Array.isArray(rawSpot) ? rawSpot : (rawSpot as { items?: SectorSpotItem[] } | undefined)?.items ?? [];
    const spotDate = Array.isArray(rawSpot) ? '' : (rawSpot as { date?: string } | undefined)?.date ?? '';
    if (spotItems.length > 0) {
      return {
        source: 'akshare_ths',
        data_date: spotDate,
        items: spotItems.slice(0, clampedLimit),
      };
    }
  } catch (err) {
    logger.error('Akshare sectors fallback also failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  return {
    source: 'failed',
    items: [],
    data_date: '',
    error: '所有板块数据源均不可用',
  };
}

export interface ConceptSpotItem {
  name: string;
  code: string;
  change_pct: string;
  raw_change: number | null;
  main_inflow: string;
  raw_main_inflow: number | null;
  index_value: number | null;
  company_count: number | null;
  leader: string;
  leader_change_pct: number | null;
  /** 同花顺概念简介里的「驱动事件」，未收录时为空串。 */
  event: string;
  /** 数据源标注的事件日期；可能早于当日，不可当作行情日期。 */
  event_date: string;
}

/**
 * 概念板块行情（同花顺概念资金流，经 Python `data_complete.py --type concept_spot`）。
 *
 * 为什么不走 ProviderChain / EastMoney：板块接口在 push2 `.../qt/clist/get`，
 * 该路径被反爬/限流切断（2026-10-14 实测 `m:90+t:3` 1/5、`m:90+t:2` 0/5 成功），
 * 行业板块也已在用 akshare 降级，概念板块因此以同花顺为唯一数据源（见 AGENTS.md「已知问题」）。
 *
 * 这条路是**现抓**（每次 1 次 Python spawn + 同花顺多页请求，约 2s），而上游会瞬时限流/降级
 * （页面只给表格不给分页控件、甚至整页无表格）。所以这里兜两层：
 *  - `CONCEPT_FRESH_MS` 内直接复用上一次好结果（挡住连着调）；
 *  - 抓失败时，若手上还有 `CONCEPT_STALE_MS` 内的好结果，就返回它并标 `stale`，
 *    而不是给用户一个空卡片。
 */
const CONCEPT_FRESH_MS = 25_000;
const CONCEPT_STALE_MS = 10 * 60_000;

let conceptSpotLastGood: { items: ConceptSpotItem[]; source: string; data_date: string; at: number } | null = null;

/** 测试用：清掉概念板块的最近一次好结果。 */
export function resetConceptSpotCache(): void {
  conceptSpotLastGood = null;
}

export async function getMarketConceptSectorsFromAkshare(limit = 20): Promise<{
  items: ConceptSpotItem[];
  source: string;
  data_date?: string;
  error?: string;
  /** true = 本次抓取失败，返回的是 `CONCEPT_STALE_MS` 内的上一份好结果。 */
  stale?: boolean;
  /** 仅 `stale=true` 时有值：为什么降级用了旧快照。 */
  stale_reason?: string;
}> {
  const clampedLimit = Math.min(Math.max(limit, 1), 60);

  const lastGood = conceptSpotLastGood;
  const lastGoodAge = lastGood ? Date.now() - lastGood.at : Infinity;
  if (lastGood && lastGoodAge < CONCEPT_FRESH_MS) {
    return { source: lastGood.source, data_date: lastGood.data_date, items: lastGood.items.slice(0, clampedLimit) };
  }

  let failureReason = '';
  try {
    const spotResult = await runPython<Record<string, unknown>>('data_complete.py', {
      args: ['--source', 'akshare', '--type', 'concept_spot'],
      timeoutMs: 60_000,
    });
    const rawSpot = spotResult?.concept_spot;
    const spotItems = Array.isArray(rawSpot)
      ? rawSpot
      : ((rawSpot as { items?: ConceptSpotItem[] } | undefined)?.items ?? []);
    const spotDate = Array.isArray(rawSpot) ? '' : ((rawSpot as { date?: string } | undefined)?.date ?? '');
    if (spotItems.length > 0) {
      conceptSpotLastGood = { items: spotItems, source: 'akshare_ths', data_date: spotDate, at: Date.now() };
      return {
        source: 'akshare_ths',
        data_date: spotDate,
        items: spotItems.slice(0, clampedLimit),
      };
    }
    failureReason = 'empty result';
  } catch (err) {
    failureReason = err instanceof Error ? err.message : String(err);
    logger.error('Akshare concept sectors failed', {
      error: failureReason,
    });
  }

  // 抓取失败／空结果：手上还有 10 分钟内的好结果就降级用它（标 stale），不返回空卡片。
  if (lastGood && lastGoodAge < CONCEPT_STALE_MS) {
    logger.warn('Concept sectors serving stale snapshot', { ageMs: lastGoodAge, reason: failureReason });
    return {
      source: lastGood.source,
      data_date: lastGood.data_date,
      items: lastGood.items.slice(0, clampedLimit),
      stale: true,
      stale_reason: `概念板块本次抓取失败（${failureReason}），返回 ${Math.round(lastGoodAge / 1000)}s 前的快照`,
    };
  }

  return {
    source: 'failed',
    items: [],
    data_date: '',
    error: '概念板块数据源不可用',
  };
}

export async function getMarketIndicesFromAkshare(): Promise<any[]> {
  try {
    const result = await getMarketIndices();
    const items = result.data.items ?? [];
    return items.map(idx => ({
      code: idx.code,
      name: idx.name,
      price: idx.price ?? 0,
      change_pct: idx.changePercent ?? 0,
      change_amount: idx.changeAmount ?? 0,
      market: idx.market,
    }));
  } catch {
    return [];
  }
}

export async function fetchIndicesFromSina(): Promise<IndexListDto> {
  const SINA_URL = 'http://hq.sinajs.cn/list=sh000001,sz399001,sz399006,sh000300,sh000688';
  const INDEX_MAP: Record<string, { name: string; market: string }> = {
    sh000001: { name: '上证指数', market: '上海' },
    sz399001: { name: '深证成指', market: '深圳' },
    sz399006: { name: '创业板指', market: '深圳' },
    sh000300: { name: '沪深300', market: '上海' },
    sh000688: { name: '科创50', market: '上海' },
  };

  try {
    const text = await fetchUrl(SINA_URL, {
      timeoutMs: 10000,
      proxy: 'never',
      encoding: 'gbk',
      headers: { Referer: 'https://finance.sina.com.cn' },
    });

    const items: IndexDto[] = [];

    for (const key of Object.keys(INDEX_MAP)) {
      const re = new RegExp(`var hq_str_${key}="([^"]*)"`);
      const match = text.match(re);
      if (!match) continue;

      const parts = match[1].split(',');
      const idxInfo = INDEX_MAP[key];
      const currentStr = parts[3];
      const prevCloseStr = parts[2];
      const volumeStr = parts[8];
      const amountStr = parts[9];

      const price = parseFloat(currentStr);
      const prevClose = parseFloat(prevCloseStr);
      const change = price - prevClose;
      const changePercent = prevClose !== 0 ? (change / prevClose) * 100 : 0;

      items.push({
        code: key,
        name: idxInfo.name,
        price: isNaN(price) ? null : price,
        changePercent: isNaN(changePercent) ? null : changePercent,
        changeAmount: isNaN(change) ? null : change,
        market: idxInfo.market,
      });
    }

    return { items };
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    logger.error('fetchIndicesFromSina failed', { error: errMsg });
    return {
      items: Object.entries(INDEX_MAP).map(([code, info]) => ({
        code,
        name: info.name,
        price: null,
        changePercent: null,
        changeAmount: null,
        market: info.market,
      })),
    };
  }
}

export async function getAVolume7Days(): Promise<{
  success: boolean;
  data: Array<{ date: string; total: string; shanghai: string; shenzhen: string; beijing: string }>;
  update_time: string;
}> {
  const updateTime = new Date().toISOString();
  try {
    const now = new Date();
    const endDate = now.toISOString().slice(0, 10).replace(/-/g, '');
    const startDate = new Date(now.getTime() - 14 * 86400000).toISOString().slice(0, 10).replace(/-/g, '');

    const [shResult, szResult] = await Promise.allSettled([
      getMarketKline('sh000001', { period: 'daily', startDate, endDate }),
      getMarketKline('sz399001', { period: 'daily', startDate, endDate }),
    ]);

    if (shResult.status === 'rejected') {
      logger.error('a-volume-7days kline failed', { symbol: 'sh000001', error: describeError(shResult.reason) });
    }
    if (szResult.status === 'rejected') {
      logger.error('a-volume-7days kline failed', { symbol: 'sz399001', error: describeError(szResult.reason) });
    }

    const shData = shResult.status === 'fulfilled' ? (shResult.value.data ?? []) : [];
    const szData = szResult.status === 'fulfilled' ? (szResult.value.data ?? []) : [];

    const shLast7 = shData.slice(-7);
    const szLast7 = szData.slice(-7);

    const volumeMap = new Map<string, { date: string; shanghai: number; shenzhen: number }>();

    for (const item of shLast7) {
      if (item.date && item.amount != null) {
        volumeMap.set(item.date, { date: item.date, shanghai: item.amount, shenzhen: 0 });
      }
    }

    for (const item of szLast7) {
      const d = item.date;
      if (!d) continue;
      const entry = volumeMap.get(d);
      if (entry) {
        entry.shenzhen = item.amount ?? 0;
      } else if (item.amount != null) {
        volumeMap.set(d, { date: d, shanghai: 0, shenzhen: item.amount });
      }
    }

    const result = Array.from(volumeMap.values())
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(-7)
      .map((item) => {
        const total = item.shanghai + item.shenzhen;
        return {
          date: item.date,
          total: `${(total / 1e8).toFixed(2)}亿`,
          shanghai: `${(item.shanghai / 1e8).toFixed(2)}亿`,
          shenzhen: `${(item.shenzhen / 1e8).toFixed(2)}亿`,
          beijing: '0亿',
        };
      });

    if (result.length === 0) {
      // K 线源可能返回了数据但缺 amount（如新浪源），此时聚合结果为空，不能谎报 success。
      logger.error('a-volume-7days empty result', {
        shRows: shData.length,
        szRows: szData.length,
        shAmounts: shData.filter((x) => x.amount != null).length,
        szAmounts: szData.filter((x) => x.amount != null).length,
      });
      return { success: false, data: [], update_time: updateTime };
    }

    return { success: true, data: result, update_time: updateTime };
  } catch (error) {
    logger.error('a-volume-7days failed', { error: describeError(error) });
    return { success: false, data: [], update_time: updateTime };
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `global`/空 → `全球`；`港股` 原样透传（恒生系归前端「A股/港股」栏）。 */
function normalizeGlobalMarket(market: string | null | undefined): string {
  if (!market || market === 'global') return '全球';
  return market;
}

const A_SHARE_INDICES: Array<{ symbol: string; name: string; market: string }> = [
  { symbol: 'sh000001', name: '上证指数', market: 'A股' },
  { symbol: 'sz399001', name: '深证成指', market: 'A股' },
  { symbol: 'sz399006', name: '创业板指', market: 'A股' },
  { symbol: 'sh000300', name: '沪深300', market: 'A股' },
  { symbol: 'sh000688', name: '科创50', market: 'A股' },
];
const CN_INDEX_MAP = new Map(
  A_SHARE_INDICES.map((x) => [x.symbol.replace(/^(sh|sz|bj)/i, ''), x])
);

export async function getCombinedIndices(): Promise<Record<string, unknown>> {
  const updateTime = new Date().toISOString();
  const symbols = A_SHARE_INDICES.map((x) => x.symbol).join(',');

  const [cnResult, globalResult] = await Promise.allSettled([
    getMarketQuotes(symbols),
    getGlobalIndices(),
  ]);

  const indices: any[] = [];
  const returnedNumericCodes = new Set<string>();

  if (cnResult.status === 'fulfilled') {
    const quotes = cnResult.value.data ?? [];
    for (const q of quotes) {
      returnedNumericCodes.add(q.code);
      const knownIdx = CN_INDEX_MAP.get(q.code);
      indices.push({
        code: knownIdx?.symbol ?? q.symbol,
        name: q.name,
        price: q.price ?? null,
        change_pct: q.changePercent ?? null,
        change_amount: q.change ?? null,
        market: knownIdx?.market ?? 'A股',
        date: q.date ?? '',
      });
    }
  }

  for (const [numericCode, idx] of CN_INDEX_MAP) {
    if (!returnedNumericCodes.has(numericCode)) {
      indices.push({
        code: idx.symbol,
        name: idx.name,
        price: null,
        change_pct: null,
        change_amount: null,
        market: idx.market,
        date: '',
      });
    }
  }

  if (globalResult.status === 'fulfilled') {
    const globalItems = (globalResult.value.data.items ?? []).map((item) => ({
      code: item.code,
      name: item.name,
      price: item.price ?? null,
      change_pct: item.changePercent ?? null,
      change_amount: item.changeAmount ?? null,
      // 恒生系带 '港股'（前端「中国市场 A股/港股」栏），其余归一为 '全球'。
      market: normalizeGlobalMarket(item.market),
      date: item.date ?? '',
    }));
    indices.push(...globalItems);
  } else {
    // 以前这里静默丢弃：全球指数整天拿不到，日志里却一条都没有，无法排查。
    logger.warn('combined indices: global branch failed', {
      error: globalResult.reason instanceof Error ? globalResult.reason.message : String(globalResult.reason),
      providerErrors: (globalResult.reason as { details?: { providerErrors?: unknown } })?.details?.providerErrors,
    });
  }

  return {
    success: true,
    data: indices,
    update_time: updateTime,
  };
}

export async function getMarketOverview(): Promise<Record<string, unknown>> {
  const updateTime = new Date().toISOString();

  const symbols = A_SHARE_INDICES.map((x) => x.symbol).join(',');

  const [cnResult, globalResult, goldResult, volResult] = await Promise.allSettled([
    getMarketQuotes(symbols),
    getGlobalIndices(),
    fetchGoldRealtime(),
    getAVolume7Days(),
  ]);

  const indices: any[] = [];
  const returnedNumericCodes = new Set<string>();

  if (cnResult.status === 'fulfilled') {
    const quotes = cnResult.value.data ?? [];
    for (const q of quotes) {
      returnedNumericCodes.add(q.code);
      const knownIdx = CN_INDEX_MAP.get(q.code);
      indices.push({
        code: knownIdx?.symbol ?? q.symbol,
        name: q.name,
        price: q.price ?? null,
        change_pct: q.changePercent ?? null,
        change_amount: q.change ?? null,
        market: knownIdx?.market ?? 'A股',
      });
    }
  }

  for (const [numericCode, idx] of CN_INDEX_MAP) {
    if (!returnedNumericCodes.has(numericCode)) {
      indices.push({
        code: idx.symbol,
        name: idx.name,
        price: null,
        change_pct: null,
        change_amount: null,
        market: idx.market,
      });
    }
  }

  if (globalResult.status === 'fulfilled') {
    const globalItems = (globalResult.value.data.items ?? []).map((item) => ({
      code: item.code,
      name: item.name,
      price: item.price ?? null,
      change_pct: item.changePercent ?? null,
      change_amount: item.changeAmount ?? null,
      market: normalizeGlobalMarket(item.market),
    }));
    indices.push(...globalItems);
  }

  const goldRealtime = goldResult.status === 'fulfilled'
    ? goldResult.value
    : { success: false, data: [], update_time: updateTime };

  const aVolume7days = volResult.status === 'fulfilled'
    ? volResult.value
    : { success: false, data: [], update_time: updateTime };

  return {
    success: true,
    market_index: { success: true, data: indices },
    gold_realtime: goldRealtime,
    a_volume_7days: aVolume7days,
    update_time: updateTime,
  };
}

function toServiceResult<T>(lookup: {
  value: ProviderChainResult<T>;
  cached: boolean;
  updatedAt: Date;
}): ServiceResult<T> {
  return {
    data: lookup.value.data,
    provider: lookup.value.provider,
    fallback: lookup.value.fallback,
    cached: lookup.cached,
    stale: lookup.value.stale,
    updatedAt: lookup.updatedAt,
  };
}

function toNullableNumber(value: unknown): number | null {
  if (value == null || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}
