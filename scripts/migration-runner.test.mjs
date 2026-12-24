import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { applyMigrations, runMigrations, splitSql } from './migration-runner.mjs';
const repoDir = fileURLToPath(new URL('../', import.meta.url));
function adapter(db, fail) {
  return { repoDir, log() {}, query: async (sql) => db.prepare(sql).all(), execute: async (sql) => {
    db.exec('BEGIN');
    try { for (const statement of splitSql(sql)) { if (fail?.(statement)) throw new Error('injected failure'); db.exec(statement); } db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  } };
}

const uploadProgress = '├ Checking if file needs uploading\n│\n├ Uploading SQL file\n│\n╰ Upload complete\n';

for (const prefix of ['', uploadProgress]) {
  for (const arrayResult of [true, false]) {
    test(`Wrangler adapter applies migrations with ${prefix ? 'progress-prefixed' : 'plain'} ${arrayResult ? 'array' : 'object'} JSON`, async (t) => {
      const db = new DatabaseSync(':memory:');
      t.after(() => db.close());
      const { query, execute } = adapter(db);
      let file;
      const runWrangler = async (args) => {
        let result;
        if (args.at(-2) === '--command') {
          result = { success: true, results: await query(args.at(-1)) };
          return JSON.stringify(arrayResult ? [result] : result);
        }
        assert.equal(args.at(-2), '--file');
        file = args.at(-1);
        await execute(readFileSync(file, 'utf8'));
        result = { success: true, results: [] };
        return prefix + '  ' + JSON.stringify(arrayResult ? [result] : result, null, 2) + '\n';
      };

      const options = { repoDir, runWrangler, remote: true, log() {} };
      await runMigrations(options);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ig_schema_migrations').get().n, 27);
      await runMigrations(options);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ig_schema_migrations').get().n, 27);
      assert.equal(existsSync(file), false);
    });
  }
}

for (const [name, output, expected] of [
  ['failed array result', '[{"success":true},{"success":false}]', /D1 returned an unsuccessful result/],
  ['failed object result', '{"success":false}', /D1 returned an unsuccessful result/],
  ['malformed JSON', '[{"success":true}', SyntaxError],
  ['missing JSON', '', SyntaxError],
]) {
  test(`Wrangler adapter rejects progress-prefixed ${name} without retrying writes`, async () => {
    let calls = 0;
    let file;
    await assert.rejects(runMigrations({
      repoDir, remote: true, log() {},
      runWrangler: async (args) => {
        calls++;
        assert.equal(args.at(-2), '--file');
        file = args.at(-1);
        return uploadProgress + output;
      },
    }), expected);
    assert.equal(calls, 1);
    assert.equal(existsSync(file), false);
  });
}

test('fresh install, second run, staff hashing and account ownership preservation', async () => {
  const db = new DatabaseSync(':memory:');
  await applyMigrations(adapter(db));
  for (const table of ['gate_clicks','integration_settings','line_harness_connections','media_posts','broadcast_recipients','webhook_events','rate_limit_buckets']) assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name=?").get(table));
  db.exec("INSERT INTO staff_members(id,name,api_key) VALUES ('uuid-staff','Staff','igh_TEST_ONLY'); INSERT INTO comment_rules(name,response_type,response_body,account_id) VALUES ('test','text','{}','account-a')");
  await applyMigrations(adapter(db));
  assert.match(db.prepare('SELECT api_key FROM staff_members').get().api_key, /^sha256:[a-f0-9]{64}$/);
  assert.equal(db.prepare('SELECT account_id FROM comment_rules').get().account_id, 'account-a');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ig_schema_migrations').get().n, 28);
  db.close();
});
test('completes a schema-only install so Settings queries can run', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('../packages/db/schema.sql', import.meta.url), 'utf8'));

  const settingsQuery = 'SELECT value FROM integration_settings WHERE key = ?';
  const connectionsQuery = 'SELECT * FROM line_harness_connections ORDER BY is_default DESC, created_at ASC';
  assert.throws(() => db.prepare(settingsQuery), /no such table: integration_settings/);
  assert.throws(() => db.prepare(connectionsQuery), /no such table: line_harness_connections/);

  await applyMigrations(adapter(db));
  assert.deepEqual(db.prepare(settingsQuery).all('test-setting'), []);
  assert.deepEqual(db.prepare(connectionsQuery).all(), []);
});

test('a failed file has no success marker and can resume without losing earlier migrations', async () => {
  const db = new DatabaseSync(':memory:');
  await assert.rejects(applyMigrations(adapter(db, (sql) => sql.includes('CREATE TABLE broadcast_runs'))), /0018_delivery_safety/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM ig_schema_migrations WHERE name LIKE '0018%'").get().n, 0);
  await applyMigrations(adapter(db));
  assert.ok(db.prepare("SELECT name FROM ig_schema_migrations WHERE name LIKE '0018%'").get());
  db.close();
});
test('applied-file drift stops rather than silently skipping a changed migration', async () => {
  const db = new DatabaseSync(':memory:');
  await applyMigrations(adapter(db));
  db.exec("UPDATE ig_schema_migrations SET sha256='wrong' WHERE name='0001_engagement_gates.sql'");
  await assert.rejects(applyMigrations(adapter(db)), /Applied migration changed/);
  db.close();
});
test('adopts an untracked partially upgraded DB without dropping staff metadata or account scope', async () => {
  const db = new DatabaseSync(':memory:');
  const schema = readFileSync(new URL('../packages/db/schema.sql', import.meta.url), 'utf8')
    .replace('  line_friend_uuid TEXT,\n', '').replace('CREATE INDEX IF NOT EXISTS idx_followers_line_friend_uuid ON followers(line_friend_uuid);', '');
  db.exec(schema);
  db.exec("ALTER TABLE staff_members ADD COLUMN email TEXT; ALTER TABLE staff_members ADD COLUMN updated_at TEXT; INSERT INTO staff_members(id,name,role,api_key,email,updated_at) VALUES(1,'Test','owner','test-only','owner@example.invalid','2026-01-01'); INSERT INTO comment_rules(name,response_type,response_body,account_id) VALUES('Keep','text','{}','account-a')");
  await applyMigrations(adapter(db));
  assert.equal(db.prepare('SELECT account_id FROM comment_rules').get().account_id, 'account-a');
  assert.deepEqual({ ...db.prepare('SELECT id,email,updated_at FROM staff_members').get() }, { id: '1', email: 'owner@example.invalid', updated_at: '2026-01-01' });
  await applyMigrations(adapter(db));
  db.close();
});
test('does not trust a completion ledger when the real schema has drifted', async () => {
  const db = new DatabaseSync(':memory:'); await applyMigrations(adapter(db));
  db.exec('ALTER TABLE followers DROP COLUMN profile_fetched_at');
  await assert.rejects(applyMigrations(adapter(db)), /Schema verification failed: followers.profile_fetched_at/);
  db.close();
});

for (const [sql, missing] of [
  ['ALTER TABLE line_harness_connections RENAME TO old_line_harness_connections', 'line_harness_connections.id'],
  ['ALTER TABLE comment_rules RENAME COLUMN account_id TO old_account_id', 'comment_rules.account_id'],
]) {
  test(`rejects a completed migration ledger when ${missing} is missing`, async (t) => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    await applyMigrations(adapter(db));
    db.exec(sql);

    await assert.rejects(applyMigrations(adapter(db)), {
      message: `Schema verification failed: ${missing} missing`,
    });
  });
}
test('adopts legacy repeat-delivery history without recreating the removed unique index', async () => {
  const db = new DatabaseSync(':memory:');
  await assert.rejects(applyMigrations(adapter(db, sql => sql.includes('CREATE TABLE broadcast_runs'))), /0018/);
  db.exec("DELETE FROM ig_schema_migrations; INSERT INTO followers(id,igsid) VALUES(1,'test-user'); INSERT INTO engagement_gates(id,name,trigger_type,initial_dm_text,follow_reminder_dm_text,reward_dm_text,allow_repeat) VALUES('g','Test','comment_on_post','Hi','Follow','Reward',1); INSERT INTO gate_deliveries(id,gate_id,follower_id,igsid) VALUES('one','g',1,'test-user'),('two','g',1,'test-user')");
  await applyMigrations(adapter(db));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM gate_deliveries').get().n, 2);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name='uq_gate_deliveries_gate_follower'").get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM ig_schema_migrations').get().n, 28);
  db.close();
});
