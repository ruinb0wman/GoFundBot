import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fetchIndexPeHistory,
  fetchIndexValuationMetrics,
  toDanjuanCode,
} from '../../providers/danjuan/danjuanValuationClient.js';

const { fetchUrlMock } = vi.hoisted(() => ({ fetchUrlMock: vi.fn() }));

vi.mock('../../core/fetch.js', () => ({ fetchUrl: fetchUrlMock }));

/**
 * 蛋卷估值取数（唯一源）。
 *
 * 口径与覆盖见 `.pi/plans/index-valuation-feasibility.md`：它只收录 63 个指数，
 * 未收录（上证综指 / 中证A500 / 科创100）必须返回 `[]` 而不是抛错。
 */

const payload = (rows: unknown) => ({ data: { index_eva_pe_growths: rows } });

describe('toDanjuanCode', () => {
  it('maps A-share codes by upper-casing the prefix', () => {
    expect(toDanjuanCode('sh000300')).toBe('SH000300');
    expect(toDanjuanCode('SZ399006')).toBe('SZ399006');
    expect(toDanjuanCode('sz399001')).toBe('SZ399001');
  });

  it('rejects anything that is not a sh/sz index', () => {
    // 海外/加密/北交所都没有估值数据（蛋卷只收录 A 股 + 少量海外）。
    expect(toDanjuanCode('DJI')).toBeNull();
    expect(toDanjuanCode('BTC')).toBeNull();
    expect(toDanjuanCode('bj430047')).toBeNull();
    expect(toDanjuanCode('sh00030')).toBeNull();
  });
});

describe('fetchIndexPeHistory', () => {
  beforeEach(() => {
    fetchUrlMock.mockReset();
  });

  it('parses rows and sorts them by timestamp', async () => {
    fetchUrlMock.mockResolvedValue(payload([
      { ts: 300, pe: 13 },
      { ts: 100, pe: 11 },
      { ts: 200, pe: 12 },
    ]));

    const points = await fetchIndexPeHistory('sh000300');

    expect(points).toEqual([
      { ts: 100, pe: 11 },
      { ts: 200, pe: 12 },
      { ts: 300, pe: 13 },
    ]);
    expect(fetchUrlMock.mock.calls[0][0]).toContain('/pe_history/SH000300?day=all');
  });

  it('drops rows with a non-numeric pe / ts', async () => {
    fetchUrlMock.mockResolvedValue(payload([
      { ts: 100, pe: 11 },
      { ts: 200, pe: null },
      { pe: 12 },
      'oops',
    ]));

    expect(await fetchIndexPeHistory('sh000300')).toEqual([{ ts: 100, pe: 11 }]);
  });

  it('returns [] for an index the source does not cover (no data key)', async () => {
    fetchUrlMock.mockResolvedValue({ result_code: 0 });
    expect(await fetchIndexPeHistory('sh000001')).toEqual([]);
  });

  it('returns [] without any request for unsupported codes', async () => {
    expect(await fetchIndexPeHistory('BTC')).toEqual([]);
    expect(fetchUrlMock).not.toHaveBeenCalled();
  });

  it('falls back to the proxy once before giving up', async () => {
    fetchUrlMock
      .mockRejectedValueOnce(new Error('direct blocked'))
      .mockResolvedValueOnce(payload([{ ts: 100, pe: 11 }]));

    expect(await fetchIndexPeHistory('sh000300')).toEqual([{ ts: 100, pe: 11 }]);
    expect(fetchUrlMock).toHaveBeenCalledTimes(2);
    expect(fetchUrlMock.mock.calls[1][1]).toMatchObject({ proxy: 'auto' });
  });

  it('throws when both direct and proxied attempts fail', async () => {
    fetchUrlMock
      .mockRejectedValueOnce(new Error('direct blocked'))
      .mockRejectedValueOnce(new Error('proxy blocked'));

    await expect(fetchIndexPeHistory('sh000300')).rejects.toThrow('direct blocked');
  });
});

/** 真实 `/detail/SH000300` 响应的字段（数值取自 2026-11-26 实测）。 */
const detailPayload = (data: unknown) => ({ data });

const metrics = {
  pe: 13.3732,
  pb: 1.3285,
  roe: 0.0993,
  yeild: 0.0303,
  ts: 1795622400000,
};

describe('fetchIndexValuationMetrics', () => {
  beforeEach(() => {
    fetchUrlMock.mockReset();
  });

  it('parses 蛋卷 detail and derives the payout ratio as 股息率 × PE', async () => {
    fetchUrlMock.mockResolvedValue(detailPayload(metrics));

    const result = await fetchIndexValuationMetrics('sh000300');

    expect(result).toEqual({
      ts: 1795622400000,
      pb: 1.3285,
      roe: 0.0993,
      dividendYield: 0.0303,
      payoutRatio: 0.0303 * 13.3732,
    });
    expect(fetchUrlMock.mock.calls[0][0]).toContain('/detail/SH000300');
  });

  it('returns null for an uncovered index (no data key)', async () => {
    fetchUrlMock.mockResolvedValue({ result_code: 0 });
    expect(await fetchIndexValuationMetrics('sh000001')).toBeNull();
  });

  it('returns null when any of pe/pb/roe/yeild is missing, instead of a half-baked number', async () => {
    for (const field of ['pe', 'pb', 'roe', 'yeild', 'ts']) {
      fetchUrlMock.mockResolvedValue(detailPayload({ ...metrics, [field]: null }));
      expect(await fetchIndexValuationMetrics('sh000300')).toBeNull();
    }
  });

  it('returns null for a non-positive PE (亏损指数算不出分红率)', async () => {
    fetchUrlMock.mockResolvedValue(detailPayload({ ...metrics, pe: -5 }));
    expect(await fetchIndexValuationMetrics('sh000300')).toBeNull();
  });

  it('returns null without any request for unsupported codes', async () => {
    expect(await fetchIndexValuationMetrics('BTC')).toBeNull();
    expect(fetchUrlMock).not.toHaveBeenCalled();
  });
});
