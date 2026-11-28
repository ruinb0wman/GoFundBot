/**
 * 宏观月度指标 DTO。
 *
 * 约定与涨跌家数/估值一致：取不到时仍返回 200，靠 `data_status` 表达，
 * 数字此时是 `null` —— **不要**读成 0。
 */
export interface MacroPoint {
  /** 月份，YYYY-MM */
  month: string;
  /** 同比（%） */
  value: number;
}

export interface MacroIndicatorsDto {
  data_status: 'available' | 'unavailable';
  /** M1/M2 的月份（YYYY-MM）；PPI 的月份见 `ppi_as_of`（两个口径的发布节奏略有差异） */
  as_of: string;
  /** PPI 的月份（YYYY-MM）。一般与 `as_of` 相同，但两者发布节奏不严格同步，所以分开给 */
  ppi_as_of: string;
  /** PPI 当月同比（%）*/
  ppi_yoy: number | null;
  /** M1 同比（%） */
  m1_yoy: number | null;
  /** M2 同比（%） */
  m2_yoy: number | null;
  /** M1 − M2（个百分点）。负值 = 资金没活化，就是常说的「剪刀差」；两个月不同期时为 null */
  m1_m2_gap: number | null;
  ppi_series: MacroPoint[];
  m1_series: MacroPoint[];
  m2_series: MacroPoint[];
  source: 'akshare';
  /** 口径说明，原样展示给模型/页面 */
  definition: string;
  /** 仅 `unavailable` 时给出原因 */
  error?: string;
}
