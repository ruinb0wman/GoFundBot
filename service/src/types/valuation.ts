/**
 * 指数估值 DTO（`GET /api/market/index/:code/valuation`）。
 *
 * 约定与涨跌家数一致：取不到时仍返回 200，靠 `data_status` 表达，
 * 上面那些数字此时是 `null` —— **不要**读成 0。
 */
export interface IndexValuationDto {
  /** 我们的规范代码，如 `sh000300` */
  code: string;
  /** 数据源代码，如 `SH000300` */
  source_code: string | null;
  /** 数据源不返名称，恒为 null；前端用详情页的 `name` */
  name: string | null;
  /** 历史末点日期（北京时间，YYYY-MM-DD） */
  as_of: string;
  data_status: 'available' | 'unavailable';
  /** 加权滚动市盈率（TTM） */
  pe: number | null;
  /** 当前 PE 在窗口内的分位（0..1） */
  percentile: number | null;
  bands: {
    /** 窗口内 20% 分位值 */
    opportunity: number | null;
    /** 窗口内 50% 分位值 */
    median: number | null;
    /** 窗口内 80% 分位值 */
    danger: number | null;
  };
  /** 加权市净率（`metrics_as_of` 那天；与 `as_of` 可能不是同一天） */
  pb: number | null;
  /** 加权 ROE。数据源直接给，数值上等于 PB/PE —— 不是独立财报统计 */
  roe: number | null;
  /** 股息率（TTM） */
  dividend_yield: number | null;
  /** 分红率 = 股息率 × PE(TTM)，即「赚的钱有多少分给股东」 */
  payout_ratio: number | null;
  /** 上面四项的日期：周频 PE 末点（`as_of`）与它可能差几天 */
  metrics_as_of: string | null;
  /** 四项指标的口径说明（含「ROE 由 PB/PE 推出」这一条） */
  metrics_definition: string;
  source: 'danjuan';
  /** 口径说明，前端原样展示（跨源不可比，见 docs/market-index-valuation.md） */
  definition: string;
  window: {
    start: string;
    end: string;
    points: number;
    freq: 'weekly';
  } | null;
  /** 仅 `unavailable` 时给出原因 */
  error?: string;
}
