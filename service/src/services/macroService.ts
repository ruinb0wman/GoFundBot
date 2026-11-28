import { cache, ttl } from '../core/cache.js';
import { logger } from '../core/logger.js';
import { runPython } from './pythonRunner.js';
import type { ServiceResult } from '../types/common.js';
import type { MacroIndicatorsDto, MacroPoint } from '../types/macro.js';

/**
 * 宏观月度指标（PPI / M1 / M2 同比）。唯一源是 akshare（国家统计局/东财），
 * 所以**没有第二个源可交叉校验**，口径也没得选：全是同比（不是环比），M1 是新口径。
 *
 * - 月度数据：python 侧 `file_cache` 24h，service 再挡 6h 纯粹为了少 spawn 进程。
 * - 任何失败都 `200 + unavailable` 且**不进缓存**（同 `getMarketBreadth`：
 *   一次瞬时失败不该把「没有宏观数据」钉住 6 小时）。
 */

const SOURCE = 'akshare' as const;
const DEFINITION = '同比（%）· 月度 · M1 为新口径（含个人活期存款）';
const CACHE_KEY = 'market:macro';

const num = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

function toPoints(value: unknown): MacroPoint[] {
  if (!Array.isArray(value)) return [];
  const points: MacroPoint[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const { month, value: raw } = item as { month?: unknown; value?: unknown };
    const point = num(raw);
    if (typeof month !== 'string' || point == null) continue;
    points.push({ month, value: point });
  }
  return points;
}

function unavailable(error: string): ServiceResult<MacroIndicatorsDto> {
  return {
    data: {
      data_status: 'unavailable',
      as_of: '',
      ppi_as_of: '',
      ppi_yoy: null,
      m1_yoy: null,
      m2_yoy: null,
      m1_m2_gap: null,
      ppi_series: [],
      m1_series: [],
      m2_series: [],
      source: SOURCE,
      definition: DEFINITION,
      error,
    },
    provider: SOURCE,
    fallback: false,
    cached: false,
    stale: false,
    updatedAt: new Date(),
  };
}

/** 最新值 + 至少一条序列是最低要求，缺了就当没取到 —— 不给半张卡片。 */
function buildDto(raw: Record<string, unknown>): MacroIndicatorsDto | null {
  const asOf = typeof raw.as_of === 'string' ? raw.as_of : '';
  const ppiYoy = num(raw.ppi_yoy);
  const m1Yoy = num(raw.m1_yoy);
  const ppiSeries = toPoints(raw.ppi_series);
  if (!asOf || ppiYoy == null || m1Yoy == null || ppiSeries.length === 0) return null;

  return {
    data_status: 'available',
    as_of: asOf,
    ppi_as_of: typeof raw.ppi_as_of === 'string' ? raw.ppi_as_of : asOf,
    ppi_yoy: ppiYoy,
    m1_yoy: m1Yoy,
    m2_yoy: num(raw.m2_yoy),
    m1_m2_gap: num(raw.m1_m2_gap),
    ppi_series: ppiSeries,
    m1_series: toPoints(raw.m1_series),
    m2_series: toPoints(raw.m2_series),
    source: SOURCE,
    definition: DEFINITION,
  };
}

export async function getMacroIndicators(): Promise<ServiceResult<MacroIndicatorsDto>> {
  const cached = cache.get<MacroIndicatorsDto>(CACHE_KEY);
  if (cached) {
    return {
      data: cached.value,
      provider: SOURCE,
      fallback: false,
      cached: true,
      stale: false,
      updatedAt: cached.updatedAt,
    };
  }

  try {
    const raw = await runPython<Record<string, unknown>>('data_complete.py', {
      args: ['--type', 'macro'],
      // 两个接口正常 0.3s，默认的 30s 只会让一次卡住变成缺点
      timeoutMs: 15_000,
    });
    const dto = buildDto((raw?.macro ?? {}) as Record<string, unknown>);
    if (!dto) return unavailable('宏观数据源返回空结果');

    cache.set(CACHE_KEY, dto, ttl.marketMacro);
    return {
      data: dto,
      provider: SOURCE,
      fallback: false,
      cached: false,
      stale: false,
      updatedAt: new Date(),
    };
  } catch (err) {
    logger.warn('macro indicators unavailable', {
      error: err instanceof Error ? err.message : String(err),
    });
    return unavailable('宏观数据源暂不可用');
  }
}
