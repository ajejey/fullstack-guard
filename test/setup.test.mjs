import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { after, DIST, indexed, load, read, shop, write } from './helpers.mjs';

const cli = (root, ...args) => spawnSync(process.execPath, [path.join(DIST, 'server.js'), ...args], { cwd: root, encoding: 'utf-8', env: { ...process.env, PROJECT_ROOT: '' } });
const pretendInstalled = (root) => write(root, 'node_modules/fullstack-guard/dist/server.js', '');

test('init writes files a team can share, and twice is the same as once', (t) => {
  const root = shop(t);
  pretendInstalled(root);
  const first = cli(root, 'init');
  assert.equal(first.status, 0, first.stderr);
  const files = ['.mcp.json', '.claude/settings.json', 'CLAUDE.md', '.gitignore'];
  const before = files.map((f) => read(root, f));
  for (const text of before) assert.ok(!text.includes(root) && !text.includes(root.replaceAll('\\', '/')), 'no path of this computer');
  const hooks = JSON.parse(before[1]).hooks;
  assert.deepEqual(Object.keys(hooks), ['UserPromptSubmit', 'PostToolUse', 'SessionStart']);
  assert.equal(hooks.SessionStart[0].matcher, 'compact');
  cli(root, 'init');
  assert.deepEqual(files.map((f) => read(root, f)), before);
});

test('init keeps what is there and leaves a file it cannot read alone', (t) => {
  const root = shop(t);
  pretendInstalled(root);
  write(root, '.mcp.json', '{ "mcpServers": { "other": { "command": "x" } } }');
  write(root, '.claude/settings.json', '{\n  // my notes\n  "model": "opus"\n}\n');
  write(root, 'CLAUDE.md', '# My rules\n');
  const out = cli(root, 'init').stdout;
  assert.deepEqual(Object.keys(JSON.parse(read(root, '.mcp.json')).mcpServers), ['other', 'fullstack-guard']);
  assert.match(read(root, '.claude/settings.json'), /my notes/);
  assert.match(out, /settings\.json: isn't plain JSON/);
  assert.match(read(root, 'CLAUDE.md'), /^# My rules\n\n## Fullstack Guard/);
});

test('init without the package installed uses npx and adds no broken hooks', (t) => {
  const root = shop(t);
  cli(root, 'init');
  assert.equal(JSON.parse(read(root, '.mcp.json')).mcpServers['fullstack-guard'].command, 'npx');
  assert.ok(!fs.existsSync(path.join(root, '.claude/settings.json')));
});

test('init says which parts of a project it does not read', async (t) => {
  const root = shop(t);
  write(root, 'package.json', '{ "dependencies": { "@prisma/client": "1", "react": "1" } }');
  assert.match(cli(root, 'init').stdout, /Not read yet: Prisma/);
});

test('check passes, then fails when a field is added that validation misses', (t) => {
  const root = shop(t);
  assert.equal(cli(root, 'check', '--update-baseline').status, 0);
  const same = cli(root, 'check');
  assert.equal(same.status, 0, same.stdout + same.stderr);
  const file = 'lib/models/Order.ts';
  write(root, file, read(root, file).replace('  giftNote: { type: String },', '  giftNote: { type: String },\n  courier: { type: String },'));
  const after = cli(root, 'check');
  assert.equal(after.status, 1, after.stdout + after.stderr);
  assert.match(after.stdout + after.stderr, /courier/);
});

const hook = (root, script, input) => execFileSync(process.execPath, [path.join(DIST, 'init', script)], { cwd: root, input: JSON.stringify(input), encoding: 'utf-8' });

test('the prompt hook names what the prompt names, and nothing it only resembles', async (t) => {
  const root = shop(t);
  write(root, 'components/A.tsx', 'export function A() { return <p>a</p>; }\n');
  const { db } = await indexed(t, root);
  db.close();
  assert.match(hook(root, 'prompt-hook.js', { prompt: 'add a gift field to the order model' }), /Order \(lib\/models\/Order\.ts\)/);
  const plain = hook(root, 'prompt-hook.js', { prompt: 'A quick one: in order to ship, is the page fast?' });
  assert.doesNotMatch(plain, /Relevant (models|components)/);
});

test('the edit hook speaks up for a schema change and stays quiet for a comment', async (t) => {
  const root = shop(t);
  const { db } = await indexed(t, root);
  db.close();
  const edit = (old_string, new_string) => hook(root, 'postedit-hook.js', { tool_name: 'Edit', tool_input: { file_path: path.join(root, 'lib/models/Order.ts'), old_string, new_string } });
  assert.equal(edit('// a', '// b'), '');
  assert.match(edit('  giftNote: { type: String },', '  giftNote: { type: String, required: true },'), /You edited model/);
});

test('undefined and booleans are stored, not refused', async (t) => {
  const { Database } = await load('db/sqlite.js');
  const db = new Database(':memory:');
  after(t, () => db.close());
  db.exec('CREATE TABLE x (a, b)');
  db.prepare('INSERT INTO x VALUES (?, ?)').run(undefined, true);
  assert.deepEqual({ ...db.prepare('SELECT * FROM x').get() }, { a: null, b: 1 });
});
