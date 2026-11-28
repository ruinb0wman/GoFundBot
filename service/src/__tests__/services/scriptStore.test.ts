import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

vi.hoisted(() => {
  process.env.GOFUND_DB_PATH = ':memory:';
  process.env.LOG_DIR = '/tmp/gofund-test-logs';
});

const root = mkdtempSync(join(tmpdir(), 'gofund-script-store-'));

async function freshModules(dir = join(root, 'scripts')) {
  const db = await import('../../db/index.js');
  const settings = await import('../../services/settingsService.js');
  db.resetDbForTests();
  settings.resetSettingsCacheForTests();
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  process.env.GOFUND_SCRIPT_DIR = dir;
  return { db, store: await import('../../services/scriptStore.js'), dir };
}

describe('scriptStore (markdown folder)', () => {
  beforeEach(() => {
    delete process.env.GOFUND_SCRIPT_DIR;
  });

  it('writes one fenced-code file per script and never rewrites code on run', async () => {
    const { store, dir } = await freshModules();

    const created = store.createStrategyScript({ name: '月定投', code: 'function onDay(s) { return {} }' });
    expect(created.id).toBe(1);
    expect(readdirSync(dir)).toEqual(['月定投.md']);

    const raw = readFileSync(join(dir, '月定投.md'), 'utf8');
    expect(raw).toContain('id: 1');
    expect(raw).toContain('title: 月定投');
    expect(raw).toContain('```js\nfunction onDay(s) { return {} }\n```');

    // 运行元数据只进 DB，代码文件一个字节都不动（git diff 保持干净）
    store.recordScriptRun(1, { return_rate: 8.03 });
    expect(readFileSync(join(dir, '月定投.md'), 'utf8')).toBe(raw);
    expect(store.listStrategyScripts()[0]).toMatchObject({ lastSummary: { return_rate: 8.03 } });
    expect(store.listStrategyScripts()[0].lastRunAt).toBeGreaterThan(0);
  });

  it('lengthens the fence when the code itself contains triple backticks', async () => {
    const { store, dir } = await freshModules();
    const code = 'function onDay(s) { const md = "```"; return { buy: [] } }';

    store.createStrategyScript({ name: '含模板串', code });
    expect(store.listStrategyScripts()[0].code).toBe(code);

    const raw = readFileSync(join(dir, '含模板串.md'), 'utf8');
    expect(raw).toContain('````js');
  });

  it('reads a bare markdown file (no frontmatter, no fence) as code and renames nothing on update', async () => {    const { store, dir } = await freshModules();
    writeFileSync(join(dir, '手写方案.md'), 'function onDay(s) { return { sellAll: true } }\n', 'utf8');

    const [script] = store.listStrategyScripts();
    expect(script.name).toBe('手写方案');
    expect(script.code).toBe('function onDay(s) { return { sellAll: true } }');
    // 缺 id 时读时补写
    expect(readFileSync(join(dir, '手写方案.md'), 'utf8')).toContain(`id: ${script.id}`);

    store.updateStrategyScript(script.id, { name: '改名不改文件' });
    expect(readdirSync(dir)).toEqual(['手写方案.md']);
    expect(store.getStrategyScript(script.id)?.name).toBe('改名不改文件');
  });

  it('finds the code block anywhere in the body (标题 + 说明 + 代码块)', async () => {    const { store, dir } = await freshModules();
    writeFileSync(
      join(dir, '手写带标题.md'),
      '# 我的方案\n\n先说明一下思路：每月定投。\n\n```js\nfunction onDay(s) { return { buy: [] } }\n```\n',
      'utf8'
    );

    const [script] = store.listStrategyScripts();
    expect(script.name).toBe('我的方案');
    // 标题和说明不能混进代码里（否则运行时是语法错误）
    expect(script.code).toBe('function onDay(s) { return { buy: [] } }');
  });

  it('keeps the prose when the app updates a hand-written file', async () => {
    const { store, dir } = await freshModules();
    writeFileSync(
      join(dir, '带散文.md'),
      '# 我的方案\n\n思路说明。\n\n```js\nfunction onDay(s) { return { buy: [] } }\n```\n',
      'utf8'
    );

    const [script] = store.listStrategyScripts();
    store.updateStrategyScript(script.id, { name: '改过的名字', code: 'function onDay(s) { return {} }' });

    const raw = readFileSync(join(dir, '带散文.md'), 'utf8');
    expect(raw).toContain('# 我的方案');
    expect(raw).toContain('思路说明。');
    expect(raw).toContain('title: 改过的名字');
    expect(raw).toContain('function onDay(s) { return {} }');
    expect(raw).not.toContain('return { buy: [] }');
  });

  it('never clobbers knowledge-base frontmatter (title / description / tags / source)', async () => {
    const { store, dir } = await freshModules();
    writeFileSync(
      join(dir, '知识库页.md'),
      '---\ntitle: "旧笔记方案"\ndescription: "从 logseq 迁来"\ntags: [trading]\nsource: Knowledge1/pages/x.md\n---\n\n```js\nCODE\n```\n',
      'utf8'
    );

    const [script] = store.listStrategyScripts();
    // `title` 当名字用；`source`（知识库的迁来路径）不能当成 origin=manual
    expect(script.name).toBe('旧笔记方案');
    expect(script.source).toBe('manual');

    store.updateStrategyScript(script.id, { code: 'CODE2' });
    const raw = readFileSync(join(dir, '知识库页.md'), 'utf8');
    expect(raw).toContain('title: "旧笔记方案"');
    expect(raw).toContain('description: "从 logseq 迁来"');
    expect(raw).toContain('tags: [trading]');
    expect(raw).toContain('source: Knowledge1/pages/x.md');
    expect(raw).toContain('origin: manual');
    expect(raw).toContain('CODE2');
  });

  it('accepts any fence flavour: info string 带参数、波浪线、无语言', async () => {
    const { store, dir } = await freshModules();
    writeFileSync(join(dir, 'a.md'), '```js title="示例"\nCODE_A\n```\n', 'utf8');
    writeFileSync(join(dir, 'b.md'), '~~~js\nCODE_B\n~~~\n', 'utf8');
    writeFileSync(join(dir, 'c.md'), '```\nCODE_C\n```\n', 'utf8');

    const code = Object.fromEntries(store.listStrategyScripts().map((s) => [s.name, s.code]));
    expect(code.a).toBe('CODE_A');
    expect(code.b).toBe('CODE_B');
    expect(code.c).toBe('CODE_C');
  });

  it('moves deletes to .trash and drops the run metadata', async () => {
    const { store, dir } = await freshModules();
    const created = store.createStrategyScript({ name: '临时', code: 'c' });
    store.recordScriptRun(created.id, { ok: 1 });

    store.deleteStrategyScript(created.id);
    expect(store.listStrategyScripts()).toHaveLength(0);
    expect(readdirSync(join(dir, '.trash'))).toHaveLength(1);
  });

  it('ignores `_` templates and `.` hidden files', async () => {
    const { store, dir } = await freshModules();
    store.createStrategyScript({ name: '真方案', code: 'CODE' });
    writeFileSync(join(dir, '_模板.md'), '---\ntitle: 模板\n---\n\n```js\nTEMPLATE\n```\n', 'utf8');
    writeFileSync(join(dir, '.hidden.md'), '```js\nHIDDEN\n```\n', 'utf8');

    expect(store.listStrategyScripts().map((s) => s.name)).toEqual(['真方案']);
  });

  it('is empty and read-only until a folder is configured', async () => {
    const { store } = await freshModules();
    delete process.env.GOFUND_SCRIPT_DIR;

    expect(store.isScriptDirConfigured()).toBe(false);
    expect(store.listStrategyScripts()).toEqual([]);
    expect(() => store.createStrategyScript({ name: 'x', code: 'y' })).toThrow(/文件夹未配置/);
  });
});
