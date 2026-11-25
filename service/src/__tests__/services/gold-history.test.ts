import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.hoisted(() => {
  process.env.GOFUND_DB_PATH = ':memory:';
  process.env.LOG_DIR = '/tmp/gofund-test-logs';
});

const mocks = vi.hoisted(() => ({ fetchUrl: vi.fn() }));

vi.mock('../../core/fetch.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  fetchUrl: mocks.fetchUrl,
}));

const { getGoldHistory } = await import('../../services/marketService.js');
const { cache } = await import('../../core/cache.js');

/** 复刻 history.htm 的 JSONP 形状：`time` 是**北京零点**的时间戳（UTC 前一天 16:00），q1 收盘价、q70 涨跌额。 */
const jsonp = (rows: Array<[string, number, number]>) =>
  'var quote_json = ' + JSON.stringify({
    data: rows.map(([date, price, change]) => ({
      time: Date.parse(`${date}T00:00:00+08:00`),
      q1: price,
      q70: change,
    })),
  });

/** 新浪 fx_susdcny 真实行：字段 8 = 最新价（在岸人民币） */
const SINA_FX = 'var hq_str_fx_susdcny="03:00:00,6.6540,6.6558,6.6558,84.00,6.6600,6.6607,6.6523,6.6558,在岸人民币,0,0,0.0084,,0,0,,2026-10-31";';

const DAYS = 7;

describe('金价历史按日期合并', () => {
  beforeEach(() => {
    mocks.fetchUrl.mockReset();
    cache.delete(`gold:history:${DAYS}`);
    cache.delete('gold:usdcny');
  });

  it('三个标的的日历不一致时按日期对齐，缺的那天不出值', async () => {
    mocks.fetchUrl.mockImplementation(async (url: string) => {
      if (url.includes('JO_52683')) return jsonp([['2026-10-29', 867.6, 0.3], ['2026-10-30', 866, -1.6]]);
      if (url.includes('JO_42660')) return jsonp([['2026-10-29', 1199, -18], ['2026-10-30', 1190, -9]]);
      // Au9999 缺 10-30，另有一条盘中 bar
      if (url.includes('JO_71')) return jsonp([['2026-10-29', 863.8, -10.76], ['2026-10-31', 851, -19.76]]);
      if (url.includes('JO_92233')) return jsonp([['2026-10-29', 4066.6, -46.04]]);
      if (url.includes('fx_susdcny')) return SINA_FX;
      throw new Error(`unexpected url ${url}`);
    });

    const res = await getGoldHistory(DAYS);

    expect(res.success).toBe(true);
    expect(res.data.map((r: any) => r.date)).toEqual(['2026-10-29', '2026-10-30', '2026-10-31']);
    expect(res.data[0]).toEqual({
      date: '2026-10-29',
      china_gold_price: 867.6,
      china_gold_change: '0.3',
      zhoudafu_price: 1199,
      zhoudafu_change: '-18',
      au9999_price: 863.8,
      au9999_change: '-10.76',
      spot_gold_price: 4066.6,
      spot_gold_change: '-46.04',
      // 4066.6 美元/盎司 × 6.6558 ÷ 31.1034768 = 870.21 元/克
      spot_gold_cny_price: 870.21,
    });
    expect(res.usd_cny).toBe(6.6558);
    expect(res.data[1].au9999_price).toBeUndefined();
    expect(res.data[2].china_gold_price).toBeUndefined();
    expect(res.data[2].au9999_price).toBe(851);
  });

  it('现货黄金接口挂了也不影响三条国内金价，只是少一条折线', async () => {
    mocks.fetchUrl.mockImplementation(async (url: string) => {
      if (url.includes('JO_52683') || url.includes('JO_42660') || url.includes('JO_71')) {
        return jsonp([['2026-10-29', 860, 1]]);
      }
      if (url.includes('fx_susdcny')) return SINA_FX;
      throw new Error('spot gold down');
    });

    const res = await getGoldHistory(DAYS);

    expect(res.success).toBe(true);
    expect(res.data).toHaveLength(1);
    expect(res.data[0].au9999_price).toBe(860);
    expect(res.data[0].spot_gold_cny_price).toBeUndefined();
  });

  it('汇率取不到时不出折列（不是折成 0 或 NaN）', async () => {
    mocks.fetchUrl.mockImplementation(async (url: string) => {
      if (url.includes('fx_susdcny')) throw new Error('fx down');
      if (url.includes('JO_92233')) return jsonp([['2026-10-29', 4066.6, -46.04]]);
      return jsonp([['2026-10-29', 863.8, -10.76]]);
    });

    const res = await getGoldHistory(DAYS);

    expect(res.success).toBe(true);
    expect(res.usd_cny).toBeNull();
    expect(res.data[0].spot_gold_price).toBe(4066.6);
    expect(res.data[0].spot_gold_cny_price).toBeUndefined();
  });
});
