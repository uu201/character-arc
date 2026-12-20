import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

import { commitChapterEditInDb } from './chapter-commit.ts'

const db = new DatabaseSync(':memory:')
globalThis.__chapterDataAccessTestDb = db
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith('/workspace-store')) {
      return { url: 'test:chapter-data-access-workspace', shortCircuit: true }
    }
    if (specifier.startsWith('.') && context.parentURL) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL)
      if (existsSync(candidate)) return nextResolve(candidate.href, context)
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url === 'test:chapter-data-access-workspace') {
      return { format: 'module', source: 'export async function ensureWorkspaceDb() { return globalThis.__chapterDataAccessTestDb }', shortCircuit: true }
    }
    return nextLoad(url, context)
  }
})
const { applyChapterEdit, computeChapterEdit } = await import('./chapter-data-access.ts')
const { createChapterTools } = await import('./chapter-tools.ts')
const { createProjectDataTools } = await import('./project-data-tools.ts')
const { createCommitter } = await import('../../runtime-v2/committer.ts')
const prepare = (sql) => db.prepare?.(sql) ?? db.prepareSync(sql)

db.exec(`
  CREATE TABLE characters (id TEXT PRIMARY KEY, project_id TEXT, name TEXT, role TEXT, description TEXT);
  CREATE TABLE worldview_entries (id TEXT, project_id TEXT, title TEXT, content TEXT, sort_order INTEGER DEFAULT 0);

  CREATE TABLE chapters (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    volume_id TEXT NOT NULL,
    outline_item_id TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    status TEXT NOT NULL,
    word_target TEXT NOT NULL,
    content TEXT NOT NULL,
    sort_order INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE chapter_versions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    chapter_id TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    status TEXT NOT NULL,
    word_target TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;
`)

function seedChapter(projectId, chapterId, content) {
  prepare(`
    INSERT INTO chapters (
      id, project_id, volume_id, outline_item_id, title, summary, status,
      word_target, content, sort_order
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    chapterId,
    projectId,
    `${projectId}-volume`,
    '',
    '第一章',
    '测试章节',
    'draft',
    '预估 3000字',
    content,
    0
  )
}

function readChapterContent(chapterId) {
  return prepare('SELECT content FROM chapters WHERE id = ?').get(chapterId).content
}

test('一批搜索跨模块排序并返回正文深处的命中，避免其他项目和摘要干扰', async () => {
  const insertWorldview = prepare('INSERT INTO worldview_entries (id, project_id, title, content) VALUES (?, ?, ?, ?)')
  insertWorldview.run('minor', 'search-project', '守门规程', '修习寒霜诀者须登记。')
  insertWorldview.run('foreign', 'different-project', '寒霜诀', '不属于当前项目的保密正文')
  const rule = '门规第七条：月蚀之夜禁止施展寒霜诀。'
  seedChapter('search-project', 'search-chapter', '序章。'.repeat(1000) + rule + '月蚀结束后恢复。')
  prepare('UPDATE chapters SET title = ? WHERE id = ?').run('寒霜诀', 'search-chapter')

  const search = createChapterTools({ currentChapterId: '' }).find((tool) => tool.definition.name === 'search_project')
  const ctx = { projectId: 'search-project' }
  const scope = ['worldview', 'chapters']
  const ranked = await search.handler({ query: '寒霜诀', scope, max_results: 1 }, ctx)
  assert.match(ranked.content, /entity_id: search-chapter/)
  assert.doesNotMatch(ranked.content, /entity_id: minor|保密正文/)

  const batch = await search.handler({ queries: ['守门规程', '月蚀之夜', '守门规程'], scope }, ctx)
  assert.match(batch.content, /Found 2 result\(s\)/)
  assert.match(batch.content, /entity_id: minor/)
  assert.ok(batch.content.includes(rule))
  assert.ok(batch.content.length < 2000)
  assert.match(batch.contextExcerpt, /entity_id: search-chapter/)
  assert.ok(batch.contextExcerpt.includes(rule))
  assert.ok(batch.contextExcerpt.length < batch.content.length)

  const partial = await search.handler({ queries: ['守门规程', '月蚀之夜'], scope, output_limit: 100 }, ctx)
  assert.match(partial.content, /Next output_offset: 100/)
  assert.equal(partial.contextExcerpt, undefined)
})

test('世界观可按准确标题直接精读，全文跨页拼接保留末尾原文和进度', async () => {
  const insert = prepare('INSERT INTO worldview_entries (id, project_id, title, content) VALUES (?, ?, ?, ?)')
  const title = '月蚀门规'
  const rule = '月蚀之夜禁止施展寒霜诀。'
  const tail = '末条：禁令于天亮后解除。'
  const content = '序'.repeat(2000) + rule + '注'.repeat(32000) + tail
  insert.run('moon-rule', 'read-worldview', title, content)
  insert.run('foreign-moon-rule', 'foreign-worldview', title, '其他项目正文')
  const [read] = createProjectDataTools()
  const progress = []
  const ctx = { projectId: 'read-worldview', signal: new AbortController().signal, onProgress: (message) => progress.push(message) }
  const target = { entity_type: 'worldview', entity_title: title }

  const first = await read.handler(target, ctx)
  assert.ok(first.content.includes(rule))
  assert.match(first.content, /entity_id: moon-rule/)
  assert.match(first.content, /Next content_offset: 15000/)
  assert.doesNotMatch(first.content, /其他项目正文|已读完全文/)
  progress.length = 0

  const full = await read.handler({ ...target, read_full: true }, ctx)
  assert.equal(full.content.split('\n\n')[1], content)
  assert.ok(full.content.endsWith(tail))
  assert.match(full.content, /已读完全文/)
  assert.doesNotMatch(full.content, /Next content_offset/)
  assert.match(progress[0], /15000 .*正在续读/)
  assert.match(progress[1], /30000 .*正在续读/)
  assert.match(progress[2], /已读完全文/)

  const summary = await read.handler({ entity_type: 'worldview', summary_only: true }, ctx)
  assert.match(summary.content, /^世界观摘要预览/)
  assert.ok(!summary.content.includes(rule))

  insert.run('same-title', 'read-worldview', title, '不同条目正文')
  assert.equal((await read.handler(target, ctx)).isError, true)
  assert.match((await read.handler({ ...target, entity_id: 'moon-rule' }, ctx)).content, /entity_id: moon-rule/)
})

test('项目搜索按命中翻页，优先保留精确匹配并补查同义词', async () => {
  const insert = prepare('INSERT INTO worldview_entries (id, project_id, title, content) VALUES (?, ?, ?, ?)')
  for (let i = 0; i < 21; i += 1) insert.run('exact-' + i, 'paged-search', '旅行服', '穿灰色披风。')
  insert.run('synonym', 'paged-search', '冬季制服', '甲'.repeat(1800) + '系好领口的墨蓝色斗篷。')
  const search = createChapterTools({ currentChapterId: '' }).find((tool) => tool.definition.name === 'search_project')
  const ctx = { projectId: 'paged-search' }
  const args = { query: '披风', scope: ['worldview'], max_results: 20 }
  const first = await search.handler(args, ctx)
  assert.match(first.content, /Found 22 result\(s\)/)
  assert.match(first.content, /Next result_offset: 20/)
  assert.doesNotMatch(first.content, /entity_id: synonym/)
  const partial = await search.handler({ ...args, output_limit: 200 }, ctx)
  assert.match(partial.content, /Next output_offset: 200/)
  assert.doesNotMatch(partial.content, /Next result_offset/)
  const last = await search.handler({ ...args, result_offset: 20 }, ctx)
  assert.match(last.content, /Showing 21-22/)
  assert.match(last.content, /entity_id: synonym\nsnippet: .*墨蓝色斗篷/s)
  assert.doesNotMatch(last.content, /Next result_offset/)
  const getIds = (result) => [...result.content.matchAll(/entity_id: (\S+)/g)].map((match) => match[1])
  assert.equal(new Set([...getIds(first), ...getIds(last)]).size, 22)
})

test('超长世界观达到单次上限时只报告已读范围，续读无遗漏', async () => {
  const content = '甲'.repeat(59999) + '乙丙丁'
  prepare('INSERT INTO worldview_entries (id, project_id, title, content) VALUES (?, ?, ?, ?)')
    .run('long-rule', 'read-long-worldview', '长设定', content)
  const [read] = createProjectDataTools()
  const ctx = { projectId: 'read-long-worldview', signal: new AbortController().signal }
  const target = { entity_type: 'worldview', entity_id: 'long-rule', read_full: true }
  const first = await read.handler(target, ctx)
  assert.match(first.content, /Next content_offset: 60000/)
  assert.doesNotMatch(first.content, /已读完全文/)
  const remainder = await read.handler({ ...target, content_offset: 60000 }, ctx)
  assert.match(remainder.content, /第 60001–60002 \/ 60002 字符，已读到末尾/)
  assert.doesNotMatch(remainder.content, /Next content_offset/)
  assert.equal(first.content.split('\n\n')[1] + remainder.content.split('\n\n')[1], content)
})

test('人物卡按姓名或 ID 精读，翻页后能读到末尾服饰设定', async () => {
  const insert = prepare('INSERT INTO characters (id, project_id, name, role, description) VALUES (?, ?, ?, ?, ?)')
  const tail = '服饰设定：冬天穿墨蓝色斗篷。'
  const description = '设'.repeat(60120) + '\n\n' + tail
  insert.run('song', 'read-characters', '宋砚', '刑部官员', description)
  insert.run('foreign-song', 'other-project', '宋砚', '', '其他项目的人物卡')
  const [read] = createProjectDataTools()
  const ctx = { projectId: 'read-characters' }
  const target = { entity_type: 'characters', entity_title: '宋砚' }

  const single = await read.handler(target, ctx)
  assert.match(single.content, /宋砚 \(刑部官员\)\nentity_id: song/)
  assert.match(single.content, /Next content_offset: 15000/)

  const first = await read.handler({ ...target, read_full: true }, ctx)
  assert.match(first.content, /Next content_offset: 60000/)
  assert.doesNotMatch(first.content, /已读完全文|服饰设定/)

  const last = await read.handler({ entity_type: 'characters', entity_id: 'song', content_offset: 60000 }, ctx)
  assert.match(last.content, /已读到末尾/)
  assert.doesNotMatch(last.content, /Next content_offset/)
  const cardText = (result) => result.content.slice(result.content.indexOf('\n\n') + 2)
  assert.equal(cardText(first) + cardText(last), description)

  const summary = await read.handler({ ...target, summary_only: true }, ctx)
  assert.match(summary.content, /^人物卡摘要预览/)
  assert.doesNotMatch(summary.content, /服饰设定/)

  insert.run('same-name', 'read-characters', '宋砚', '', '同名人物')
  assert.equal((await read.handler(target, ctx)).isError, true)
  assert.match((await read.handler({ ...target, entity_id: 'song' }, ctx)).content, /entity_id: song/)
})

function countVersions(chapterId) {
  return prepare('SELECT COUNT(*) AS value FROM chapter_versions WHERE chapter_id = ?')
    .get(chapterId).value
}

test('提交章节正文时会保存旧版本并写入新正文', async () => {
  seedChapter('project-commit-ok', 'chapter-commit-ok', '<p>旧正文</p>')

  const result = commitChapterEditInDb(
    db,
    'project-commit-ok',
    'chapter-commit-ok',
    '<p>旧正文</p>',
    '<p>新正文</p>'
  )

  assert.match(result.versionId, /[0-9a-f-]{36}/i)
  assert.equal(readChapterContent('chapter-commit-ok'), '<p>新正文</p>')
  assert.equal(countVersions('chapter-commit-ok'), 1)
})

test('章节正文在暂存后变化时拒绝写回，避免覆盖用户新内容', async () => {
  seedChapter('project-stale', 'chapter-stale', '<p>暂存时正文</p>')
  prepare('UPDATE chapters SET content = ? WHERE id = ?')
    .run('<p>用户后来改过的正文</p>', 'chapter-stale')

  assert.throws(
    () => commitChapterEditInDb(
      db,
      'project-stale',
      'chapter-stale',
      '<p>暂存时正文</p>',
      '<p>Agent 生成的新正文</p>'
    ),
    /暂存后已发生变化/
  )
  assert.equal(readChapterContent('chapter-stale'), '<p>用户后来改过的正文</p>')
  assert.equal(countVersions('chapter-stale'), 0)
})

test('局部暂存写回保留作者在其他位置的修改，并以当前正文创建备份', async () => {
  const base = '<p>之前的开头</p><p>这里是一句旧台词。</p>'
  const current = '<p>作者手改的开头</p><p>这里是一句旧台词。</p>'
  const entityId = 'c-local-commit'
  seedChapter('p-local-commit', entityId, current)
  const commit = createCommitter({ resolveProjectId: () => 'p-local-commit' })
  const start = base.indexOf('旧台词')
  const change = {
    id: 'local-proposal', sessionId: 'session-1', kind: 'chapter', action: 'update', entityId,
    chapterHtml: { old: base, new: '新台词', range: { start, end: start + '旧台词'.length } }
  }
  const result = await commit(change)
  assert.equal(result.ok, true)
  assert.equal(readChapterContent(entityId), current.replace('旧台词', '新台词'))
  assert.equal(prepare('SELECT content FROM chapter_versions WHERE chapter_id = ?').get(entityId).content, current)

  const conflict = await commit(change)
  assert.equal(conflict.errorCode, 'STALE_DATA')
  assert.match(conflict.suggestion, /基于当前正文重新生成/)
  assert.equal(readChapterContent(entityId), current.replace('旧台词', '新台词'))
  assert.equal(countVersions(entityId), 1)
})

test('目标句已改动且旧句出现在另一段时，暂存写回报告冲突', async () => {
  const base = '<p>旧句</p><p>另一段</p>'
  const current = '<p>作者新句</p><p>旧句</p>'
  const entityId = 'c-moved-clause'
  seedChapter('p-moved-clause', entityId, current)
  const commit = createCommitter({ resolveProjectId: () => 'p-moved-clause' })
  const result = await commit({
    id: 'clause-proposal', sessionId: 'session-1', kind: 'chapter', action: 'update', entityId,
    chapterHtml: { old: base, new: '缩写', range: { start: 3, end: 5 } }
  })
  assert.equal(result.errorCode, 'STALE_DATA')
  assert.equal(readChapterContent(entityId), current)
  assert.equal(countVersions(entityId), 0)
})

test('两侧段落大幅改写时，中间未动的目标段仍可单独写回', async () => {
  const base = `<p>${'旧'.repeat(600)}</p><p>他说了一句旧台词。</p><p>${'晚'.repeat(600)}</p>`
  const current = `<p>${'新'.repeat(600)}</p><p>他说了一句旧台词。</p><p>${'早'.repeat(600)}</p>`
  const entityId = 'c-large-surrounding-edits'
  seedChapter('p-large-surrounding-edits', entityId, current)
  const commit = createCommitter({ resolveProjectId: () => 'p-large-surrounding-edits' })
  const start = base.indexOf('旧台词')
  const result = await commit({
    id: 'clause-proposal', sessionId: 'session-1', kind: 'chapter', action: 'update', entityId,
    chapterHtml: { old: base, new: '缩写', range: { start, end: start + 3 } }
  })
  assert.equal(result.ok, true)
  assert.equal(readChapterContent(entityId), current.replace('旧台词', '缩写'))
})

test('直接编辑也通过统一计算与事务提交，失败不产生空版本', async () => {
  seedChapter('p-direct', 'c-direct', '<p>原文</p>')
  await assert.rejects(applyChapterEdit('p-direct', 'c-direct', { operation: 'replace', content: '新文' }), /requires search/)
  assert.equal(countVersions('c-direct'), 0)
  assert.equal(readChapterContent('c-direct'), '<p>原文</p>')
  const result = await applyChapterEdit('p-direct', 'c-direct', { operation: 'replace_all', content: '新文' })
  assert.match(result.versionId, /[0-9a-f-]{36}/i)
  assert.equal(countVersions('c-direct'), 1)
  assert.equal(readChapterContent('c-direct'), '<p>新文</p>')
})

test('异步计算期间用户改文时，直接编辑拒绝覆盖且不新增版本', async () => {
  seedChapter('p-race', 'c-race', '<p>原文</p>')
  const pending = applyChapterEdit('p-race', 'c-race', { operation: 'replace_all', content: 'AI 新文' })
  queueMicrotask(() => prepare('UPDATE chapters SET content = ? WHERE id = ?').run('<p>用户新文</p>', 'c-race'))
  await assert.rejects(pending, /已发生变化/)
  assert.equal(readChapterContent('c-race'), '<p>用户新文</p>')
  assert.equal(countVersions('c-race'), 0)
})

test('异步计算期间停止直接编辑，不写正文也不新增版本', async () => {
  seedChapter('p-abort', 'c-abort', '<p>原文</p>')
  const controller = new AbortController()
  const pending = applyChapterEdit('p-abort', 'c-abort', { operation: 'replace_all', content: 'AI 新文' }, controller.signal)
  queueMicrotask(() => controller.abort())
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(readChapterContent('c-abort'), '<p>原文</p>')
  assert.equal(countVersions('c-abort'), 0)
})

test('暂存计算使用虚拟正文并保留预览段落，不修改数据库', async () => {
  seedChapter('p-stage', 'c-stage', '<p>数据库原文</p>')
  const result = await computeChapterEdit('p-stage', 'c-stage', { operation: 'replace_all', content: '新文' }, '<p>暂存第一段</p><p>暂存第二段</p>')
  assert.equal(result.beforeFragment, '暂存第一段\n暂存第二段')
  assert.equal(result.oldContent, '<p>暂存第一段</p><p>暂存第二段</p>')
  assert.equal(result.newContent, '<p>新文</p>')
  assert.equal(readChapterContent('c-stage'), '<p>数据库原文</p>')
  assert.equal(countVersions('c-stage'), 0)
})
