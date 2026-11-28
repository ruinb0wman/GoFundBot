/**
 * 回测方案（策略代码）。
 *
 * Node 核心化（P2）后方案存在 service 的 SQLite（`strategy_scripts` 表）；
 * 现已在「回测方案文件夹」版：**一个方案 = 文件夹里的一个 markdown 文件**（代码在 ```js 块里），
 * 只有「上次运行」还在 DB。前端无感知，仍是同一套 HTTP 接口 + `settingsAPI` 里的文件夹配置。
 *
 * 一条记录 = 一个可重放策略：代码本身就是全部配置（池/窗口/金额都写在 `prepare()` 里）。
 */
import type { StrategyScriptRecord } from '../types/records'
import type { BacktestSummary, PortfolioSummary } from '@gofund/core/backtest/backtestTypes'
import { settingsAPI } from '../services/api'
import {
  createScriptApi,
  deleteScriptApi,
  getScriptApi,
  listScriptsApi,
  recordScriptRunApi,
  updateScriptApi,
  type StrategyScriptInput,
} from '../services/userDataApi'

export type { StrategyScriptRecord }
export type { StrategyScriptInput }

/** 所有方案，最近更新的在前（服务端已排序）。 */export async function listStrategyScripts(): Promise<StrategyScriptRecord[]> {
  return listScriptsApi()
}

export async function getStrategyScript(id: number): Promise<StrategyScriptRecord | undefined> {
  return (await getScriptApi(id)) ?? undefined
}

/** 大小写不敏感的名称精确匹配；返回全部命中，交给调用方消歧。 */
export async function findStrategyScriptsByName(name: string): Promise<StrategyScriptRecord[]> {
  const needle = name.trim().toLowerCase()
  if (!needle) return []
  const all = await listScriptsApi()
  return all.filter((script) => script.name.trim().toLowerCase() === needle)
}

export async function createStrategyScript(input: StrategyScriptInput): Promise<number> {
  const created = await createScriptApi(input)
  return created.id
}

export async function updateStrategyScript(
  id: number,
  patch: Partial<Omit<StrategyScriptInput, 'source'>>,
): Promise<void> {
  await updateScriptApi(id, patch)
}

export async function deleteStrategyScript(id: number): Promise<void> {
  await deleteScriptApi(id)
}

export async function duplicateStrategyScript(id: number): Promise<number | undefined> {
  const source = await getStrategyScript(id)
  if (!source) return undefined
  return createStrategyScript({ name: `${source.name} 副本`, code: source.code, source: 'manual' })
}

/** Record the outcome of a run so the list can show "上次运行". */
export async function recordScriptRun(id: number, summary: BacktestSummary | PortfolioSummary): Promise<void> {
  await recordScriptRunApi(id, summary)
}

/** 回测方案文件夹绝对路径；空串 = 未配置（此时方案列表为空）。 */
export async function fetchScriptDir(): Promise<string> {
  const res = await settingsAPI.get()
  return String(res.data?.data?.script?.dir ?? '')
}

/** 保存方案文件夹（service 会建目录、校验可写，并把旧 SQLite 方案一次导出成 md）。 */
export async function saveScriptDir(dir: string): Promise<string> {
  const res = await settingsAPI.update({ script: { dir } })
  return String(res.data?.data?.script?.dir ?? '')
}
