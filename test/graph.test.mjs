import assert from 'node:assert/strict';
import test from 'node:test';
import { explorer, load, shop, write } from './helpers.mjs';

test('follows a page to the component, the request, the route and the model', async (t) => {
  const { ask } = await explorer(t, shop(t));
  const answer = await ask('/orders');
  assert.match(answer, /OrdersPage {2}app\/orders\/page\.tsx/);
  assert.match(answer, /renders <OrderList> on line 4/);
  assert.match(answer, /requests GET \/api\/orders on line 10/);
  assert.match(answer, /reads Order\.find\(\) on line 7/);
});

test('a plain question finds the route that does it, down to the write', async (t) => {
  const { ask } = await explorer(t, shop(t));
  const answer = await ask('how does an order get saved?');
  assert.match(answer, /POST \/api\/orders[^\n]*\n\s+-> calls placeOrder[^\n]*\n\s+-> writes Order\.create\(\)/);
});

test('says what depends on a function, and which tests mention it', async (t) => {
  const { ask } = await explorer(t, shop(t));
  const answer = await ask('orderTotal');
  assert.match(answer, /lib\/orders\.ts: placeOrder line 7/);
  assert.match(answer, /Reached from 1 page or route: POST \/api\/orders/);
  assert.match(answer, /Tests that mention it: tests\/totals\.test\.ts/);
});

test('a request with an id in it reaches the [id] route', async (t) => {
  const { ask } = await explorer(t, shop(t));
  assert.match(await ask('PATCH /api/orders/:id'), /OrderList > finish line 14, requests it/);
});

test('an Express handler is a route', async (t) => {
  const { ask } = await explorer(t, shop(t));
  assert.match(await ask('GET /customers'), /GET \/customers[^\n]*\n\s+-> reads Customer\.find\(\)/);
});

test('a handler handed over through a condition still counts as used', async (t) => {
  const { ask } = await explorer(t, shop(t));
  assert.doesNotMatch(await ask('OrderList finish'), /Nothing found/);
});

test('a local variable is not taken for a function of the same name elsewhere', async (t) => {
  const root = shop(t);
  write(root, 'lib/labels.ts', 'export function trim(s: string) { return s; }\nexport function label(x: unknown) { return String(x).trim(); }\n');
  write(root, 'lib/other.ts', 'export function shout(orderTotal: () => number) { return orderTotal(); }\n');
  const { graph } = await explorer(t, root);
  const callers = (name) => graph.dependents(graph.nodes.find((n) => n.label === name)).filter((d) => d.depth === 1).map((d) => d.node.label);
  assert.deepEqual(callers('trim'), []);
  assert.deepEqual(callers('orderTotal'), ['placeOrder']);
});

test('says so when nothing matches', async (t) => {
  const { ask } = await explorer(t, shop(t));
  assert.match(await ask('xyzzyFrobnicate'), /Nothing in the code matches "xyzzyFrobnicate"/);
});

test('singular', async () => {
  const { singular } = await load('utils/words.js');
  assert.deepEqual(['orders', 'categories', 'boxes', 'address', 'item'].map(singular), ['order', 'category', 'box', 'address', 'item']);
});

test('finds every use of a name, however it was imported, and no look-alike', async (t) => {
  const root = shop(t);
  write(root, 'lib/barrel.ts', 'export * from "./totals";\nexport { orderTotal as sum } from "./totals";\n');
  write(root, 'lib/a.ts', 'import { orderTotal as add } from "./barrel";\nexport const a = add([]);\n');
  write(root, 'lib/b.ts', 'import * as totals from "./totals";\nexport const b = totals.orderTotal([]);\n');
  write(root, 'lib/c.ts', 'import { orderTotal } from "./totals";\nexport const c = (orderTotal: number) => orderTotal + 1;\nexport const d = { orderTotal };\n');
  write(root, 'lib/e.ts', '// orderTotal is mentioned here only\nexport const orderTotals = 1;\n');
  const { Symbols } = await load('graph/symbols.js');
  const { graph } = await explorer(t, root);
  const symbols = new Symbols(graph);
  assert.deepEqual([...await symbols.uses('orderTotal')].sort(), [
    'lib/a.ts:1', 'lib/a.ts:2', 'lib/b.ts:2', 'lib/barrel.ts:2', 'lib/c.ts:1', 'lib/c.ts:3', 'lib/orders.ts:2', 'lib/orders.ts:7',
  ]);
  const text = await symbols.references('orderTotal');
  assert.match(text, /\[DEF\] lib\/totals\.ts:1 \(function\)/);
  assert.match(text, /also in 1 file where it isn't this one.*lib\/e\.ts/);
  assert.equal(await symbols.references('save'), null, 'a method is not for the map');
});

test('finds a definition by part of its name, best match first', async (t) => {
  const { Symbols } = await load('graph/symbols.js');
  const { graph } = await explorer(t, shop(t));
  const symbols = new Symbols(graph);
  assert.match((await symbols.find('ordertotal', 5))[0], /^function orderTotal — lib\/totals\.ts:1$/);
  assert.match((await symbols.find('Order', 5))[0], /Order — (lib\/models\/Order|types\/index)\.ts/);
});

test('the map lists exports, and only folders when there is too much', async (t) => {
  const { Symbols } = await load('graph/symbols.js');
  const { graph } = await explorer(t, shop(t));
  const symbols = new Symbols(graph);
  assert.match(await symbols.map(), /lib\/\n(.*\n)*? {2}totals\.ts: orderTotal/);
  assert.match(await symbols.map(undefined, 200), /lib\/models\/? \(2\)|lib\/ \(\d+\)/);
  assert.match(await symbols.map('components'), /^2 source files in components/);
});
