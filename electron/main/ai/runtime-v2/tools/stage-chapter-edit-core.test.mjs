import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && context.parentURL) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL)
      if (existsSync(candidate)) return nextResolve(candidate.href, context)
    }
    return nextResolve(specifier, context)
  }
})
const { StagedChangesStore } = await import('../staged-changes-store.ts')
const { makeStageChapterEditToolCore } = await import('./stage-chapter-edit-core.ts')
const { computeChapterHtmlEdit } = await import('../../agent/tools/chapter-edit-core.ts')
const { chapterHtmlToText } = await import('../../agent/tools/chapter-html-edit.ts')
const { applyChapterProposal } = await import('../chapter-proposal.ts')

const chapters = [
  { id: 'chapter-1', title: '第一章 雨夜', summary: '', status: 'draft', wordCount: 10 },
  { id: 'chapter-2', title: '第二章 入城', summary: '', status: 'draft', wordCount: 12 }
]

const base = '<p>起风了。</p><p>屋里依旧暖和。</p><p>他说了句旧台词。</p>'

function makeDataAccess(calls = []) {
  return {
    async readChapterFromDb(_projectId, chapterId) {
      return chapters.find((chapter) => chapter.id === chapterId) ?? null
    },
    async listProjectChapters() {
      return chapters
    },
    async computeChapterEdit(projectId, chapterId, edit, overrideContent) {
      calls.push({ projectId, chapterId, edit, overrideContent })
      const oldContent = overrideContent ?? base
      return {
        ...computeChapterHtmlEdit(oldContent, edit),
        oldContent,
        chapterTitle: chapters.find((chapter) => chapter.id === chapterId)?.title ?? chapterId
      }
    }
  }
}

function makeTool(options = {}) {
  const calls = []
  const { tool, outcome } = makeStageChapterEditToolCore({
    sessionId: 'session-1',
    turnId: 'turn-1',
    projectId: 'project-1',
    dataAccess: options.dataAccess ?? makeDataAccess(calls),
    currentChapterId: options.currentChapterId
  })
  return { tool, proposals: () => outcome().proposals, outcome, calls }
}

async function runTool(tool, input) {
  return tool.handler(input, {
    signal: new AbortController().signal,
    projectId: 'project-1'
  })
}

test('按章节序号定位目标并写入暂存变更', async () => {
  const { tool, proposals, calls } = makeTool()

  const result = await runTool(tool, {
    chapter_id: '第二章',
    operation: 'append',
    content: '新增一段',
    reason: '补足入城氛围'
  })

  assert.equal(result.isError, undefined)
  const changes = proposals()
  assert.equal(changes.length, 1)
  assert.equal(changes[0].entityId, 'chapter-2')
  assert.equal(changes[0].entityTitle, '第二章 入城')
  assert.equal(changes[0].reason, '补足入城氛围')
  assert.equal(calls[0].edit.revision.id, changes[0].id)
  assert.equal(calls[0].edit.revision.turnId, 'turn-1')
  assert.equal(calls[0].edit.revision.reason, '补足入城氛围')
  assert.match(calls[0].edit.revision.color, /^#[0-9A-F]{6}$/)
})

test('章节面板禁止暂存当前章节之外的修改', async () => {
  const { tool, proposals } = makeTool({ currentChapterId: 'chapter-1' })

  const result = await runTool(tool, {
    chapter_id: '第二章',
    operation: 'append',
    content: '不该写入',
    reason: '跨章节测试'
  })

  assert.equal(result.isError, true)
  assert.match(result.content, /只能修改当前章节/)
  assert.equal(proposals().length, 0)
})

test('整章重写使用 replace_all，无需提供 search', async () => {
  const { tool, proposals } = makeTool({ currentChapterId: 'chapter-1' })
  const operationSchema = tool.definition.inputSchema.properties.operation

  assert.ok(operationSchema.enum.includes('replace_all'))
  const result = await runTool(tool, {
    operation: 'replace_all',
    content: '整章新正文',
    reason: '按拆章方案重写本章'
  })

  assert.equal(result.isError, undefined)
  assert.equal(proposals().length, 1)
  assert.equal(proposals()[0].after, '整章新正文')
})

test('局部 replace 缺少 search 时仍拒绝，避免误覆盖整章', async () => {
  const { tool, proposals } = makeTool({ currentChapterId: 'chapter-1' })
  const result = await runTool(tool, {
    operation: 'replace',
    content: '不能被当成整章正文',
    reason: '参数遗漏测试'
  })

  assert.equal(result.isError, true)
  assert.equal(result.content, 'replace 需要提供 search。')
  assert.equal(proposals().length, 0)
})

test('多处修改共享原文，删除前一项后仍可单独写回后一项', async () => {
  const { tool, proposals, calls } = makeTool({ currentChapterId: 'chapter-1' })
  await Promise.all([
    runTool(tool, { operation: 'replace', search: '起风了', content: '大风骤起', reason: '补足氛围' }),
    runTool(tool, { operation: 'replace', search: '旧台词', content: '短句', reason: '精简台词' })
  ])
  const stagedStore = new StagedChangesStore()
  const [first, second] = proposals().map((proposal) => stagedStore.add(proposal))
  assert.ok(first && second)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].overrideContent, undefined)
  assert.match(chapterHtmlToText(calls[1].overrideContent), /大风骤起/)
  assert.equal(first.chapterHtml.old, base)
  assert.equal(second.chapterHtml.old, base)
  assert.equal(second.before, '旧台词')
  assert.equal(second.after, '短句')
  stagedStore.accept([second.id])
  assert.deepEqual(stagedStore.reject([first.id]).map((item) => item.id), [first.id])
  assert.equal(stagedStore.get(second.id).status, 'accepted')
  let current = base
  const results = await stagedStore.commit(async (change) => {
    current = applyChapterProposal(current, change.chapterHtml)
    return { changeId: change.id, ok: current !== null }
  }, { sessionId: 'session-1' })
  assert.deepEqual(results, [{ changeId: second.id, ok: true }])
  assert.equal(chapterHtmlToText(current), '起风了。\n屋里依旧暖和。\n他说了句短句。')

  const combined = applyChapterProposal(applyChapterProposal(base, first.chapterHtml), second.chapterHtml)
  assert.equal(chapterHtmlToText(combined), '大风骤起。\n屋里依旧暖和。\n他说了句短句。')
  assert.equal(applyChapterProposal(applyChapterProposal(base, second.chapterHtml), first.chapterHtml), combined)
  assert.equal(applyChapterProposal(base.replace('旧台词', '作者手改'), second.chapterHtml), null)
  assert.match(applyChapterProposal(base.replace('暖和', '温暖'), second.chapterHtml), /温暖/)
})

test('在新增内容上继续编辑合成一个提案', async () => {
  const { tool, proposals } = makeTool({ currentChapterId: 'chapter-1' })
  await runTool(tool, { operation: 'append', content: '刚新增的台词', reason: '补一句台词' })
  await runTool(tool, { operation: 'replace', search: '刚新增的台词', content: '润色过的台词', reason: '润色' })
  const [proposal] = proposals()
  assert.equal(proposals().length, 1)
  assert.equal(proposal.before, '')
  assert.equal(proposal.after, '润色过的台词')
  assert.equal(proposal.reason, '补一句台词；润色')
  assert.equal(chapterHtmlToText(applyChapterProposal(base, proposal.chapterHtml)), chapterHtmlToText(base) + '\n润色过的台词')
})

test('同一处已有文字反复修改时展示原句和最终结果', async () => {
  const { tool, proposals } = makeTool({ currentChapterId: 'chapter-1' })
  await runTool(tool, { operation: 'replace', search: '屋里依旧暖和', content: '屋里仍和暖', reason: '润色整句' })
  await runTool(tool, { operation: 'replace', search: '和暖', content: '温暖', reason: '调整用词' })
  assert.deepEqual(proposals().map(({ before, after }) => [before, after]), [['依旧暖和', '仍温暖']])
})

test('用已修改的前一句定位后一句，仍生成两张可分别写回的卡片', async () => {
  const original = '<p>他坐下。灯熄了。</p>'
  const dataAccess = makeDataAccess()
  dataAccess.computeChapterEdit = async (_projectId, _chapterId, edit, oldContent = original) => ({
    ...computeChapterHtmlEdit(oldContent, edit), oldContent, chapterTitle: '第一章'
  })
  const { tool, proposals } = makeTool({ currentChapterId: 'chapter-1', dataAccess })
  await runTool(tool, { operation: 'replace', search: '他坐下。', content: '他起身。', reason: '动作' })
  await runTool(tool, { operation: 'replace', search: '他起身。灯熄了。', content: '他起身。灯亮了。', reason: '灯光' })
  const [action, light] = proposals()
  assert.equal(proposals().length, 2)
  assert.equal(chapterHtmlToText(applyChapterProposal(original, light.chapterHtml)), '他坐下。灯亮了。')
  const both = applyChapterProposal(applyChapterProposal(original, action.chapterHtml), light.chapterHtml)
  assert.equal(chapterHtmlToText(both), '他起身。灯亮了。')
  assert.equal(applyChapterProposal(applyChapterProposal(original, light.chapterHtml), action.chapterHtml), both)
})

test('几处独立编辑与章末追加可以按任意顺序写回', async () => {
  const { tool, proposals } = makeTool({ currentChapterId: 'chapter-1' })
  await runTool(tool, { operation: 'replace', search: '起风了', content: '下雨了', reason: '改开头' })
  await runTool(tool, { operation: 'replace', search: '他说了句旧台词。', content: '他只是点了点头。', reason: '改结尾' })
  await runTool(tool, { operation: 'append', content: '章末附注', reason: '追加' })
  const [opening, lastLine, appendix] = proposals()
  assert.equal(proposals().length, 3)
  const apply = (content, proposal) => applyChapterProposal(content, proposal.chapterHtml)
  const both = apply(apply(apply(base, opening), lastLine), appendix)
  assert.equal(chapterHtmlToText(both), '下雨了。\n屋里依旧暖和。\n他只是点了点头。\n章末附注')
  assert.equal(apply(apply(apply(base, appendix), opening), lastLine), both)
})

test('只有一个原段落时，识别不出被挪到新增段落的旧句', () => {
  const original = '<p>旧句</p>'
  const current = '<p>作者新句</p><p>旧句</p>'
  assert.equal(applyChapterProposal(current, { old: original, new: '缩写', range: { start: 3, end: 5 } }), null)
})

test('跨过早先修订标记并接着修改时，合并的片段保留有效 HTML', async () => {
  const { tool, proposals } = makeTool({ currentChapterId: 'chapter-1' })
  await runTool(tool, { operation: 'replace', search: '旧台词', content: '完全不同的说法', reason: '换一句台词' })
  await runTool(tool, { operation: 'replace', search: '说法。', content: '表达！', reason: '调整结尾' })
  assert.equal(proposals().length, 1)
  const result = applyChapterProposal(base, proposals()[0].chapterHtml)
  assert.match(result, /完全不同的<\/mark>/)
  assert.equal(chapterHtmlToText(result), '起风了。\n屋里依旧暖和。\n他说了句完全不同的表达！')
  assert.equal((result.match(/<mark\b/g) ?? []).length, (result.match(/<\/mark>/g) ?? []).length)
})

test('计算期间停止后不新增暂存，也不污染下一次编辑的虚拟正文', async () => {
  const calls = []
  const dataAccess = makeDataAccess(calls)
  const original = dataAccess.computeChapterEdit
  let release
  let notifyStarted
  const waiting = new Promise((resolve) => { release = resolve })
  const started = new Promise((resolve) => { notifyStarted = resolve })
  const controller = new AbortController()
  dataAccess.computeChapterEdit = async (...args) => {
    assert.ok(args[4] instanceof AbortSignal)
    notifyStarted()
    await waiting
    return original(...args)
  }
  const { tool, proposals } = makeTool({ currentChapterId: 'chapter-1', dataAccess })
  const input = { operation: 'append', content: '新增正文', reason: '测试停止' }
  const pending = tool.handler(input, { projectId: 'project-1', signal: controller.signal })
  await started
  controller.abort()
  release()
  const result = await pending
  assert.equal(result.isError, true)
  assert.equal(proposals().length, 0)
  await runTool(tool, input)
  assert.equal(calls[1].overrideContent, undefined)
  assert.equal(proposals().length, 1)
})
