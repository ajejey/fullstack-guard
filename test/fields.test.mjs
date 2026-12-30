import assert from 'node:assert/strict';
import test from 'node:test';
import { explorer, indexed, load, server, shop, write } from './helpers.mjs';

test('finds a field read inside a loop inside a loop, whatever the variable is called', async (t) => {
  const { ask } = await explorer(t, shop(t));
  assert.match(await ask('OrderItem.sizeId'), /components\/OrderList\.tsx: 17/);
});

test('does not count a field of the same name on something else', async (t) => {
  const root = shop(t);
  write(root, 'lib/parcel.ts', 'interface Parcel { total: number }\nexport function weigh(parcel: Parcel) { return parcel.total; }\n');
  const { tracer, queries } = await explorer(t, root);
  const fields = queries.getModel('Order').fields.map((f) => f.name);
  const found = tracer.trace('Order', 'total', new Set(['types/index.ts#Order', 'lib/models/Order.ts#IOrder']), fields).reads;
  assert.ok(found.some((r) => r.file === 'components/OrderCard.tsx'), 'the real read is there');
  assert.ok(!found.some((r) => r.file === 'lib/parcel.ts' && r.sure), 'the parcel is not claimed as certain');
});

test('Mongoose models, sub-documents included, with types and required', async (t) => {
  const { queries } = await indexed(t, shop(t));
  assert.deepEqual(queries.getAllModels().map((m) => m.name).sort(), ['Customer', 'Order', 'OrderItem']);
  const quantity = queries.getModel('OrderItem').fields.find((f) => f.name === 'quantity');
  assert.equal(quantity.type, 'Number');
  assert.equal(quantity.required, true);
});

test('a gap is a field one layer misses, not a layer the model never had', async (t) => {
  const root = shop(t);
  const { queries } = await indexed(t, root);
  const { checkContractsForModel, missingLayers } = await load('analyzer/contract-checker.js');
  assert.deepEqual(checkContractsForModel('OrderItem', queries).map((g) => g.fieldName), [], 'orderSchema.items covers every item field');
  assert.deepEqual(checkContractsForModel('Customer', queries), []);
  assert.deepEqual(missingLayers('Customer', queries), ['a validation schema', 'a TypeScript type']);
  assert.match(checkContractsForModel('Order', queries).find((g) => g.fieldName === 'giftNote').gapDetails, /validation/);
});

test('a component that maps over a list uses the fields of what is in it', async (t) => {
  const { queries } = await indexed(t, shop(t));
  const used = queries.getAllComponents().find((c) => c.name === 'OrderList').usedFields.map((f) => `${f.model}.${f.field}`);
  for (const f of ['Order.number', 'Order.status', 'OrderItem.sizeId']) assert.ok(used.includes(f), used.join(', '));
});

test('impact_of_change names the lines that use a field being renamed', async (t) => {
  const { call } = await server(t, shop(t));
  const answer = await call('impact_of_change', { model: 'OrderItem', change: 'rename sizeId to variantId' });
  assert.match(answer, /components\/OrderList\.tsx: 17/);
  assert.match(answer, /Validation: orderSchema\.items/);
  assert.doesNotMatch(answer, /display new field/);
  assert.match(await call('impact_of_change', { model: 'Order', change: 'added courier: String' }), /types\/index\.ts/);
});
