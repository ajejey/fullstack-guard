import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { after, DIST, indexed, load, read, server, shop, until, write } from './helpers.mjs';

test('reads only what changed since last time', async (t) => {
  const root = shop(t);
  const { queries } = await indexed(t, root);
  const { findStale } = await load('engine/freshness.js');
  assert.deepEqual(findStale(root, queries).stale, []);
  write(root, 'lib/totals.ts', read(root, 'lib/totals.ts') + '\nexport const VAT = 0.2;\n');
  assert.deepEqual(findStale(root, queries).stale, ['lib/totals.ts']);
});

test('indexes Next.js Pages Router API routes', async (t) => {
  const { queries } = await indexed(t, shop(t));
  const routes = queries.getAllRoutes().filter((route) => route.filePath.includes('pages/api/orders/[id].ts'));
  assert.deepEqual(routes.map((route) => [route.method, route.path]), [
    ['GET', '/orders/:id'],
    ['POST', '/orders/:id'],
  ]);
  const post = routes.find((route) => route.method === 'POST');
  assert.ok(post.inputFields.some((field) => field.name === 'giftNote' && field.source === 'body'));
  assert.equal(post.linkedModel, 'Order');
});

test('a new version of the index layout is rebuilt; the change log stays', async (t) => {
  const root = shop(t);
  const { initDatabase, INDEX_VERSION } = await load('db/schema.js');
  const { db, queries } = await indexed(t, root);
  queries.createSession('s1');
  db.exec("INSERT INTO change_log (timestamp, session_id, file_path, change_type) VALUES ('2026-01-01T00:00:00Z', 's1', 'a.ts', 'modified')");
  db.pragma(`user_version = ${INDEX_VERSION - 1}`);
  db.close();
  const again = initDatabase({ projectRoot: root });
  after(t, () => again.close());
  assert.equal(again.prepare('SELECT COUNT(*) n FROM models').get().n, 0);
  assert.equal(again.prepare('SELECT COUNT(*) n FROM change_log').get().n, 1);
});

test('a failed write leaves nothing half done', async (t) => {
  const { db } = await indexed(t, shop(t));
  const count = () => db.prepare('SELECT COUNT(*) n FROM models').get().n;
  const before = count();
  assert.throws(() => db.transaction(() => { db.exec('DELETE FROM models'); throw new Error('stop'); }), /stop/);
  assert.equal(count(), before);
  db.transaction(() => {
    assert.throws(() => db.transaction(() => { db.exec('DELETE FROM models'); throw new Error('inner'); }), /inner/);
  });
  assert.equal(count(), before);
});

test('one process at a time holds a claim; a dead one loses it', async (t) => {
  const { db, queries } = await indexed(t, shop(t));
  assert.equal(queries.claim('k', 'v', 60_000, () => true), true);
  db.exec("UPDATE claims SET pid = 999999 WHERE key = 'k'");
  assert.equal(queries.claim('k', 'v', 60_000, () => true), false);
  assert.equal(queries.claim('k', 'v', 60_000, () => false), true);
});

test('the server answers over MCP and follows changes to files', async (t) => {
  const root = shop(t);
  const { client, call } = await server(t, root);
  const names = (await client.listTools()).tools.map((x) => x.name);
  for (const n of ['explore', 'describe_model', 'check_contracts', 'find_symbol']) assert.ok(names.includes(n), n);
  assert.match(await call('explore', { question: 'POST /api/orders' }), /writes Order\.create\(\)/);

  const file = 'lib/models/Order.ts';
  write(root, file, read(root, file).replace('  giftNote: { type: String },', '  giftNote: { type: String },\n  courier: { type: String },'));
  await until(async () => /courier: String/.test(await call('describe_model', { model: 'Order' })), 'the new field');

  write(root, 'lib/models/Coupon.ts', 'import mongoose, { Schema } from "mongoose";\nexport default mongoose.model("Coupon", new Schema({ code: { type: String } }));\n');
  await until(async () => /code: String/.test(await call('describe_model', { model: 'Coupon' })), 'the new model');
  fs.rmSync(path.join(root, 'lib/models/Coupon.ts'));
  await until(async () => /not found/i.test(await call('describe_model', { model: 'Coupon' })), 'the deleted model gone');
});

test('two servers starting together read each file once', async (t) => {
  const root = shop(t);
  const [a, b] = await Promise.all([server(t, root), server(t, root)]);
  const [x, y] = await Promise.all([a.call('describe_model', { model: 'Order' }), b.call('describe_model', { model: 'Order' })]);
  assert.match(x, /giftNote/);
  assert.match(y, /giftNote/);
  await until(() => /index ready/.test(a.log()) && /index ready/.test(b.log()), 'both ready');
  const counts = [a, b].map((s) => Number(s.log().match(/index ready, (\d+) of/)[1]));
  const files = Number(a.log().match(/of (\d+) files/)[1]);
  assert.equal(counts[0] + counts[1], files, a.log() + b.log());
});

test('a session whose turn comes just after another finished reads nothing again', async (t) => {
  const root = shop(t);
  const { queries } = await indexed(t, root);
  const { IndexKeeper } = await load('engine/index-keeper.js');
  const changed = read(root, 'lib/totals.ts') + '\nexport const VAT = 0.2;\n';
  write(root, 'lib/totals.ts', changed);
  const { hashSource } = await load('morph/hash.js');
  const claim = queries.claim.bind(queries);
  queries.claim = (...args) => {
    // The other session finishes here: after this one made its list, before it gets the turn.
    const { size, mtimeMs } = fs.statSync(path.join(root, 'lib/totals.ts'));
    queries.db.prepare('UPDATE file_index SET content_hash = ? WHERE file_path = ?').run(hashSource(Buffer.from(changed)), 'lib/totals.ts');
    queries.touchFileStamp('lib/totals.ts', mtimeMs, size);
    return claim(...args);
  };
  const asked = [];
  await new IndexKeeper(root, queries, { index: async (files) => { asked.push(...files); } }, 's').catchUp();
  assert.deepEqual(asked, []);
});

test('type questions work in a project without TypeScript of its own', async (t) => {
  const { call } = await server(t, shop(t));
  assert.match(await call('type_info', { symbolName: 'orderTotal' }), /quantity: number/);
  assert.match(await call('find_symbol_references', { symbolName: 'orderTotal' }), /lib\/orders\.ts \(2\)/);
});

test('sessions that create the index at the same moment all get it', async (t) => {
  const root = shop(t);
  const code = `const { initDatabase } = await import(${JSON.stringify(pathToFileURL(path.join(DIST, 'db/schema.js')).href)});
    while (Date.now() < +process.argv[1]);
    initDatabase({ projectRoot: process.argv[2] }).close();`;
  for (let round = 0; round < 4; round++) {
    const dir = path.join(root, `round ${round}`);
    const at = String(Date.now() + 700);
    const ends = await Promise.all(Array.from({ length: 5 }, () => new Promise((done) => {
      execFile(process.execPath, ['--input-type=module', '-e', code, at, dir], (err, _out, stderr) => done(err ? stderr : ''));
    })));
    assert.deepEqual(ends, ['', '', '', '', '']);
  }
});
