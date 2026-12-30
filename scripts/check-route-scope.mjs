// Assertions for analyzer/route-scope.ts (no test runner in this repo).
//
//   npm run build && node scripts/check-route-scope.mjs
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist');
const { routePathNamesModel, routeCarriesModel, isSecretField, fieldFamily } =
  await import(pathToFileURL(path.join(DIST, 'analyzer/route-scope.js')).href);

// A whole path segment must name the model.
assert.equal(routePathNamesModel('/api/user/questionnaire', 'User'), true);
assert.equal(routePathNamesModel('/api/email/unsubscribe-user', 'User'), false);
assert.equal(routePathNamesModel('/api/orders/[id]/pay-link', 'Order'), true);
assert.equal(routePathNamesModel('/api/standing-orders', 'Order'), false);
assert.equal(routePathNamesModel('/api/standing-orders', 'StandingOrder'), true);
assert.equal(routePathNamesModel('/api/inquiries/[id]', 'Inquiry'), true);

// Only routes carrying a real share of the model's fields count.
const user = Array.from({ length: 60 }, (_, i) => `f${i}`);
assert.equal(routeCarriesModel(['sent', 'opened', 'tier'], user, false), false);
assert.equal(routeCarriesModel(['f1', 'f2'], user, false), false);
assert.equal(routeCarriesModel(user.slice(0, 18), user, false), true);
assert.equal(routeCarriesModel(['x'], user, true), true);
assert.equal(routeCarriesModel(['a', 'b'], ['a', 'b', 'c', 'd'], false), true);
assert.equal(routeCarriesModel(['a'], ['a', 'b', 'c', 'd'], false), false);

// Secrets.
for (const f of ['password_hash', 'reset_token', 'reset_token_expires', 'square_access_token', 'approvalToken', 'apiKey', 'private_key', 'salt'])
  assert.equal(isSecretField(f), true, f);
for (const f of ['email', 'square_location_id', 'hashtag', 'tokenized', 'businessName', 'keyword'])
  assert.equal(isSecretField(f), false, f);

// Families.
const fields = ['email', 'square_access_token', 'square_merchant_id', 'square_location_id', 'square_location_chosen_at', 'google_id'];
assert.deepEqual(fieldFamily('square_location_chosen_at', fields), ['square_access_token', 'square_merchant_id', 'square_location_id']);
assert.deepEqual(fieldFamily('google_id', fields), []);
assert.deepEqual(fieldFamily('email', fields), []);

console.log('route-scope: all assertions passed');
