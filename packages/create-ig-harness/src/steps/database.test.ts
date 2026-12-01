import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { wrangler } from '../lib/wrangler.js';
import { createDatabase } from './database.js';

vi.mock('../lib/wrangler.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/wrangler.js')>(),
  wrangler: vi.fn(),
}));

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

it('creates a fresh database with LINE connections and account-scoped comment rules', async () => {
  const db = new DatabaseSync(':memory:');
  const repoDir = fileURLToPath(new URL('../../../../', import.meta.url));
  const wranglerMock = vi.mocked(wrangler);

  wranglerMock.mockImplementation(async (args) => {
    if (args[0] === 'd1' && args[1] === 'create') {
      return 'database_id = "test-database-id"';
    }

    expect(args.slice(0, 4)).toEqual(['d1', 'execute', 'test-db', '--remote']);
    const sql = args.at(-1)!;
    if (args.at(-2) === '--command') {
      return JSON.stringify([{ success: true, results: db.prepare(sql).all() }]);
    }

    expect(args.at(-2)).toBe('--file');
    const content = await readFile(sql, 'utf8');
    db.exec('BEGIN');
    try {
      db.exec(content);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return JSON.stringify([{ success: true }]);
  });

  try {
    await expect(createDatabase(repoDir, 'test-db')).resolves.toEqual({
      databaseId: 'test-database-id',
      databaseName: 'test-db',
    });
    expect(db.prepare('SELECT * FROM line_harness_connections ORDER BY is_default DESC, created_at ASC').all()).toEqual([]);
    expect(db.prepare('SELECT account_id FROM comment_rules').all()).toEqual([]);
  } finally {
    wranglerMock.mockReset();
    db.close();
  }
});
