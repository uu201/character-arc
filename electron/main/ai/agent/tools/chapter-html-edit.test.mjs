import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith('/shared/text-diff')) return nextResolve(`${specifier}.ts`, context)
    return nextResolve(specifier, context)
  }
})

const {
  insertInHtml,
  joinChapterBlocks,
  replaceInHtml,
  replaceAllInHtml
} = await import('./chapter-html-edit.ts')

test('段内替换不会生成嵌套 p 或额外空段落', () => {
  const result = replaceInHtml('<p>风从旧城吹过。</p>', '旧城', '北境')

  assert.equal(result, '<p>风从北境吹过。</p>')
  assert.doesNotMatch(result, /<p>[^]*<p>/)
  assert.doesNotMatch(result, /<p><\/p>/)
})

test('整段替换保留与下一段之间的段落边界', () => {
  const result = replaceInHtml(
    '<p>需要完整替换的第一段。</p><p>下一段必须保持独立。</p>',
    '需要完整替换的第一段。',
    '替换后的第一段。'
  )

  assert.equal(result, '<p>替换后的第一段。</p><p>下一段必须保持独立。</p>')
})

test('局部替换禁止跨越两个独立段落', () => {
  assert.throws(
    () => replaceInHtml('<p>甲。</p><p>乙。</p>', '甲。乙。', '跨段。'),
    /Could not find target text/
  )
})

test('段首全角缩进不会导致替换位置漂移', () => {
  assert.equal(
    replaceInHtml('<p>　旧句</p>', '旧句', '新句'),
    '<p>　新句</p>'
  )
})

test('目标文本重复时拒绝猜测替换位置', () => {
  assert.throws(
    () => replaceInHtml(
      '<p>重复句。</p><p>中间。</p><p>重复句。</p>',
      '重复句。',
      '目标句。'
    ),
    /Ambiguous target text/
  )
})

test('中间整段替换不会与前后段落合并', () => {
  const result = replaceInHtml(
    '<p>第一段。</p><p>需要替换的中间段。</p><p>第三段。</p>',
    '需要替换的中间段。',
    '新的中间段。'
  )

  assert.equal(result, '<p>第一段。</p><p>新的中间段。</p><p>第三段。</p>')
})

test('多行替换在原段落内使用硬换行，不产生额外空段落', () => {
  const result = replaceInHtml('<p>开头旧句结尾</p>', '旧句', '第一句\n第二句')

  assert.equal(result, '<p>开头第一句<br>第二句结尾</p>')
  assert.doesNotMatch(result, /<p><\/p>/)
})

test('锚点插入保持合法段落结构', () => {
  assert.equal(
    insertInHtml('<p>甲乙</p>', '甲', '新增', 'after'),
    '<p>甲<br>新增乙</p>'
  )
})

test('在整段末尾插入不会吞掉下一段的开始标签', () => {
  assert.equal(
    insertInHtml('<p>第一段</p><p>第二段</p>', '第一段', '新增', 'after'),
    '<p>第一段<br>新增</p><p>第二段</p>'
  )
})

test('空编辑器追加正文时替换占位空段落', () => {
  assert.equal(joinChapterBlocks('<p></p>', '<p>正文</p>', 'end'), '<p>正文</p>')
})

test('整章替换不需要定位原文，并重新生成合法段落', () => {
  assert.equal(
    replaceAllInHtml('<p>旧正文</p>', '新正文第一段\n\n新正文第二段'),
    '<p>新正文第一段</p><p>新正文第二段</p>'
  )
})

test('AI 修改内容写入可追溯的颜色标记', () => {
  const revision = {
    id: 'change-1',
    source: 'ai',
    color: '#FFE58F',
    turnId: 'turn-1',
    reason: '调整人物语气',
    createdAt: '2026-10-03T08:00:00.000Z'
  }
  const result = replaceInHtml('<p>他说旧话。</p>', '旧话', '新话', revision)

  assert.match(result, /<mark /)
  assert.match(result, /data-arc-revision-id="change-1"/)
  assert.match(result, /data-arc-revision-turn-id="turn-1"/)
  assert.match(result, /data-arc-revision-reason="调整人物语气"/)
  assert.match(result, />新<\/mark>话/)
})

test('再次替换已标注内容时不会生成嵌套标记', () => {
  const result = replaceInHtml(
    '<p><mark data-arc-revision-id="old" data-arc-revision-source="ai">前旧句后</mark></p>',
    '旧句',
    '新句',
    {
      id: 'new',
      source: 'ai',
      color: '#BAE7FF',
      createdAt: '2026-10-03T09:00:00.000Z'
    }
  )

  assert.doesNotMatch(result, /<mark[^>]*>[^]*<mark/)
  assert.equal((result.match(/<mark\b/g) ?? []).length, 1)
  assert.match(result, /前<mark[^>]*>新<\/mark>句后/)
})

const revision = {
  id: 'precise-change',
  source: 'ai',
  color: '#FFE58F',
  createdAt: '2026-10-13T08:00:00.000Z'
}

function markedText(html) {
  return [...html.matchAll(/<mark\b[^>]*>([^]*?)<\/mark>/g)].map((match) => match[1])
}

test('整段替换只标记修改文字，保留前后相同内容', () => {
  const result = replaceInHtml('<p>AAAAAAA旧内容AAAAAA</p>', 'AAAAAAA旧内容AAAAAA', 'AAAAAAA新内容AAAAAA', revision)

  assert.deepEqual(markedText(result), ['新'])
  assert.match(result, /^<p>AAAAAAA<mark[^>]*>新<\/mark>内容AAAAAA<\/p>$/)
})

test('同段多处修改分别标记，不包含中间未改文字', () => {
  const result = replaceInHtml('<p>他走进旧城，然后见到小李。</p>', '他走进旧城，然后见到小李。', '他走进北城，然后见到老李。', revision)

  assert.deepEqual(markedText(result), ['北', '老'])
  assert.match(result, /城，然后见到<mark/)
})

test('只删除文字时不标记仍然保留的正文', () => {
  const result = replaceInHtml('<p>他缓缓走进城。</p>', '他缓缓走进城。', '他走进城。', revision)

  assert.equal(result, '<p>他走进城。</p>')
})

test('相同文本替换不新增颜色标记', () => {
  assert.equal(replaceInHtml('<p>原文。</p>', '原文。', '原文。', revision), '<p>原文。</p>')
})

test('忽略空白定位后使用实际原文计算标记范围', () => {
  const result = replaceInHtml('<p>他 走进旧城。</p>', '他走进旧城。', '他 走进北城。', revision)

  assert.deepEqual(markedText(result), ['北'])
})

test('整章替换保留未改段落，仅标记实际改写和新增内容', () => {
  const result = replaceAllInHtml('<p>第一段不变。</p><p>他走进旧城。</p><p>最后一段不变。</p>', '第一段不变。\n他走进北城。\n最后一段不变。\n新增正文', revision)

  assert.deepEqual(markedText(result), ['北', '新增正文'])
  assert.match(result, /^<p>第一段不变。<\/p>/)
  assert.match(result, /<p>最后一段不变。<\/p>/)
  assert.ok(markedText(result).every((text) => !/<\/?p\b/.test(text)))
})

test('修改范围跨换行时，标记不会包住段落或换行标签', () => {
  const result = replaceInHtml('<p>开头旧结尾</p>', '开头旧结尾', '开头新增\n下一行结尾', revision)

  assert.deepEqual(markedText(result), ['新增', '下一行'])
  assert.match(result, /<\/mark><br><mark/)
})

test('颜色标记保留 HTML 转义和完整 Unicode 字符', () => {
  const result = replaceInHtml('<p>前&amp;旧后</p>', '前&旧后', '前&😀<新>后', revision)

  assert.deepEqual(markedText(result), ['😀&lt;新&gt;'])
  assert.match(result, /前&amp;<mark/)
})

test('四万多字整章缩写及时完成，保留段落、转义和修订元数据', () => {
  const oldHtml = '<p>相同开头。</p><p>' + '旧城雨夜寻找失散的同伴。'.repeat(4000) + '</p><p>相同结尾。</p>'
  const body = '他终于找到了同伴😀&<归途>。'.repeat(200)
  const start = performance.now()
  const result = replaceAllInHtml(oldHtml, `相同开头。\n${body}\n相同结尾。`, revision)

  assert.ok(performance.now() - start < 1000, '整章缩写不应长时间阻塞主进程')
  assert.match(result, /^<p>相同开头。<\/p>/)
  assert.match(result, /<p>相同结尾。<\/p>$/)
  assert.match(result, /data-arc-revision-id="precise-change"/)
  assert.ok(markedText(result).every((text) => !/<\/?(?:p|br)\b/.test(text)))
  assert.equal(
    result.replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'),
    `相同开头。${body}相同结尾。`
  )
})

test('长文局部替换同样使用有上限的差异计算', () => {
  const oldText = '旧'.repeat(45000)
  const replacement = '新'.repeat(3000)
  const start = performance.now()
  const result = replaceInHtml(`<p>前文${oldText}后文</p>`, oldText, replacement, revision)
  assert.ok(performance.now() - start < 1000)
  assert.equal(result.replace(/<[^>]*>/g, ''), `前文${replacement}后文`)
  assert.deepEqual(markedText(result), [replacement])
})

test('长文整章缩写不会给中间原样保留的段落写入修订标记', () => {
  const paragraphs = Array.from({ length: 900 }, (_, i) => `第${i}段：${'雨落旧城，旅人仍在等候。'.repeat(5)}`)
  const kept = [paragraphs[200], paragraphs[400], paragraphs[600]]
  const oldHtml = paragraphs.map((text) => `<p>${text}</p>`).join('')
  const result = replaceAllInHtml(oldHtml, ['新的开头。', ...kept, '新的结尾。'].join('\n'), revision)
  for (const paragraph of kept) assert.ok(result.includes(`<p>${paragraph}</p>`), '保留的中间段落不应出现 mark')
  assert.equal(result.replace(/<[^>]*>/g, ''), `新的开头。${kept.join('')}新的结尾。`)
})
