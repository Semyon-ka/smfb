import test from 'node:test';
import assert from 'node:assert/strict';
import { fixtures } from './fixtures.mjs';
test('fixtures are deterministic, synthetic and isolated', () => {
  const a = fixtures(), b = fixtures();
  assert.deepEqual(a, b);
  assert.equal(a.tenants.length, 2);
  a.lots[0].roses = 0;
  assert.equal(b.lots[0].roses, 10);
  assert.equal(b.customer.phone, null);
  const c = b.cash;
  assert.equal(BigInt(c.opening) + BigInt(c.received) - BigInt(c.expense) - BigInt(c.refund) - BigInt(c.salaryPaid), BigInt(c.expected));
});
