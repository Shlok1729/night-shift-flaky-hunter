import assert from 'node:assert/strict';
import test from 'node:test';

function shouldFail(seedText = '0') {
  const seed = Number(seedText);
  return Number.isFinite(seed) && seed % 2 === 1;
}

test('randomly failing test', () => {
  if (shouldFail(process.env.FLAKY_SAMPLE_SEED)) {
    assert.equal(1, 2);
  }
  assert.ok(true);
});
