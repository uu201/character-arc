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
const prepare = (sql) => db.prepare?.(sql) ?? db.prepareSync(sql)

db.exec(`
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
