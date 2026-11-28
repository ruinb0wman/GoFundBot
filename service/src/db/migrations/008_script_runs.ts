import type { DatabaseSync } from 'node:sqlite';
import type { Migration } from './types.js';

/**
 * 回测方案的「上次运行」元数据（迁移时 `strategy_scripts` 表还是它的真源）。
 *
 * 方案本身（name/code）现在落在 markdown 文件夹（见 `services/scriptStore.ts`），
 * 但运行结果属于易变状态：写进 frontmatter 会让每次回测都脏一次 git diff，
 * 所以单独放这张表，按 `script_id` 对应文件 frontmatter 里的 `id`。
 */
export const migration008: Migration = {
  version: 8,
  name: 'strategy_script_runs',
  up(db: DatabaseSync): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS strategy_script_runs (
        script_id   INTEGER PRIMARY KEY,
        last_run_at INTEGER,
        last_summary TEXT
      );
    `);
  },
};
