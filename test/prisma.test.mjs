import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { explorer, indexed, load, server, shop, until, write } from './helpers.mjs';

const schema = `// model Fake {
 // id Int
 // }
datasource db {
  provider = "postgresql"
  url = env("DATABASE_URL")
}
enum State {
  PENDING
}
/// Local demo
model Invoice {
  id Int @id @default(autoincrement())
  note String?
  tags String[]
  state State
  escaped String @default("brace } and // not a comment")
  /// line doc
  customer Customer?
  @@index([state])
}
model Receipt {
  id String @id
}
`;

test('Prisma models and fields are indexed from their schema, with exact declaration lines', async (t) => {
  const root = shop(t);
  write(root, 'prisma/schema.prisma', schema);
  const { queries, ask, graph } = await explorer(t, root);
  const invoice = queries.getModel('Invoice');
  assert.equal(invoice.framework, 'prisma');
  assert.equal(invoice.filePath, 'prisma/schema.prisma');
  assert.equal(invoice.lineNumber, 12);
  assert.deepEqual(invoice.fields.map(({name,type,required,isArray}) => [name,type,required,isArray]), [
    ['id','Int',true,false], ['note','String',false,false], ['tags','String',true,true],
    ['state','State',true,false], ['escaped','String',true,false], ['customer','Customer',false,false],
  ]);
  assert.equal(queries.getModel('Receipt').fields[0].name, 'id');
  assert.equal(queries.getModel('Fake'), undefined);
  assert.equal(graph.files.has('prisma/schema.prisma'), false, 'not TypeScript');
  assert.match(await ask('Invoice.note'), /Schema: String\s+\(prisma\/schema\.prisma\)/);
  assert.match(await ask('Invoice'), /MODEL Invoice.*prisma\/schema\.prisma/);
});

test('Prisma field changes are refreshed and deleted schema rows vanish', async (t) => {
  const root = shop(t);
  write(root, 'prisma/schema.prisma', schema);
  const { queries } = await indexed(t, root);
  const { findStale } = await load('engine/freshness.js');
  const { indexFiles } = await load('engine/index-files.js');
  assert.deepEqual(findStale(root, queries).stale, []);
  write(root, 'prisma/schema.prisma', schema.replace('note String?', 'memo String'));
  const stale = findStale(root, queries).stale;
  assert.deepEqual(stale, ['prisma/schema.prisma']);
  await indexFiles(root, queries, stale);
  assert.ok(queries.getModel('Invoice').fields.some(f => f.name === 'memo'));
  assert.ok(!queries.getModel('Invoice').fields.some(f => f.name === 'note'));
  fs.unlinkSync(path.join(root, 'prisma/schema.prisma'));
  findStale(root, queries);
  assert.equal(queries.getModel('Invoice'), undefined);
  assert.equal(queries.getModel('Receipt'), undefined);
  assert.ok(queries.getModel('Order'), 'unrelated Mongoose data stays');
});

test('the MCP server describes Prisma fields without claiming call edges', async (t) => {
  const root = shop(t);
  write(root, 'schema.prisma', schema);
  const { call } = await server(t, root);
  const answer = await call('describe_model', { model: 'Invoice' });
  assert.match(answer, /Invoice \(schema\.prisma\)/);
  assert.match(answer, /tags: String\[\]/);
  assert.match(answer, /Prisma schema fields only/);
  assert.match(await call('explore', { question: 'Invoice.note' }), /FIELD Invoice\.note/);
  write(root, 'schema.prisma', schema.replace('note String?', 'memo String'));
  await until(async () => /memo: String/.test(await call('describe_model', { model: 'Invoice' })), 'changed Prisma field');
});

test('a schema folder alone preserves the root walk and init reports partial Prisma support', async (t) => {
  const root = shop(t);
  const empty = path.join(root, 'prisma-only');
  fs.mkdirSync(empty);
  write(empty, 'prisma/schema.prisma', schema);
  write(empty, 'unusual/entry.ts', 'export const flag = true;');
  write(empty, 'tests/fixture.prisma', schema);
  write(empty, 'package.json', '{"dependencies":{"@prisma/client":"1","prisma":"1"}}');
  const { walkSource } = await load('utils/source-dirs.js');
  assert.deepEqual(walkSource(empty).files.map(f => f.rel).sort(), ['prisma/schema.prisma', 'unusual/entry.ts']);
  const { detectStack } = await load('init/detect-stack.js');
  assert.deepEqual(detectStack(empty), { read: ['Prisma schema fields'], notRead: [] });
});

test('Prisma parsing ignores comments, string braces and continued attributes, preserving line numbers', async () => {
  const { extractPrismaModels } = await load('morph/extractors/prisma.js');
  const text = [
    '/* model Ghost {', 'id Int', '} */',
    'model Demo {', '  id Int @id', '  note String @default(',
    String.raw`    "model Bad { // \"quoted\" }"`,
    '  )', '  names String[] // trailing', '  @@index([note])', '}',
    'enum Test {', '  A', '}',
  ].join('\r\n');
  const models = extractPrismaModels(text);
  assert.equal(models.length, 1);
  assert.equal(models[0].lineNumber, 4);
  assert.deepEqual(models[0].fields.map(f => f.name), ['id','note','names']);
  assert.throws(() => extractPrismaModels('model Missing {\n id Int'), /Unclosed Prisma model/);
});
