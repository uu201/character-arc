import { parentPort, workerData } from 'node:worker_threads'
import { computeChapterHtmlEdit } from './ai/agent/tools/chapter-edit-core'
import type { ChapterEdit } from './ai/agent/tools/chapter-edit-core'

const { oldContent, edit } = workerData as { oldContent: string; edit: ChapterEdit }
try {
  parentPort?.postMessage({ ok: true, result: computeChapterHtmlEdit(oldContent, edit) })
} catch (error) {
  parentPort?.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) })
}
