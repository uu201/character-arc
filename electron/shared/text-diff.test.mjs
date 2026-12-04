import assert from 'node:assert/strict'
import test from 'node:test'
import { diffRows, diffText } from './text-diff.ts'

function assertTextPreserved(before, after, changes) {
  assert.equal(changes.filter((c) => !c.added).map((c) => c.value).join(''), before)
  assert.equal(changes.filter((c) => !c.removed).map((c) => c.value).join(''), after)
}

test('普通修订保留逐字精度、Unicode 和中间相同内容', () => {
  const before = '他走进旧城😀，然后见到小李。'
  const after = '他走进北城😀，然后见到老李。'
  const changes = diffText(before, after)
  assert.deepEqual(changes.filter((c) => c.added).map((c) => c.value), ['北', '老'])
  assertTextPreserved(before, after, changes)
})

test('空内容、纯新增、纯删除和相同内容可无损还原', () => {
  for (const [before, after] of [['', ''], ['', '😀正文'], ['😀正文', ''], ['正文😀', '正文😀']]) {
    assertTextPreserved(before, after, diffText(before, after))
  }
})

test('超过编辑距离上限的大幅改写保留共同首尾且不拆开 emoji', () => {
  const before = `前😀${'甲'.repeat(2000)}😀后`
  const after = `前😁${'乙'.repeat(600)}😁后`
  const changes = diffText(before, after)
  assertTextPreserved(before, after, changes)
  assert.deepEqual(changes.map((c) => [c.added, c.removed, c.value]), [
    [false, false, '前'],
    [false, true, `😀${'甲'.repeat(2000)}😀`],
    [true, false, `😁${'乙'.repeat(600)}😁`],
    [false, false, '后']
  ])
})

test('四万多字缩写保留中间未改段落，不把它们归入新增内容', () => {
  const paragraphs = Array.from({ length: 900 }, (_, i) => `第${i}段：雨落在旧城的街道上，旅人等待着来自远方的消息。${'风吹过。'.repeat(8)}`)
  const kept = [paragraphs[210], paragraphs[450], paragraphs[720]]
  const before = paragraphs.join('\n')
  const after = ['新的开头。', ...kept, '新的结尾。'].join('\n')
  const start = performance.now()
  const changes = diffText(before, after)
  assert.ok(performance.now() - start < 1000)
  assertTextPreserved(before, after, changes)
  const unchanged = changes.filter((c) => !c.added && !c.removed).map((c) => c.value).join('')
  for (const paragraph of kept) assert.ok(unchanged.includes(paragraph), `保留段落不应标记为修改：${paragraph}`)
})

test('没有换行的长文仍可按句子保留中间未改内容', () => {
  const sentences = Array.from({ length: 1000 }, (_, i) => `第${i}次回望旧城时，他总会想起那段漫长而平静的旅途。`)
  const kept = [sentences[300], sentences[600]]
  const before = sentences.join('')
  const after = `他终于回到这里。${kept.join('')}这一次他决定留下。`
  const changes = diffText(before, after)
  assertTextPreserved(before, after, changes)
  const unchanged = changes.filter((c) => !c.added && !c.removed).map((c) => c.value).join('')
  for (const sentence of kept) assert.ok(unchanged.includes(sentence))
})

test('大幅删减后仍保留重复段落的出现次数', () => {
  const before = ['旧开头', ...Array.from({ length: 1000 }, (_, i) => `旧段落${i}`), '相同对白', '相同对白', '旧结尾']
  const after = ['新开头', '相同对白', '相同对白', '新结尾']
  const rows = diffRows(before.join('\n'), after.join('\n'))
  assert.deepEqual(rows.filter((r) => r.type === 'context').map((r) => r.line), ['相同对白', '相同对白'])
  assert.deepEqual(rows.filter((r) => r.type !== 'add').map((r) => r.line), before)
  assert.deepEqual(rows.filter((r) => r.type !== 'del').map((r) => r.line), after)
})

test('长文删减保留共同首尾，无需逐字搜索全部删除路径', () => {
  const changes = diffText(`开头${'旧'.repeat(45000)}结尾`, '开头结尾')
  assert.equal(changes.filter((c) => c.added).length, 0)
  assert.equal(changes.find((c) => c.removed).value, '旧'.repeat(45000))
})

test('行级对照保留重复段落和原始顺序', () => {
  assert.deepEqual(diffRows('相同\n旧段\n重复\n重复\n结尾', '相同\n新段\n重复\n结尾'), [
    { type: 'context', line: '相同' },
    { type: 'del', line: '旧段' },
    { type: 'add', line: '新段' },
    { type: 'context', line: '重复' },
    { type: 'del', line: '重复' },
    { type: 'context', line: '结尾' }
  ])
})

test('上万短段落大幅替换不分配二次方表，两侧段落完整保留', () => {
  const before = ['首段', ...Array.from({ length: 12000 }, (_, i) => `旧${i}`), '末段']
  const after = ['首段', ...Array.from({ length: 6000 }, (_, i) => `新${i}`), '末段']
  const start = performance.now()
  const rows = diffRows(before.join('\n'), after.join('\n'))
  assert.ok(performance.now() - start < 1000)
  assert.deepEqual(rows.filter((r) => r.type !== 'add').map((r) => r.line), before)
  assert.deepEqual(rows.filter((r) => r.type !== 'del').map((r) => r.line), after)
  assert.deepEqual(rows[0], { type: 'context', line: '首段' })
  assert.deepEqual(rows.at(-1), { type: 'context', line: '末段' })
})
