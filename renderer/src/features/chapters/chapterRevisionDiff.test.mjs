import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith('/shared/text-diff')) return nextResolve(`${specifier}.ts`, context)
    return nextResolve(specifier, context)
  }
})

const { compareChapterRevision } = await import('./chapterRevisionDiff.ts')

test('审阅对照仅高亮改动文字，多处改动之间的上下文不着色', () => {
  const result = compareChapterRevision('他走进旧城，然后见到小李。', '他走进北城，然后见到老李。')
  assert.deepEqual(result.before[0].segments.filter((segment) => segment.changed).map((segment) => segment.text), ['旧', '小'])
  assert.deepEqual(result.after[0].segments.filter((segment) => segment.changed).map((segment) => segment.text), ['北', '老'])
  assert.equal(result.after[0].segments.map((segment) => segment.text).join(''), '他走进北城，然后见到老李。')
})

test('审阅对照保留独立段落，未改段落没有标记', () => {
  const result = compareChapterRevision('不变。\n旧句。\n结尾。', '不变。\n新句。\n结尾。\n新增段落')
  assert.equal(result.before.length, 3)
  assert.equal(result.after.length, 4)
  assert.ok(result.after[0].segments.every((segment) => !segment.changed))
  assert.ok(result.after[2].segments.every((segment) => !segment.changed))
  assert.deepEqual(result.after[3].segments, [{ text: '新增段落', changed: true }])
})

test('删除内容只在原文中标记，保留内容不着色', () => {
  const result = compareChapterRevision('他缓缓走进城。', '他走进城。')
  assert.deepEqual(result.before[0].segments.filter((segment) => segment.changed), [{ text: '缓缓', changed: true }])
  assert.ok(result.after[0].segments.every((segment) => !segment.changed))
  assert.deepEqual(compareChapterRevision('', ''), { before: [], after: [] })
})

test('长文大幅缩写的审阅对照及时完成，两侧正文均完整保留', () => {
  const before = `开头😀\n${'旧城往事。'.repeat(9000)}\n结尾😀`
  const after = `开头😀\n${'新的归途。'.repeat(600)}\n结尾😀`
  const start = performance.now()
  const result = compareChapterRevision(before, after)
  assert.ok(performance.now() - start < 1000)
  const restore = (paragraphs) => paragraphs.map((p) => p.segments.map((s) => s.text).join('')).join('\n')
  assert.equal(restore(result.before), before)
  assert.equal(restore(result.after), after)
  assert.ok(result.after[0].segments.every((segment) => !segment.changed))
  assert.ok(result.after[2].segments.every((segment) => !segment.changed))
})

test('长文删减后中间保留的段落不高亮，修改段落保留逐字精度', () => {
  const paragraphs = Array.from({ length: 900 }, (_, i) => `第${i}段：${'雨落旧城，旅人仍在等候。'.repeat(5)}`)
  const before = ['他走进旧城，然后见到小李。', ...paragraphs, '旧的结尾。'].join('\n')
  const after = ['他走进北城，然后见到老李。', paragraphs[400], '新的结尾。'].join('\n')
  const result = compareChapterRevision(before, after)
  assert.ok(result.after[1].segments.every((s) => !s.changed))
  assert.deepEqual(result.after[0].segments.filter((s) => s.changed).map((s) => s.text), ['北', '老'])
})
