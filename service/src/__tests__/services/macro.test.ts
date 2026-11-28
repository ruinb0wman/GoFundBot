import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.GOFUND_DB_PATH = ':memory:';
  process.env.LOG_DIR = '/tmp/gofund-test-logs';
});

const mocks = vi.hoisted(() => ({ runPython: vi.fn() }));

vi.mock('../../services/pythonRunner.js', () => ({ runPython: mocks.runPython }));

const { getMacroIndicators } = await import('../../services/macroService.js');
const { cache } = await import('../../core/cache.js');

/** 复刻 python `complete_macro()` 的返回形状（真实值：2026-10 解读自 akshare）。 */
const macroPayload = () => ({
  macro: {
    as_of: '2026-10',
    ppi_as_of: '2026-10',
    ppi_yoy: 5.7,
    m1_yoy: 4.4,
    m2_yoy: 7.1,
    m1_m2_gap: -2.7,
    ppi_series: [
      { month: '2026-10', value: 5.7 },
      { month: '2026-09', value: 5.0 },
      { month: '2026-08', value: 3.8 },
    ],
    m1_series: [
      { month: '2026-10', value: 4.4 },
      { month: '2026-09', value: 3.2 },
    ],
    m2_series: [
      { month: '2026-10', value: 7.1 },
      { month: '2026-09', value: 7.2 },
    ],
  },
});

describe('宏观指标 getMacroIndicators', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cache.delete('market:macro');
  });

  it('parses PPI / M1 / M2 同比 and the 剪刀差', async () => {
    mocks.runPython.mockResolvedValue(macroPayload());

    const result = await getMacroIndicators();

    expect(result.data).toMatchObject({
      data_status: 'available',
      as_of: '2026-10',
      ppi_as_of: '2026-10',
      ppi_yoy: 5.7,
      m1_yoy: 4.4,
      m2_yoy: 7.1,
      m1_m2_gap: -2.7,
      source: 'akshare',
    });
    expect(result.data.ppi_series).toHaveLength(3);
    expect(result.data.ppi_series[0]).toEqual({ month: '2026-10', value: 5.7 });
    expect(result.cached).toBe(false);
    // 走 CLI 参数，不是 stdin
    expect(mocks.runPython.mock.calls[0][1]).toMatchObject({ args: ['--type', 'macro'] });
  });

  it('caches the result (second call does not spawn python again)', async () => {
    mocks.runPython.mockResolvedValue(macroPayload());

    await getMacroIndicators();
    const second = await getMacroIndicators();

    expect(mocks.runPython).toHaveBeenCalledTimes(1);
    expect(second.cached).toBe(true);
    expect(second.data.ppi_yoy).toBe(5.7);
  });

  it('reports unavailable when python returns nothing usable, and does not cache it', async () => {
    mocks.runPython.mockResolvedValue({});

    const first = await getMacroIndicators();
    const second = await getMacroIndicators();

    expect(first.data.data_status).toBe('unavailable');
    expect(first.data.error).toBe('宏观数据源返回空结果');
    expect(first.data.ppi_yoy).toBeNull();
    // 空结果不能被缓存钉住 6 小时
    expect(mocks.runPython).toHaveBeenCalledTimes(2);
    expect(second.data.data_status).toBe('unavailable');
  });

  it('degrades to unavailable instead of throwing when the source fails', async () => {
    mocks.runPython.mockRejectedValue(new Error('macro data empty'));

    const result = await getMacroIndicators();

    expect(result.data.data_status).toBe('unavailable');
    expect(result.data.error).toBe('宏观数据源暂不可用');
    expect(result.data.m1_series).toEqual([]);
  });

  it('keeps the latest values even when M2 is missing (gap becomes null)', async () => {    const payload = macroPayload();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const macro = payload.macro as any;
    macro.m2_yoy = null;
    macro.m1_m2_gap = null;
    mocks.runPython.mockResolvedValue(payload);

    const result = await getMacroIndicators();

    expect(result.data.data_status).toBe('available');
    expect(result.data.m2_yoy).toBeNull();
    expect(result.data.m1_m2_gap).toBeNull();
    expect(result.data.m1_yoy).toBe(4.4);
  });

  it('falls back to as_of when the source does not give a separate PPI month', async () => {
    const payload = macroPayload();
    delete (payload.macro as Record<string, unknown>).ppi_as_of;
    mocks.runPython.mockResolvedValue(payload);

    const result = await getMacroIndicators();

    expect(result.data.ppi_as_of).toBe('2026-10');
  });

  it('surfaces a PPI month that differs from the M1/M2 month', async () => {
    const payload = macroPayload();
    (payload.macro as Record<string, unknown>).ppi_as_of = '2026-09';
    mocks.runPython.mockResolvedValue(payload);

    const result = await getMacroIndicators();

    expect(result.data.as_of).toBe('2026-10');
    expect(result.data.ppi_as_of).toBe('2026-09');
  });
});
