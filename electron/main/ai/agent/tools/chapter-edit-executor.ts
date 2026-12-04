import { Worker } from 'node:worker_threads'
import { computeChapterHtmlEdit } from './chapter-edit-core'
import type { ChapterEdit, ChapterHtmlEditResult } from './chapter-edit-core'

type WorkerRequest = { oldContent: string; edit: ChapterEdit }
type WorkerResponse = { ok: true; result: ChapterHtmlEditResult } | { ok: false; error: string }
const WORKER_THRESHOLD = 20_000
const WORKER_TIMEOUT_MS = 30_000

export function createChapterEditExecutor(
  createWorker: (request: WorkerRequest) => Worker = (workerData) =>
    new Worker(new URL('./chapter-edit-worker.js', import.meta.url), { workerData })
): (oldContent: string, edit: ChapterEdit, signal?: AbortSignal) => Promise<ChapterHtmlEditResult> {
  return async (oldContent, edit, signal) => {
    signal?.throwIfAborted()
    if (oldContent.length + edit.content.length < WORKER_THRESHOLD) {
      return computeChapterHtmlEdit(oldContent, edit)
    }
    return new Promise((resolve, reject) => {
      const worker = createWorker({ oldContent, edit })
      let settled = false
      const finish = (error?: unknown, result?: ChapterHtmlEditResult): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        // Keep error/exit listeners until termination; settled ignores late events.
        void worker.terminate().catch(() => {})
        if (error !== undefined) reject(error)
        else resolve(result!)
      }
      const onAbort = (): void => finish(signal?.reason ?? new DOMException('章节编辑已停止', 'AbortError'))
      const timer = setTimeout(() => finish(new Error('章节编辑计算超时，正文未写回，请重试。')), WORKER_TIMEOUT_MS)
      signal?.addEventListener('abort', onAbort, { once: true })
      worker.once('message', (message: WorkerResponse) => {
        if (signal?.aborted) onAbort()
        else if (message.ok) finish(undefined, message.result)
        else finish(new Error(message.error))
      })
      worker.once('error', (error) => finish(error))
      worker.once('exit', (code) => finish(new Error(`章节编辑线程提前退出，代码 ${code}，正文未写回。`)))
      if (signal?.aborted) onAbort()
    })
  }
}

export const executeChapterEdit = createChapterEditExecutor()
