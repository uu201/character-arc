import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { ref } from 'vue'
import * as Vue from 'vue'
import ts from 'typescript'
import * as runtime from '../../../../electron/shared/assistant-runtime.ts'

test('Vue Skill 策略必须在调用 ContextBridge 前转换为可克隆载荷', async () => {
  const reactivePolicy = ref({ mode: 'auto', skillIds: [] }).value
  assert.throws(() => structuredClone(reactivePolicy), /could not be cloned/)

  const plainPolicy = JSON.parse(JSON.stringify(reactivePolicy))
  assert.deepEqual(structuredClone(plainPolicy), { mode: 'auto', skillIds: [] })

  const source = await readFile(new URL('../../composables/useAssistant.ts', import.meta.url), 'utf8')
  assert.match(source, /A\.turnSend\(toIpcPayload\(\{/)
})

async function assistantHarness(status = 'done', extraEvents = []) {
  const checkpoint = { goal: '修改三个设定', turnIds: ['turn-1'], steps: [
    { id: 'one', title: '设定一', status: 'staged', changeIds: ['change-1'] },
    { id: 'two', title: '设定二', status: 'pending', changeIds: [] },
    { id: 'three', title: '设定三', status: 'pending', changeIds: [] }
  ] }
  const events = [
    { kind: 'task_checkpoint', seq: 0, checkpoint },
    { kind: 'resumable', seq: 1, label: '继续剩余 2 项', prompt: '继续原任务', reason: '还有 2 项未实际暂存' },
    ...extraEvents
  ]
  let sent, push
  const api = {
    onEvent: (callback) => { push = callback; return () => {} },
    sessionList: async () => [{ id: 'session-1', title: '批量任务' }],
    sessionLoad: async () => ({ turns: [{ id: 'turn-1', sessionId: 'session-1', userMessage: checkpoint.goal,
      assistantMessage: '已暂存一项', status, createdAt: '2026-11-30T00:00:00.000Z' }],
      events: events.map((event) => ({ turnId: 'turn-1', kind: event.kind, seq: event.seq, createdAt: event.createdAt, payloadJson: JSON.stringify(event) })) }),
    stageList: async () => [],
    turnSend: async (payload) => { sent = payload; return { turnId: 'turn-2' } }
  }
  const store = { projects: [{ id: 'project-1' }], persistenceError: null,
    persistWorkspace: async () => {}, flushAppSettings: async () => true }
  const dependencies = {
    vue: { ...Vue, watch() {}, onBeforeUnmount() {} },
    '@/stores/app': { useAppStore: () => store },
    '@/features/assistant/selectionPrompt': { parseSelectionPrompt: () => null },
    '@/utils/ipcPayload': { toIpcPayload: (value) => JSON.parse(JSON.stringify(value)) },
    '@shared/assistant-runtime': runtime
  }
  const source = await readFile(new URL('../../composables/useAssistant.ts', import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  })
  const exports = {}
  new Function('require', 'exports', 'window', outputText)((name) => {
    if (!(name in dependencies)) throw new Error(`未提供的测试依赖：${name}`)
    return dependencies[name]
  }, exports, { characterArc: { assistant: api } })
  const assistant = exports.useAssistant({ projectId: () => 'project-1',
    surface: { id: 'global-page', scope: 'project', maxSteps: 16, autoCommit: false } })
  await assistant.reloadSessions()
  return { assistant, getSent: () => sent, push: (event) => push({ sessionId: 'session-1', turnId: 'turn-1', event }) }
}

test('生成时按真实事件切换状态，输出正文后不会闪回轮次提示', async () => {
  const { assistant, push } = await assistantHarness('streaming')
  const message = () => assistant.messages.value[0]
  push({ kind: 'agent_status', seq: 2, message: '正在思考...' })
  assert.equal(message().streamingPhase, 'waiting')
  assert.equal(message().activityText, '正在思考')
  push({ kind: 'reasoning', seq: 3, delta: '分析资料' })
  assert.equal(message().streamingPhase, 'reasoning')
  push({ kind: 'chunk', seq: 4, delta: '我先核对现有章节。' })
  assert.equal(message().streamingPhase, 'writing')
  for (const id of ['a', 'b']) push({ kind: 'tool_use_start', seq: id === 'a' ? 5 : 6, toolUseId: id, toolName: 'read_chapter', args: {} })
  push({ kind: 'tool_result', seq: 7, toolUseId: 'a', content: '第一章', durationMs: 10, isError: false })
  assert.equal(message().streamingPhase, 'tools')
  push({ kind: 'tool_result', seq: 8, toolUseId: 'b', content: '第二章', durationMs: 20, isError: false })
  push({ kind: 'agent_status', seq: 9, message: '第 2 轮推理...' })
  assert.equal(message().streamingPhase, 'waiting')
  assert.equal(message().activityText, '正在思考')
  push({ kind: 'chunk', seq: 10, delta: '已读完两章。' })
  push({ kind: 'agent_status', seq: 11, message: '第 3 轮推理...' })
  assert.equal(message().streamingPhase, 'writing')
  assert.equal(message().activityText, undefined)
  push({ kind: 'done', seq: 12, content: '已读完两章。' })
  assert.equal(message().streamingPhase, undefined)
  assert.equal(message().status, 'done')
})

test('同一轮跨步骤的读取、技能和暂存命令按实际顺序汇总，保留每条结果', async () => {
  const events = []
  const tools = ['list_chapters', 'read_project_data', 'skill_load', 'search_project', 'read_chapter', 'stage_worldview']
  for (const [index, toolName] of tools.entries()) {
    const toolUseId = 'call-' + index
    events.push({ kind: 'agent_status', seq: events.length + 2, message: '正在处理' })
    if (index === 1 || index === 3) events.push({ kind: 'reasoning', seq: events.length + 2, delta: '核对' + index })
    events.push({ kind: 'tool_use_start', seq: events.length + 2, toolUseId, toolName, args: {} })
    events.push({ kind: 'tool_result', seq: events.length + 2, toolUseId, content: '结果' + index, isError: index === 3, durationMs: 1 })
  }
  const { assistant } = await assistantHarness('done', events)
  const message = assistant.messages.value[0]
  const groups = message.flowBlocks.filter((block) => block.kind === 'commands')
  assert.deepEqual(message.flowBlocks.filter((block) => block.kind === 'reasoning').map((block) => block.content), ['核对1\n\n核对3'])
  assert.equal(groups.length, 1)
  assert.deepEqual(groups[0].commands.map((call) => call.toolName), tools)
  assert.deepEqual(groups[0].commands.map((call) => call.resultPreview), tools.map((_, i) => '结果' + i))
  assert.equal(groups[0].commands[3].status, 'error')
  assert.deepEqual(message.toolCalls.map((call) => call.toolName), tools)
})

test('回放保留工具前后的文字、去重暂存项，耗时只计算到终态', async () => {
  const { assistant } = await assistantHarness('done', [
    { kind: 'chunk', seq: 2, delta: '我会先核对人物。' },
    { kind: 'tool_use_start', seq: 3, toolName: 'stage_character', toolUseId: 's1', args: {} },
    { kind: 'staged_change', seq: 4, changeId: 'change-1' },
    { kind: 'tool_result', seq: 5, toolUseId: 's1', content: '已暂存', isError: false, durationMs: 1 },
    { kind: 'staged_change', seq: 6, changeId: 'change-1' },
    { kind: 'chunk', seq: 7, delta: '已暂存一项。' },
    { kind: 'done', seq: 8, content: '已暂存一项。', createdAt: '2026-11-30T00:03:48.000Z' },
    { kind: 'staged_change_updated', seq: 9, changeId: 'change-1', status: 'committed', createdAt: '2026-11-30T00:09:00.000Z' }
  ])
  const message = assistant.messages.value[0]
  assert.deepEqual(message.flowBlocks.map((block) => block.kind), ['assistant', 'commands', 'assistant'])
  assert.deepEqual(message.stagedChangeIds, ['change-1'])
  assert.equal(message.elapsedMs, 228000)
  assert.equal(message.assistantMessage, '已暂存一项。')
})

test('工具执行后的核验正文替换旧声明，回放保留工具失败记录', async () => {
  const { assistant } = await assistantHarness('done', [
    { kind: 'chunk', seq: 2, delta: '已经全部读完。' },
    { kind: 'tool_use_start', seq: 3, toolName: 'read_project_data', toolUseId: 'r1', args: {} },
    { kind: 'tool_result', seq: 4, toolUseId: 'r1', content: '读取上限', isError: true, durationMs: 1 },
    { kind: 'done', seq: 5, content: '仍有一项未读。' }
  ])
  const message = assistant.messages.value[0]
  assert.equal(message.assistantMessage, '仍有一项未读。')
  assert.deepEqual(message.flowBlocks.map((block) => block.kind), ['commands', 'assistant'])
  assert.equal(message.toolCalls[0].status, 'error')
})

test('补读报错后回放保留回复正文和独立的错误提示', async () => {
  const draft = '建议宋砚承担情节转折。'
  const error = '模型连接中断\n【通读核验】已完整覆盖 52/53 条。'
  const { assistant } = await assistantHarness('error', [
    { kind: 'agent_status', seq: 2, message: '正在补读未覆盖的设定…' },
    { kind: 'chunk', seq: 3, delta: '许星可以从调查线切入。' },
    { kind: 'error', seq: 4, error, content: draft + '\n\n许星可以从调查线切入。' }
  ])
  const message = assistant.messages.value[0]
  assert.equal(message.assistantMessage, draft + '\n\n许星可以从调查线切入。')
  assert.equal(message.flowBlocks[0].content, message.assistantMessage)
  assert.equal(message.error, error.replace('\n', ' '))
})

test('全局助手回放实际未完成任务时展示继续入口，不再被项目作用域屏蔽', async () => {
  const { assistant } = await assistantHarness()
  assert.equal(assistant.messages.value[0].resumable.label, '继续剩余 2 项')
})

test('点击继续时通过真实发送入口携带来源轮次，且 IPC 载荷可克隆', async () => {
  const { assistant, getSent } = await assistantHarness()
  await assistant.continueWithPrompt('继续原任务', 'turn-1')
  const payload = getSent()
  assert.equal(payload.resumeOfTurnId, 'turn-1')
  assert.equal(payload.sessionId, 'session-1')
  assert.equal(payload.userMessage, '继续原任务')
  assert.deepEqual(structuredClone(payload), payload)
})

test('流式任务按检查点显示实际暂存进度', async () => {
  const { assistant } = await assistantHarness('streaming')
  assert.equal(assistant.messages.value[0].activityText, '任务进度：已暂存 1/3 项')
})
