import test from 'node:test';
import assert from 'node:assert/strict';
import { rublesToMinorUnits, parseMinorUnits, orderDiscount, roundRatio, pricedTotal, quantity, sqliteInteger } from '../src/contracts/values.mjs';

test('exact money and discount, postcard and delivery undiscounted', () => {
  assert.equal(rublesToMinorUnits('0.10') + rublesToMinorUnits('0.20'), 30n);
  assert.equal(pricedTotal(500000n, 5000n, 30000n, 10n), 485000n);
  assert.equal(roundRatio(5n, 50n, 100n), 3n);
  assert.equal(roundRatio(1n, 33n, 100n), 0n);
  assert.equal(rublesToMinorUnits('9007199254740993.01'), 900719925474099301n);
  assert.equal(rublesToMinorUnits('100'), 10000n);
  assert.equal(parseMinorUnits('100'), 100n);
  for (const discount of [0n, 5n, 10n, 15n, 20n]) assert.equal(orderDiscount(discount), discount);
  assert.throws(() => orderDiscount(7n));
  assert.throws(() => parseMinorUnits('1.50'));
  assert.throws(() => parseMinorUnits('9223372036854775808'));
});

test('invalid money, floating point inputs and integer overflow rejected', () => {
  for (const value of [0.1, '-1', '01', '1.001', '1e5', 'NaN', 'Infinity', '', '1,2']) assert.throws(() => rublesToMinorUnits(value));
  assert.throws(() => pricedTotal(1n, 0n, 0n, 101n));
  assert.throws(() => roundRatio(1n, 1n, 0n));
  assert.throws(() => sqliteInteger(9223372036854775808n));
  assert.equal(sqliteInteger(9223372036854775807n), 9223372036854775807n);
  assert.deepEqual(quantity('25'), { units: 25n, scale: 1n });
  assert.deepEqual(quantity('1500', 1000n), { units: 1500n, scale: 1000n });
  assert.throws(() => quantity('1.5'));
});
