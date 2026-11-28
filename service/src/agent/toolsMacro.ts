/**
 * 宏观类工具（只读）。数据来自 `macroService`（akshare → 统计局/东财）。
 */
import { z } from 'zod'
import { defineAgentTool, unwrapServiceResult } from './types.js'
import { getMacroIndicators } from '../services/macroService.js'

export const macroTools = [
  defineAgentTool({
    name: 'get_macro_indicators',
    label: '获取宏观月度指标',
    description:
      '获取 PPI / M1 / M2 的同比（%）最新值与近 13 个月序列，以及 M1−M2 剪刀差。'
      + '全部是**同比不是环比**；月度数据通常滞后 1~2 个月，`as_of` 是 M1/M2 的数据月份（PPI 的月份看 `ppi_as_of`，两者发布节奏不完全同步），别念成「今天」。'
      + '口径：M1 为新口径（含个人活期存款）；只有一个源（akshare → 统计局/东财），没有第二源可交叉校验，数字别与其他软件逐位对比。'
      + '读法：PPI 是上游出厂价，同比为正 ≠ 内需回暖（出厂价回升也可能与需求无关）；M1−M2 为负说明资金没活化。'
      + 'data_status=unavailable 时不要编造数字。',
    promptSnippet: 'get_macro_indicators(): PPI / M1 / M2 同比 + M1−M2 剪刀差',
    params: z.object({}),
    readOnly: true,
    async handler() {
      const res = await getMacroIndicators()
      const d = (unwrapServiceResult(res) ?? {}) as unknown as Record<string, unknown>
      const dataStatus = d.data_status === 'available' ? 'available' : 'unavailable'

      if (dataStatus !== 'available') {
        return {
          data_status: dataStatus,
          source: d.source,
          error: d.error ?? '宏观数据源暂不可用',
          note: '不要编造 PPI/M1/M2 数字；可以说「这个月的数据取不到」，需要的话改用 web_search 找官方发布口径，但要标明来源',
        }
      }

      return {
        data_status: dataStatus,
        as_of: d.as_of,
        // PPI 与 M1/M2 的发布节奏不完全同步，所以月份分开给
        ppi_as_of: d.ppi_as_of,
        // 同比单位就是 %，所以字段名直接带 pp，避免模型再乘 100
        ppi_yoy_pct: d.ppi_yoy,
        m1_yoy_pct: d.m1_yoy,
        m2_yoy_pct: d.m2_yoy,
        m1_m2_gap_pp: d.m1_m2_gap,
        ppi_series: d.ppi_series,
        m1_series: d.m1_series,
        m2_series: d.m2_series,
        source: d.source,
        definition: d.definition,
        note:
          '同比（%），不是环比；月度数据滞后 1~2 个月，as_of / ppi_as_of 是数据月份而不是今天。'
          + 'PPI 是上游出厂价，同比为正 ≠ 内需回暖；M1−M2 为负 = 资金没活化（剪刀差）。'
          + 'm1_m2_gap_pp 为 null 表示 M1 与 M2 的月份不同期（不是 0，也不是没有剪刀差）。'
          + '单源（akshare → 统计局/东财），没有交叉校验。',
      }
    },
  }),
]
