/**
 * 回测方案 —— 一个文件夹里的 markdown 文件（真源是磁盘，不是 SQLite）。
 *
 * 一个文件 = 一个方案：frontmatter 存 `id`/`title`/`origin`/时间戳，正文是一个代码块，
 * 里面就是 `prepare()`/`onDay()`。文件夹路径由 settings 配置（`settingsService.getScriptDir()`），
 * 未配置时列表为空、写入报错（页面会引导去设置）。
 *
 * 与 `strategyStore.ts` 同一套路（`id` 在 frontmatter、文件名随意、临时文件 + rename 原子写、
 * 删除移到 `.trash/`），三处差别：
 * - **不覆盖别人的键**：写回时只动上面那 5 个已知键，其余（`description`/`tags`/`migrated`/知识库的
 *   `source`…）逐行原样保留；改已有文件时也只替换代码块，散文不动。
 * - 正文外面包一层代码块（`fenceFor` 按代码里最长的反引号串加长围栏，模板字符串不会撑破文件）；
 *   用户丢进来的**裸代码 md**（无围栏）也能读。
 * - **「上次运行」不进文件**：它是易变状态，写进 frontmatter 会让每次跑回测都脏一次 git diff，
 *   所以落在 DB 的 `strategy_script_runs` 表（迁移 008），按 frontmatter 的 `id` 对应。
 */
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AppError } from '../core/errors.js';
import { logger } from '../core/logger.js';
import { getDb } from '../db/index.js';
import { getScriptDir, getScriptSettings } from './settingsService.js';

export interface StrategyScriptRecord {
  id: number;
  name: string;
  code: string;
  source: 'manual' | 'ai';
  createdAt: number;
  updatedAt: number;
  lastRunAt: number | null;
  lastSummary: unknown | null;
}

export interface StrategyScriptInput {
  name: string;
  code: string;
  source?: 'manual' | 'ai';
  /** 仅导入时使用：保留「上次运行」信息。 */
  lastRunAt?: number | null;
  lastSummary?: unknown;
}

type Meta = Record<string, unknown>;

// 只碰这几个键；`title` 沿用知识库（OpenKnowledge 页面）的写法，`origin` 避开它自己的 `source`
// （那里的 source 是「从哪个旧笔记迁来的路径」，不能覆盖）。其余键一律原样保留。
const KNOWN_KEYS = ['id', 'title', 'origin', 'createdAt', 'updatedAt'];
/** 我们自己写过的旧键 → 新键（写回时就地改名，不留第二套约定）。 */
const RENAMED = new Map([
  ['name', 'title'],
  ['source', 'origin'],
]);
const ORIGIN_VALUES = ['ai', 'manual'];
const MARKDOWN = /\.md$/i;
// 反引号或波浪线围栏，后面允许任意 info string（```js / ```js title="x" / ~~~js 都算）
const FENCE_LINE = /^(`{3,}|~{3,})[^`~]*$/;

// ── frontmatter（与 strategyStore 同一套极简 YAML 子集）────────────────────────

function parseScalar(raw: string): unknown {
  const value = raw.trim();
  if (!value) return '';
  if (value.startsWith('[') && value.endsWith(']')) {
    return value
      .slice(1, -1)
      .split(',')
      .map((item) => String(parseScalar(item)))
      .filter((item) => item !== '');
  }
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value);
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1);
  if (value === 'true' || value === 'false') return value === 'true';
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  return value;
}

function parseMeta(text: string): Meta {
  const meta: Meta = {};
  for (const line of text.split('\n')) {
    const pair = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (pair) meta[pair[1]] = parseScalar(pair[2]);
  }
  return meta;
}

/** 只用来判断 `source:` 那一行是不是我们自己写的（ai / manual）。 */
function parseScalarValue(raw: string): string {
  return String(parseScalar(raw));
}

function quote(value: string): string {
  return /[:#[\]{}",'\n]|^\s|\s$|^-/.test(value) ? JSON.stringify(value) : value;
}

function renderScalar(value: unknown): string {
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return quote(String(value ?? ''));
}

function splitFrontmatter(raw: string): { text: string | null; body: string } {
  if (!raw.startsWith('---')) return { text: null, body: raw };
  const end = raw.indexOf('\n---', 3);
  if (end === -1) return { text: null, body: raw };
  return { text: raw.slice(4, end), body: raw.slice(end + 4).replace(/^\r?\n/, '') };
}

/** 代码里最长的连续反引号串 + 1，至少 3 —— 代码含 ``` 时围栏自动变长。 */
function fenceFor(code: string): string {
  const runs = code.match(/`+/g) ?? [];
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 0);
  return '`'.repeat(Math.max(3, longest + 1));
}

/** 正文里第一个围栏块的位置（起始行 / 闭合行 / 围栏串）；找不到返回 null。 */
function findFence(lines: string[]): { open: number; close: number; fence: string } | null {
  const strip = lines.map((line) => line.trim());
  const open = strip.findIndex((line) => FENCE_LINE.test(line));
  if (open === -1) return null;
  const fence = strip[open].match(/^[`~]+/)![0];
  for (let i = open + 1; i < lines.length; i += 1) {
    if (strip[i] === fence) return { open, close: i, fence };
  }
  return null;
}

/**
 * 取正文里那个代码块；**不要求围栏在第 0 行**（`# 标题` + 说明 + 代码块是手写 md 的自然写法）。
 * 一个围栏块都没有（裸代码 md）时整篇正文就是代码。
 */
function unwrapCode(body: string): string {
  const lines = body.trim().split('\n');
  const found = findFence(lines);
  if (!found) return body.trim();
  return lines.slice(found.open + 1, found.close).join('\n').trim();
}

/** 改已有文件：只替换代码块、只改写 frontmatter 里已知的键，散文与未知键原样留着。 */
function patchFile(raw: string, meta: Meta, code: string): string {
  const { text, body } = splitFrontmatter(raw);

  const kept: string[] = [];
  const seen = new Set<string>();
  for (const line of (text ?? '').split('\n')) {
    if (!line.trim()) continue;
    const pair = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    const key = pair === null ? '' : pair[1];
    const target = KNOWN_KEYS.includes(key) ? key : RENAMED.get(key) ?? '';
    // `source: Knowledge1/pages/x.md` 是知识库的迁来路径，不是我们的 origin —— 留着
    const ours = target !== '' && (target !== 'origin' || ORIGIN_VALUES.includes(parseScalarValue(pair![2])));
    if (ours) {
      if (meta[target] === undefined) continue;
      // 键和值都没变才保留原行（不抹掉用户/知识库的引号写法，减少无意义的 git diff）；
      // 键被改名（name→title / source→origin）时必须重写，否则改名等于没发生
      const lineValue = parseScalar(pair![2]);
      const unchanged = key === target && String(lineValue) === String(meta[target]);
      kept.push(unchanged ? line : `${target}: ${renderScalar(meta[target])}`);
      seen.add(target);
    } else {
      kept.push(line); // 未知键 / 知识库自己的键：原样保留
    }
  }
  for (const key of KNOWN_KEYS) {
    if (meta[key] !== undefined && !seen.has(key)) kept.push(`${key}: ${renderScalar(meta[key])}`);
  }

  const fence = fenceFor(code);
  const block = [`${fence}js`, code.trim(), fence];
  const lines = body.replace(/^\n+/, '').split('\n');
  const found = findFence(lines);
  const nextBody =
    found === null
      ? [...(body.trim() ? [...lines, ''] : []), ...block].join('\n')
      : [...lines.slice(0, found.open), ...block, ...lines.slice(found.close + 1)].join('\n');

  return `---\n${kept.join('\n')}\n---\n\n${nextBody.trim()}\n`;
}

function renderFile(meta: Meta, code: string): string {
  const extraKeys = Object.keys(meta).filter((key) => !KNOWN_KEYS.includes(key));
  const keys = [...KNOWN_KEYS, ...extraKeys].filter((key) => meta[key] !== undefined);
  const head = keys.map((key) => `${key}: ${renderScalar(meta[key])}`).join('\n');
  const fence = fenceFor(code);
  return `---\n${head}\n---\n\n${fence}js\n${code.trim()}\n${fence}\n`;
}

// ── 读写 ─────────────────────────────────────────────────────────────────────

interface Entry {
  name: string;
  meta: Meta;
  rec: StrategyScriptRecord;
  /** 原文，更新时用来原地替换代码块、保住散文。 */
  raw: string;
}

function requireDir(): string {
  const dir = getScriptDir();
  if (!dir) {
    throw new AppError(
      'INVALID_ARGUMENT',
      '回测方案文件夹未配置：请在「回测」页右侧「文件夹」里设置一个绝对路径',
      400,
      { scriptDirRequired: true }
    );
  }
  return dir;
}

function listMarkdown(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    // `.` 开头是隐藏/回收站，`_` 开头是模板与草稿 —— 都不出现在方案列表里
    .filter((entry) => entry.isFile() && MARKDOWN.test(entry.name) && !/^[._]/.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

function toMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return null;
}

function firstHeading(body: string): string | null {
  const match = /^#{1,6}\s+(.+)$/m.exec(body);
  return match ? match[1].trim() : null;
}

function writeRecord(dir: string, name: string, rec: StrategyScriptRecord, extra: Meta, raw?: string): void {
  const meta: Meta = {
    ...extra,
    id: rec.id,
    title: rec.name,
    origin: rec.source,
    createdAt: new Date(rec.createdAt).toISOString(),
    updatedAt: new Date(rec.updatedAt).toISOString(),
  };
  const target = join(dir, name);
  const temp = `${target}.tmp-${process.pid}`;
  writeFileSync(temp, raw === undefined ? renderFile(meta, rec.code) : patchFile(raw, meta, rec.code), 'utf8');
  renameSync(temp, target);
}

function uniqueName(dir: string, name: string): string {
  const base =
    name
      .replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 40) || '方案';
  let file = `${base}.md`;
  for (let n = 2; existsSync(join(dir, file)); n += 1) file = `${base}-${n}.md`;
  return file;
}

/** 缺 id / id 重复的文件在读时补写（用户手写的 md 直接能用）。 */
function assignIds(dir: string, entries: Entry[]): void {
  const seen = new Set<number>();
  let max = 0;
  for (const entry of entries) max = Math.max(max, entry.rec.id);
  for (const entry of entries) {
    if (entry.rec.id > 0 && !seen.has(entry.rec.id)) {
      seen.add(entry.rec.id);
      continue;
    }
    max += 1;
    seen.add(max);
    const rec = { ...entry.rec, id: max };
    try {
      writeRecord(dir, entry.name, rec, entry.meta, entry.raw);
    } catch (error) {
      logger.warn('script file not writable; id will be reassigned next read', {
        file: entry.name,
        error: String(error),
      });
    }
    entry.rec = rec;
  }
}

function readEntries(dir: string): Entry[] {
  const entries: Entry[] = [];
  for (const name of listMarkdown(dir)) {
    const path = join(dir, name);
    let raw: string;
    let mtime = Date.now();
    try {
      raw = readFileSync(path, 'utf8');
      mtime = Math.round(statSync(path).mtimeMs);
    } catch (error) {
      logger.warn('script file unreadable; skipped', { file: name, error: String(error) });
      continue;
    }
    const { text, body } = splitFrontmatter(raw);
    const meta = text === null ? {} : parseMeta(text);
    entries.push({
      name,
      meta,
      raw,
      rec: {
        id: Number(meta.id) > 0 ? Math.floor(Number(meta.id)) : 0,
        name:
          String(meta.title ?? meta.name ?? '').trim() || firstHeading(body) || name.replace(MARKDOWN, ''),
        code: unwrapCode(body),
        source: (meta.origin ?? meta.source) === 'ai' ? 'ai' : 'manual',
        createdAt: toMs(meta.createdAt) ?? mtime,
        updatedAt: toMs(meta.updatedAt) ?? mtime,
        lastRunAt: null,
        lastSummary: null,
      },
    });
  }
  assignIds(dir, entries);
  return entries;
}

// ── 运行元数据（DB，不进文件）─────────────────────────────────────────────────

function runMeta(): Map<number, { lastRunAt: number | null; lastSummary: unknown }> {
  const rows = getDb()
    .prepare('SELECT script_id, last_run_at, last_summary FROM strategy_script_runs')
    .all() as { script_id: number; last_run_at: number | null; last_summary: string | null }[];
  const map = new Map<number, { lastRunAt: number | null; lastSummary: unknown }>();
  for (const row of rows) {
    let summary: unknown = null;
    try {
      summary = row.last_summary === null ? null : JSON.parse(row.last_summary);
    } catch {
      summary = null;
    }
    map.set(Number(row.script_id), { lastRunAt: row.last_run_at ?? null, lastSummary: summary });
  }
  return map;
}

function withRunMeta(rec: StrategyScriptRecord, runs: Map<number, { lastRunAt: number | null; lastSummary: unknown }>): StrategyScriptRecord {
  const run = runs.get(rec.id);
  return { ...rec, lastRunAt: run?.lastRunAt ?? null, lastSummary: run?.lastSummary ?? null };
}

// ── 对外 API（与旧 SQLite 版同签名）───────────────────────────────────────────

/** 未配置文件夹时返回空数组（页面据此提示去设置）。 */
export function isScriptDirConfigured(): boolean {
  return getScriptDir() !== '';
}

export function listStrategyScripts(): StrategyScriptRecord[] {
  const dir = getScriptDir();
  if (!dir) return [];
  const runs = runMeta();
  return readEntries(dir)
    .map((entry) => withRunMeta(entry.rec, runs))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export function getStrategyScript(id: number): StrategyScriptRecord | null {
  const dir = getScriptDir();
  if (!dir) return null;
  const found = readEntries(dir).find((entry) => entry.rec.id === id);
  return found ? withRunMeta(found.rec, runMeta()) : null;
}

export function createStrategyScript(input: StrategyScriptInput): StrategyScriptRecord {
  const dir = requireDir();
  const now = Date.now();
  const rec: StrategyScriptRecord = {
    id: Math.max(0, ...readEntries(dir).map((entry) => entry.rec.id)) + 1,
    name: String(input.name ?? '').trim() || '未命名方案',
    code: String(input.code ?? ''),
    source: input.source ?? 'manual',
    createdAt: now,
    updatedAt: now,
    lastRunAt: typeof input.lastRunAt === 'number' ? input.lastRunAt : null,
    lastSummary: input.lastSummary ?? null,
  };
  writeRecord(dir, uniqueName(dir, rec.name), rec, {});
  if (rec.lastRunAt !== null || rec.lastSummary !== null) {
    recordScriptRun(rec.id, rec.lastSummary, rec.lastRunAt ?? Date.now());
  }
  return rec;
}

export function updateStrategyScript(id: number, patch: { name?: string; code?: string }): void {
  const dir = requireDir();
  const found = readEntries(dir).find((entry) => entry.rec.id === id);
  if (!found) return;
  const before = found.rec;
  const next: StrategyScriptRecord = {
    ...before,
    name: patch.name !== undefined ? String(patch.name).trim() || '未命名方案' : before.name,
    code: patch.code !== undefined ? String(patch.code) : before.code,
    updatedAt: Date.now(),
  };
  writeRecord(dir, found.name, next, found.meta, found.raw);
}

export function deleteStrategyScript(id: number): void {
  const dir = requireDir();
  const found = readEntries(dir).find((entry) => entry.rec.id === id);
  if (!found) return;
  const trash = join(dir, '.trash');
  mkdirSync(trash, { recursive: true });
  renameSync(join(dir, found.name), join(trash, `${found.name.replace(MARKDOWN, '')}.${Date.now()}.md`));
  getDb().prepare('DELETE FROM strategy_script_runs WHERE script_id = ?').run(id);
}

/** 记录一次运行结果（页面显示「上次运行」）——只有这一项落 DB，代码文件不动。 */
export function recordScriptRun(id: number, summary: unknown, at = Date.now()): void {
  getDb()
    .prepare(
      `INSERT INTO strategy_script_runs (script_id, last_run_at, last_summary) VALUES (?, ?, ?)
       ON CONFLICT(script_id) DO UPDATE SET last_run_at = excluded.last_run_at, last_summary = excluded.last_summary`
    )
    .run(id, at, JSON.stringify(summary ?? null));
}

/**
 * 配置文件夹时调用：建目录、校验可写、把旧 SQLite `strategy_scripts` 表一次性导成 md。
 * 导出只做一次（`settings.script.importedAt` 记标记），表本身保留当备份、之后不再读。
 */
export function configureScriptDir(dir: string): { imported: number } {
  mkdirSync(dir, { recursive: true });
  accessSync(dir, constants.W_OK);
  if (getScriptSettings().importedAt || listMarkdown(dir).length > 0) return { imported: 0 };

  const rows = getDb()
    .prepare('SELECT * FROM strategy_scripts ORDER BY id ASC')
    .all() as Record<string, unknown>[];
  let imported = 0;
  let max = 0;
  for (const row of rows) {
    const createdAt = toMs(row.created_at) ?? Date.now();
    const id = Number(row.id) > 0 ? Number(row.id) : max + 1;
    const rec: StrategyScriptRecord = {
      id,
      name: String(row.name ?? '').trim() || '未命名方案',
      code: String(row.code ?? ''),
      source: row.source === 'ai' ? 'ai' : 'manual',
      createdAt,
      updatedAt: toMs(row.updated_at) ?? createdAt,
      lastRunAt: null,
      lastSummary: null,
    };
    writeRecord(dir, uniqueName(dir, rec.name), rec, {});
    if (row.last_run_at !== null && row.last_run_at !== undefined) {
      let summary: unknown = null;
      try {
        summary = row.last_summary === null ? null : JSON.parse(String(row.last_summary));
      } catch {
        summary = null;
      }
      recordScriptRun(id, summary, Number(row.last_run_at));
    }
    max = Math.max(max, id);
    imported += 1;
  }
  if (imported > 0) logger.info('backtest scripts exported from sqlite to folder', { dir, imported });
  return { imported };
}
