const test = require('node:test');
const assert = require('node:assert');
const { classify } = require('../utils/classifier');

test('"first" and "confirm" are not FIR', () => {
  const r = classify('This is the first time, please confirm');
  assert.equal(r.category, null);
  assert.equal(r.urgent, false);
});
test('arrest is urgent and criminal', () => {
  const r = classify('police arrested my brother');
  assert.equal(r.category, 'criminal');
  assert.equal(r.urgent, true);
});
test('bounced cheque is money', () => assert.equal(classify('my cheque bounced').category, 'money'));
