import assert from 'node:assert/strict'
import test from 'node:test'
import { formatTokenCount } from './tokenCount.ts'

test('用 K 和 M 缩写 token 并可查看精确数字', () => {
  assert.equal(formatTokenCount(999), '999')
  assert.equal(formatTokenCount(1200), '1.2K')
  assert.equal(formatTokenCount(1_250_000), '1.3M')
  assert.equal(formatTokenCount(1_250_000, true), '1,250,000')
  assert.equal(formatTokenCount(0), '0')
  assert.equal(formatTokenCount(undefined), '—')
})
