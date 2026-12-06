import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { toStageResponse } from './stage-response.ts'

registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(specifier === './stage-response' ? './stage-response.ts' : specifier, context)
  }
})
const { StagedChangesStore } = await import('./staged-changes-store.ts')

function createDatabase() {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE assistant_staged_changes (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      tool_use_id TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL,
      action TEXT NOT NULL,
      entity_id TEXT NOT NULL DEFAULT '',
      entity_title TEXT NOT NULL,
      reason TEXT NOT NULL,
      before_text TEXT NOT NULL,
      after_text TEXT NOT NULL,
      chapter_html_json TEXT NOT NULL DEFAULT '',
      entity_payload_json TEXT NOT NULL DEFAULT '',
      candidates_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
  `)
  return db
}

function makeChange(sessionId, title) {
  return {
    sessionId,
    turnId: `turn-${sessionId}`,
    kind: 'worldview',
    action: 'create',
    entityTitle: title,
    reason: '测试暂存变更',
    before: '',
    after: title,
    entityPayload: {
      title,
      type: '设定',
      content: title
    }
  }
}

function makeChapterChange(sessionId, title, oldContent, newContent) {
  return {
    sessionId,
    turnId: `turn-${sessionId}`,
    kind: 'chapter',
    action: 'update',
    entityId: 'chapter-1',
    entityTitle: title,
    reason: '测试章节修改',
    before: oldContent,
    after: newContent,
    chapterHtml: { old: oldContent, new: newContent }
  }
}

test('数据库连接替换后会丢弃旧 statement 并从新连接重载', () => {
  const store = new StagedChangesStore()
  const firstDb = createDatabase()
  store.configure(firstDb)
  store.add(makeChange('session-a', '旧连接变更'))

  store.resetDatabase()
  firstDb.close()

  const secondDb = createDatabase()
  store.configure(secondDb)
  assert.deepEqual(store.list(), [])
  assert.equal(store.add(makeChange('session-b', '新连接变更')).entityTitle, '新连接变更')
  secondDb.close()
})

test('重启后按会话读取暂存预览，完整载荷按单条查询并用于写回', async () => {
  const db = createDatabase()
  try {
    const writer = new StagedChangesStore()
    writer.configure(db)
    const saved = writer.add(makeChapterChange('session-a', '旧稿修改', '旧'.repeat(8000), '新'.repeat(8000)))
    const other = writer.add(makeChapterChange('session-b', '另一个会话', '原文', '改稿'))

    const reopened = new StagedChangesStore()
    reopened.configure(db)
    const preview = reopened.listPreviews({ status: ['pending'], kind: ['chapter'] }, 'session-a')
    assert.deepEqual(preview, [toStageResponse(reopened.get(saved.id))])
    assert.equal(preview[0].after, `${saved.after.slice(0, 1200)}…`)
    assert.equal('chapterHtml' in preview[0], false)
    assert.deepEqual(reopened.get(saved.id)?.chapterHtml, saved.chapterHtml)
    assert.deepEqual(reopened.listPreviews({ turnId: other.turnId }, 'session-a'), [])

    reopened.accept([saved.id])
    const results = await reopened.commit(async (change) => {
      assert.deepEqual(change.chapterHtml, saved.chapterHtml)
      return { changeId: change.id, ok: true }
    }, { sessionId: 'session-a' })
    assert.deepEqual(results, [{ changeId: saved.id, ok: true }])
    assert.equal(reopened.get(saved.id)?.status, 'committed')
    assert.equal(reopened.get(other.id)?.status, 'pending')
  } finally {
    db.close()
  }
})

test('暂存状态迁移只在真实变化时返回并发出事件', async () => {
  const store = new StagedChangesStore()
  const events = []
  store.subscribe((event) => events.push(event))

  const change = store.add(makeChange('session-a', '青铜城'))
  events.length = 0

  assert.equal(store.finalize(change.id), null)
  assert.equal(events.length, 0)

  assert.deepEqual(store.accept([change.id]).map((item) => item.id), [change.id])
  assert.equal(store.get(change.id)?.status, 'accepted')
  assert.equal(events.length, 1)

  events.length = 0
  assert.deepEqual(store.accept([change.id]), [])
  assert.equal(events.length, 0)

  assert.deepEqual(store.reject([change.id]).map((item) => item.id), [change.id])
  assert.equal(store.get(change.id)?.status, 'rejected')
  assert.equal(events.length, 1)

  events.length = 0
  assert.deepEqual(store.reject([change.id]), [])
  assert.equal(events.length, 0)

  store.accept([change.id])
  await store.commit(
    async (item) => ({ changeId: item.id, ok: true, entityId: 'world-1' }),
    { changeIds: [change.id] }
  )
  assert.equal(store.get(change.id)?.status, 'committed')

  events.length = 0
  assert.deepEqual(store.reject([change.id]), [])
  assert.equal(store.bindTarget(change.id, 'world-2'), null)
  assert.equal(store.get(change.id)?.entityId, 'world-1')
  assert.equal(events.length, 0)
})

test('缺省提交 accepted 变更时限定在指定 session 内', async () => {
  const store = new StagedChangesStore()
  const a = store.add(makeChange('session-a', '青铜城'))
  const b = store.add(makeChange('session-b', '白塔'))
  store.accept([a.id, b.id])

  const committedIds = []
  const results = await store.commit(
    async (item) => {
      committedIds.push(item.id)
      return { changeId: item.id, ok: true, entityId: `entity-${item.id}` }
    },
    { sessionId: 'session-a' }
  )

  assert.deepEqual(results.map((item) => item.changeId), [a.id])
  assert.deepEqual(committedIds, [a.id])
  assert.equal(store.get(a.id)?.status, 'committed')
  assert.equal(store.get(b.id)?.status, 'accepted')
})

test('commit 成功后更新状态和返回的 entityId', async () => {
  const store = new StagedChangesStore()
  const change = store.add(makeChange('session-a', '镜湖'))
  store.accept([change.id])

  const results = await store.commit(
    async (item) => ({ changeId: item.id, ok: true, entityId: 'world-mirror-lake' }),
    { changeIds: [change.id] }
  )

  assert.deepEqual(results, [{ changeId: change.id, ok: true, entityId: 'world-mirror-lake' }])
  assert.equal(store.get(change.id)?.status, 'committed')
  assert.equal(store.get(change.id)?.entityId, 'world-mirror-lake')
})

test('commit 失败后保持 accepted，允许再次提交', async () => {
  const store = new StagedChangesStore()
  const change = store.add(makeChange('session-a', '灰塔'))
  store.accept([change.id])

  const failed = await store.commit(
    async (item) => ({ changeId: item.id, ok: false, error: '写库失败' }),
    { changeIds: [change.id] }
  )

  assert.deepEqual(failed, [{ changeId: change.id, ok: false, error: '写库失败' }])
  assert.equal(store.get(change.id)?.status, 'accepted')

  const retried = await store.commit(
    async (item) => ({ changeId: item.id, ok: true, entityId: 'world-gray-tower' }),
    { changeIds: [change.id] }
  )

  assert.deepEqual(retried, [{ changeId: change.id, ok: true, entityId: 'world-gray-tower' }])
  assert.equal(store.get(change.id)?.status, 'committed')
  assert.equal(store.get(change.id)?.entityId, 'world-gray-tower')
})

test('混合提交保持结果顺序，成功项 committed，失败项 accepted', async () => {
  const store = new StagedChangesStore()
  const a = store.add(makeChange('session-a', '南港'))
  const b = store.add(makeChange('session-a', '北桥'))
  const c = store.add(makeChange('session-a', '旧井'))
  store.accept([a.id, b.id, c.id])

  const results = await store.commit(
    async (item) => (
      item.id === b.id
        ? { changeId: item.id, ok: false, error: '目标不存在' }
        : { changeId: item.id, ok: true, entityId: `entity-${item.id}` }
    ),
    { changeIds: [c.id, b.id, a.id] }
  )

  assert.deepEqual(results.map((item) => item.changeId), [c.id, b.id, a.id])
  assert.equal(store.get(a.id)?.status, 'committed')
  assert.equal(store.get(a.id)?.entityId, `entity-${a.id}`)
  assert.equal(store.get(b.id)?.status, 'accepted')
  assert.equal(store.get(b.id)?.entityId, undefined)
  assert.equal(store.get(c.id)?.status, 'committed')
  assert.equal(store.get(c.id)?.entityId, `entity-${c.id}`)
})

test('同一暂存项并发提交时只执行一次写库', async () => {
  const store = new StagedChangesStore()
  const change = store.add(makeChange('session-a', '并发城'))
  store.accept([change.id])
  let commitCount = 0
  let releaseCommit
  const gate = new Promise((resolve) => { releaseCommit = resolve })
  const committer = async (item) => {
    commitCount += 1
    await gate
    return { changeId: item.id, ok: true, entityId: 'world-concurrent' }
  }

  const first = store.commit(committer, { changeIds: [change.id] })
  const second = store.commit(committer, { changeIds: [change.id] })
  releaseCommit()
  const [firstResult, secondResult] = await Promise.all([first, second])

  assert.equal(commitCount, 1)
  assert.deepEqual(firstResult, secondResult)
  assert.equal(store.get(change.id)?.status, 'committed')
})

test('单项确认只改变当前章节提案，批量确认按指定 ID 更新', () => {
  const store = new StagedChangesStore()
  const first = store.add(makeChapterChange('session-a', '第一次修改', '<p>原文</p>', '<p>第一次</p>'))
  const second = store.add(makeChapterChange('session-a', '第二次修改', '<p>第一次</p>', '<p>第二次</p>'))
  const third = store.add(makeChapterChange('session-a', '第三次修改', '<p>第二次</p>', '<p>第三次</p>'))

  assert.deepEqual(store.accept([second.id]).map((item) => item.id), [second.id])
  assert.equal(store.get(first.id)?.status, 'pending')
  assert.equal(store.get(second.id)?.status, 'accepted')
  assert.equal(store.get(third.id)?.status, 'pending')

  assert.deepEqual(store.accept([third.id, first.id]).map((item) => item.id), [third.id, first.id])
  assert.deepEqual(store.list({ status: ['pending'] }), [])
})

test('恢复后续章节提案只恢复选中的删除项', () => {
  const store = new StagedChangesStore()
  const first = store.add(makeChapterChange('session-a', '第一次修改', '<p>原文</p>', '<p>第一次</p>'))
  const second = store.add(makeChapterChange('session-a', '第二次修改', '<p>第一次</p>', '<p>第二次</p>'))
  store.reject([first.id, second.id])

  assert.deepEqual(store.accept([second.id]).map((item) => item.id), [second.id])
  assert.equal(store.get(first.id)?.status, 'rejected')
  assert.equal(store.get(second.id)?.status, 'accepted')
})

test('取消确认只把选中的章节提案移回待审阅，并保存状态', () => {
  const db = createDatabase()
  try {
    const store = new StagedChangesStore()
    store.configure(db)
    const first = store.add(makeChapterChange('session-a', '第一次修改', '<p>原文</p>', '<p>第一次</p>'))
    const second = store.add(makeChapterChange('session-a', '第二次修改', '<p>第一次</p>', '<p>第二次</p>'))
    store.accept([first.id, second.id])

    assert.deepEqual(store.accept([first.id], true).map((item) => item.id), [first.id])
    assert.deepEqual(store.accept([first.id], true), [])

    store.reloadFromDatabase()
    assert.equal(store.get(first.id)?.status, 'pending')
    assert.equal(store.get(second.id)?.status, 'accepted')
    assert.equal(store.accept([first.id])[0]?.status, 'accepted')
  } finally {
    db.close()
  }
})

test('批量写回跳过已取消确认的排队项，保护正在写回和已写回的项', async () => {
  const store = new StagedChangesStore()
  const first = store.add(makeChange('session-a', '青铜城'))
  const second = store.add(makeChange('session-a', '白塔'))
  store.accept([first.id, second.id])

  let releaseCommit
  const gate = new Promise((resolve) => { releaseCommit = resolve })
  const writing = store.commit(async (item) => {
    await gate
    return { changeId: item.id, ok: true }
  }, { changeIds: [first.id, second.id] })

  assert.deepEqual(store.accept([first.id, second.id], true).map((item) => item.id), [second.id])
  releaseCommit()
  assert.deepEqual((await writing).map((result) => result.changeId), [first.id])
  assert.deepEqual(store.accept([first.id], true), [])
  assert.equal(store.get(first.id)?.status, 'committed')
  assert.equal(store.get(second.id)?.status, 'pending')
})

test('删除前序章节修改时保留已确认的后续项', () => {
  const store = new StagedChangesStore()
  const first = store.add(makeChapterChange('session-a', '第一次修改', '<p>原文</p>', '<p>第一次</p>'))
  const second = store.add(makeChapterChange('session-a', '第二次修改', '<p>第一次</p>', '<p>第二次</p>'))
  store.accept([second.id])

  assert.deepEqual(store.reject([first.id]).map((item) => item.id), [first.id])
  assert.equal(store.get(first.id)?.status, 'rejected')
  assert.equal(store.get(second.id)?.status, 'accepted')
})

test('删除只读取选中项，旧快照写回只扫描一次依赖', async () => {
  const db = createDatabase()
  let dependencyReads = 0
  let detailReads = 0
  const statements = {
    prepare(sql) {
      const statement = db.prepare(sql)
      if (sql.startsWith('SELECT chapter_html_json')) {
        return { get(...args) { dependencyReads++; return statement.get(...args) } }
      }
      if (sql.startsWith('SELECT * FROM assistant_staged_changes WHERE id')) {
        return { get(...args) { detailReads++; return statement.get(...args) } }
      }
      return statement
    }
  }
  try {
    const store = new StagedChangesStore()
    store.configure(statements)
    const count = 50
    const body = (index) => `<p>${'章节正文'.repeat(2000)}${index}</p>`
    const changes = Array.from({ length: count }, (_, index) =>
      store.add(makeChapterChange('session-a', String(index), body(index), body(index + 1))))
    const other = store.add(makeChapterChange('session-b', '其他会话', body(0), body(1)))
    const ids = changes.map((change) => change.id)

    const rejected = store.reject([ids[0], ids[1], ids[0]], true)
    assert.deepEqual(rejected.map((change) => change.id), ids.slice(0, 2))
    assert.ok(rejected.every((change) => change.detailLoaded === false && !change.chapterHtml))
    assert.equal(dependencyReads, 0)
    assert.equal(detailReads, 2)
    assert.equal(store.get(other.id).status, 'pending')

    store.accept(ids)
    dependencyReads = 0
    detailReads = 0
    const written = []
    const results = await store.commit(async (change) => {
      assert.equal(detailReads, written.length * 2 + 1)
      assert.equal(change.chapterHtml.old, body(written.length))
      written.push(change.id)
      return { changeId: change.id, ok: true }
    }, { changeIds: [ids.at(-1)] })
    assert.deepEqual(written, ids)
    assert.ok(results.every((result) => result.ok))
    assert.equal(dependencyReads, count)
    assert.equal(detailReads, count * 2)
    assert.deepEqual(store.getReference(ids[0]), {
      sessionId: 'session-a', entityId: 'chapter-1', kind: 'chapter', action: 'update'
    })
    assert.equal(detailReads, count * 2)
  } finally {
    db.close()
  }
})

test('重试后续章节提案时按依赖顺序写回已确认的前序提案', async () => {
  const store = new StagedChangesStore()
  const first = store.add(makeChapterChange('session-a', '第一次修改', '<p>原文</p>', '<p>第一次</p>'))
  const second = store.add(makeChapterChange('session-a', '第二次修改', '<p>第一次</p>', '<p>第二次</p>'))
  store.accept([second.id, first.id])
  const committedIds = []

  await store.commit(
    async (item) => {
      committedIds.push(item.id)
      return { changeId: item.id, ok: true }
    },
    { changeIds: [second.id] }
  )

  assert.deepEqual(committedIds, [first.id, second.id])
  assert.equal(store.get(first.id)?.status, 'committed')
  assert.equal(store.get(second.id)?.status, 'committed')
})

test('写回后续章节提案时提示先处理尚未确认的前序提案', async () => {
  const store = new StagedChangesStore()
  const first = store.add(makeChapterChange('session-a', '第一次修改', '<p>原文</p>', '<p>第一次</p>'))
  const second = store.add(makeChapterChange('session-a', '第二次修改', '<p>第一次</p>', '<p>第二次</p>'))
  store.accept([second.id])

  let content = '<p>原文</p>'
  const committer = async (item) => {
    if (item.chapterHtml.old !== content) {
      return { changeId: item.id, ok: false, error: '章节正文在暂存后已发生变化，请重新生成修改提案。' }
    }
    content = item.chapterHtml.new
    return { changeId: item.id, ok: true }
  }
  const [failed] = await store.commit(committer, { sessionId: 'session-a' })

  assert.equal(failed.changeId, second.id)
  assert.equal(failed.ok, false)
  assert.match(failed.suggestion, /先确认并写回前序修改/)
  assert.equal(failed.retryable, true)
  assert.equal(content, '<p>原文</p>')
  assert.equal(store.get(first.id)?.status, 'pending')
  assert.equal(store.get(second.id)?.status, 'accepted')

  store.reject([first.id])
  const [deletedDependency] = await store.commit(committer, { sessionId: 'session-a' })
  assert.match(deletedDependency.suggestion, /基于当前正文重新生成/)
  assert.equal(deletedDependency.retryable, false)
  assert.equal(store.get(second.id)?.status, 'accepted')

  store.accept([first.id])
  const results = await store.commit(committer, { sessionId: 'session-a' })
  assert.deepEqual(results.map((item) => [item.changeId, item.ok]), [[first.id, true], [second.id, true]])
  assert.equal(content, '<p>第二次</p>')
})
