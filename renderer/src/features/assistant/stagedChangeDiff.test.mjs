import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@shared/text-diff') {
      return nextResolve(new URL('../../../../electron/shared/text-diff.ts', import.meta.url).href, context)
    }
    return nextResolve(specifier, context)
  }
})
const { buildStagedChangeDiffs } = await import('./stagedChangeDiff.ts')
const change = { id: 'change', status: 'pending', before: '第一段\n旧段', after: '第一段\n新段' }

test('状态切换和新对象复用同一差异，正文改变时才重新计算', () => {
  const first = buildStagedChangeDiffs([change], new Map())
  const second = buildStagedChangeDiffs([{ ...change, status: 'accepted' }], first)
  assert.equal(second.get(change.id), first.get(change.id))
  const third = buildStagedChangeDiffs([{ ...change, after: '另一段' }], second)
  assert.notEqual(third.get(change.id), second.get(change.id))
  const fourth = buildStagedChangeDiffs([{ ...change, before: '另一份原文' }], first)
  assert.notEqual(fourth.get(change.id), first.get(change.id))
})

test('摘要只保留三行，完整审阅仍保留全部差异', () => {
  const after = Array.from({ length: 12000 }, (_, i) => `段落${i}`).join('\n')
  const result = buildStagedChangeDiffs([{ ...change, before: '', after }], new Map()).get(change.id)
  assert.deepEqual(result.added, ['段落0', '段落1', '段落2'])
  assert.equal(result.rows.length, 12000)
  assert.equal(result.rows.at(-1).line, '段落11999')
})

test('流式生成期间不反复计算，结束后生成差异，移除项释放缓存', () => {
  const streaming = buildStagedChangeDiffs([{ ...change, status: 'streaming' }], new Map())
  assert.equal(streaming.size, 0)
  const completed = buildStagedChangeDiffs([change], streaming)
  assert.equal(completed.size, 1)
  assert.equal(buildStagedChangeDiffs([], completed).size, 0)
})
