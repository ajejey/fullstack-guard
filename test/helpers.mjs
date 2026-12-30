import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** The compiled package. FSG_DIST lets a test run against another build. */
export const DIST = path.resolve(HERE, process.env.FSG_DIST ?? '../dist');
export const load = (file) => import(pathToFileURL(path.join(DIST, file)).href);

const cleanups = new WeakMap();
/** Runs when the test ends, last added first: a folder can't go while a database in it is open. */
export function after(t, fn) {
  if (!cleanups.has(t)) {
    const list = [];
    cleanups.set(t, list);
    t.after(async () => { for (const f of list.reverse()) await f(); });
  }
  cleanups.get(t).push(fn);
}

/** A copy of the sample app that a test may change, removed afterwards. */
export function shop(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fsg test ')));
  fs.cpSync(path.join(HERE, 'fixtures', 'shop'), dir, { recursive: true });
  after(t, () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  return dir;
}

export const write = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
export const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf-8');

/** The index of a project, filled. */
export async function indexed(t, root) {
  const { initDatabase } = await load('db/schema.js');
  const { DbQueries } = await load('db/queries.js');
  const { indexFiles } = await load('engine/index-files.js');
  const { walkSource } = await load('utils/source-dirs.js');
  const db = initDatabase({ projectRoot: root });
  after(t, () => { try { db.close(); } catch { /* closed by the test */ } });
  const queries = new DbQueries(db);
  await indexFiles(root, queries, walkSource(root).files.map((f) => f.rel));
  return { db, queries };
}

/** Asks the lookup, without a server. */
export async function explorer(t, root) {
  const { CodeGraph } = await load('graph/code-graph.js');
  const { FieldTracer } = await load('graph/field-reads.js');
  const { Explorer } = await load('graph/explore.js');
  const { queries } = await indexed(t, root);
  const graph = new CodeGraph(root);
  await graph.refresh();
  const tracer = new FieldTracer(graph, (n) => queries.getModel(n));
  return { graph, tracer, queries, ask: (q) => new Explorer(graph, queries, tracer).answer(q) };
}

/** The real server, talked to the way an AI tool does. */
export async function server(t, root, env = {}) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(DIST, 'server.js')], env: { ...process.env, PROJECT_ROOT: root, ...env }, stderr: 'pipe' });
  const log = [];
  transport.stderr.on('data', (d) => log.push(String(d)));
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(transport);
  after(t, () => client.close());
  const call = async (name, args = {}) => (await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 })).content.map((c) => c.text).join('\n');
  return { client, call, log: () => log.join('') };
}

export async function until(check, what, ms = 20_000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { if (await check()) return; } catch (err) { last = err; }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`waited ${ms} ms for: ${what}${last ? ` (${last.message})` : ''}`);
}
