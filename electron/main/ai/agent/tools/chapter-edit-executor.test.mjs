import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { Worker } from 'node:worker_threads'
import test from 'node:test'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && context.parentURL) {
      const url = new URL(`${specifier}.ts`, context.parentURL)
      if (existsSync(url)) return nextResolve(url.href, context)
    }
    return nextResolve(specifier, context)
  }
})
const { createChapterEditExecutor } = await import('./chapter-edit-executor.ts')
const { computeChapterHtmlEdit } = await import('./chapter-edit-core.ts')
const longHtml = `<p>${'雨落旧城。'.repeat(5000)}</p>`
const edit = { operation: 'replace_all', content: '新的正文。\n第二段😀。' }

class TestWorker extends EventEmitter {
  terminated = 0
  async terminate() { this.terminated++; return 0 }
}

test('四种正文编辑走同一纯计算入口，预览保留段落和实体解码', () => {
  assert.equal(computeChapterHtmlEdit('<p>原文</p>', { operation: 'append', content: '新增' }).newContent, '<p>原文</p><p>新增</p>')
  assert.equal(computeChapterHtmlEdit('<p>原文</p>', { operation: 'replace', search: '原', content: '新' }).newContent, '<p>新文</p>')
  assert.equal(computeChapterHtmlEdit('<p>原文</p>', { operation: 'insert', position: 'start', content: '开头' }).newContent, '<p>开头</p><p>原文</p>')
  const result = computeChapterHtmlEdit('<p>第一段&amp;&#39;</p><p>第二段&#x1F600;</p>', edit)
  assert.equal(result.beforeFragment, "第一段&'\n第二段😀")
  assert.equal(result.afterFragment, edit.content)
  assert.equal(result.newContent, '<p>新的正文。</p><p>第二段😀。</p>')
  assert.throws(() => computeChapterHtmlEdit('<p>原文</p>', { operation: 'replace', content: '新文' }), /requires search/)
})

test('短文直接计算，长文在后台完成，两条路径结果一致', async () => {
  const sourceUrl = new URL('../../../chapter-edit-worker.ts', import.meta.url).href
  const source = `
    const { registerHooks } = require('node:module');
    const { existsSync } = require('node:fs');
    registerHooks({ resolve(specifier, context, nextResolve) {
      if (specifier.startsWith('.') && context.parentURL) {
        const url = new URL(specifier + '.ts', context.parentURL);
        if (existsSync(url)) return nextResolve(url.href, context);
      }
      return nextResolve(specifier, context);
    }});
    import(${JSON.stringify(sourceUrl)});
  `
  let workers = 0
  const execute = createChapterEditExecutor((workerData) => {
    workers++
    return new Worker(source, { eval: true, workerData })
  })
  assert.deepEqual(await execute('<p>原文</p>', edit), computeChapterHtmlEdit('<p>原文</p>', edit))
  assert.equal(workers, 0)
  let timerFired = false
  const heartbeat = setTimeout(() => { timerFired = true }, 0)
  try {
    assert.deepEqual(await execute(longHtml, edit), computeChapterHtmlEdit(longHtml, edit))
    assert.equal(workers, 1)
    assert.equal(timerFired, true, '后台计算期间主线程应能处理定时器')
  } finally {
    clearTimeout(heartbeat)
  }
})

test('停止长文计算会终止线程，晚到结果和异常不能使任务重新成功', async () => {
  const worker = new TestWorker()
  const execute = createChapterEditExecutor(() => worker)
  const controller = new AbortController()
  const pending = execute(longHtml, edit, controller.signal)
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  worker.emit('message', { ok: true, result: computeChapterHtmlEdit('<p>原文</p>', edit) })
  worker.emit('error', new Error('late error'))
  worker.emit('exit', 1)
  assert.equal(worker.terminated, 1)
})

test('已停止的任务不启动线程，也不计算短文', async () => {
  const execute = createChapterEditExecutor(() => { throw new Error('不应启动线程') })
  const signal = AbortSignal.abort()
  await assert.rejects(execute(longHtml, edit, signal), { name: 'AbortError' })
  await assert.rejects(execute('', edit, signal), { name: 'AbortError' })
})

test('线程成功退出但未返回结果时明确失败，不永久等待', async () => {
  const worker = new TestWorker()
  const pending = createChapterEditExecutor(() => worker)(longHtml, edit)
  worker.emit('exit', 0)
  await assert.rejects(pending, /提前退出/)
  assert.equal(worker.terminated, 1)
})

test('后台定位错误保留原消息，仍可由暂存工具恢复处理', async () => {
  const worker = new TestWorker()
  const pending = createChapterEditExecutor(() => worker)(longHtml, edit)
  worker.emit('message', { ok: false, error: 'Could not find target text: "原文"' })
  await assert.rejects(pending, /Could not find target text:/)
  assert.equal(worker.terminated, 1)
})

test('后台超时会释放线程并报告正文未写回', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const worker = new TestWorker()
  const pending = createChapterEditExecutor(() => worker)(longHtml, edit)
  t.mock.timers.tick(30_000)
  await assert.rejects(pending, /计算超时，正文未写回/)
  assert.equal(worker.terminated, 1)
})
