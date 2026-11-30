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

async function assistantHarness(status = 'done') {
  const checkpoint = { goal: '修改三个设定', turnIds: ['turn-1'], steps: [
    { id: 'one', title: '设定一', status: 'staged', changeIds: ['change-1'] },
    { id: 'two', title: '设定二', status: 'pending', changeIds: [] },
    { id: 'three', title: '设定三', status: 'pending', changeIds: [] }
  ] }
  const events = [
    { kind: 'task_checkpoint', seq: 0, checkpoint },
    { kind: 'resumable', seq: 1, label: '继续剩余 2 项', prompt: '继续原任务', reason: '还有 2 项未实际暂存' }
  ]
  let sent
  const api = {
    onEvent: () => () => {},
    sessionList: async () => [{ id: 'session-1', title: '批量任务' }],
    sessionLoad: async () => ({ turns: [{ id: 'turn-1', sessionId: 'session-1', userMessage: checkpoint.goal,
      assistantMessage: '已暂存一项', status, createdAt: '2026-11-30T00:00:00.000Z' }],
      events: events.map((event) => ({ turnId: 'turn-1', kind: event.kind, seq: event.seq, payloadJson: JSON.stringify(event) })) }),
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
  return { assistant, getSent: () => sent }
}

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
