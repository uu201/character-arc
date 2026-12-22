import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { registerHooks, createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import ts from 'typescript'
import * as shared from '../../../shared/assistant-runtime.ts'
import { createClarificationTool, createSkillInteractionTools, resolveSkillUserInput } from './skill-interaction.ts'

registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('@shared/')) return nextResolve(new URL(`../../../shared/${specifier.slice(8)}.ts`, import.meta.url).href, context)
  if (specifier.startsWith('.') && context.parentURL && !/\.[cm]?[jt]s$/.test(specifier)) {
    const candidate = new URL(`${specifier}.ts`, context.parentURL)
    if (existsSync(candidate)) return nextResolve(candidate.href, context)
  }
  return nextResolve(specifier, context)
} })
const { ConversationManager, initAssistantRuntimeSchema } = await import('./conversation-manager.ts')
const taskCheckpointModule = await import('./task-checkpoint.ts')
const require = createRequire(import.meta.url)

function setup(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec("CREATE TABLE projects (id TEXT PRIMARY KEY) STRICT; INSERT INTO projects VALUES ('project-1');")
  initAssistantRuntimeSchema(db)
  const cm = new ConversationManager(db)
  const session = cm.createSession({ projectId: 'project-1', surfaceId: 'global-page', title: '交互测试' })
  const turn = cm.createTurn({ sessionId: session.id, userMessage: '帮我开一本长篇小说' })
  cm.appendEvent(turn.id, { kind: 'skill_plan', seq: 0, mode: 'only', items: [{ id: 'story-long-write', name: '长篇写作', state: 'injected' }] })
  const tools = createSkillInteractionTools({
    goal: turn.userMessage, isSkillAllowed: (id) => id === 'story-long-write',
    onQuestion: (request) => cm.appendEvent(turn.id, { kind: 'user_input_requested', seq: 0, request }),
    onStep: (step) => cm.appendEvent(turn.id, { kind: 'skill_workflow', seq: 0, step })
  })
  return { db, cm, session, turn, ask: tools[0], progress: tools[1] }
}
const questionInput = {
  skill_id: 'story-long-write', step: '确认题材', questions: [{
    id: 'genre', question: '想写哪类故事？', options: [{ label: '玄幻', description: '成长冒险' }, { label: '都市', description: '现实生活' }]
  }]
}
function getRequest(cm, turnId) {
  return cm.listEvents(turnId).map((event) => JSON.parse(event.payloadJson)).find((event) => event.kind === 'user_input_requested').request
}

test('数据库回放恢复问题、选项和步骤；用户回答恢复目标与原技能策略', async (t) => {
  const { db, cm, session, turn, ask, progress } = setup(t)
  await progress.handler({ skill_id: 'story-long-write', step_id: 'genre', title: '确认题材', status: 'running' })
  await ask.handler(questionInput)
  cm.updateTurnStatus(turn.id, 'done', '等待选择')
  const reloaded = new ConversationManager(db)
  const request = getRequest(reloaded, turn.id)
  assert.equal(request.questions[0].options.length, 2)
  const resumed = resolveSkillUserInput(reloaded, session.id, { turnId: turn.id, requestId: request.id, answers: { genre: '玄幻' } })
  assert.match(resumed.context, /帮我开一本长篇小说/)
  assert.match(resumed.context, /用户回答：玄幻/)
  assert.equal(resumed.steps[0].status, 'running')
  assert.deepEqual(resumed.skillPolicy, { mode: 'only', skillIds: ['story-long-write'] })
})

test('刷新后只恢复已注入和已加载的技能，未使用的自动候选不会变成强制技能', async (t) => {
  const { db, cm, session, turn } = setup(t)
  cm.appendEvent(turn.id, { kind: 'skill_plan', seq: 0, mode: 'auto', items: [
    { id: 'story-long-write', name: '长篇写作', state: 'candidate' },
    { id: 'novel-core', name: '基础规则', state: 'injected' },
    { id: 'novel-worldbuilding', name: '世界观设计', state: 'loaded' }
  ] })
  const tools = createSkillInteractionTools({ goal: turn.userMessage,
    isSkillAllowed: (id) => id === 'novel-worldbuilding',
    onQuestion: (request) => cm.appendEvent(turn.id, { kind: 'user_input_requested', seq: 0, request }),
    onStep: () => {}
  })
  await tools[0].handler({ ...questionInput, skill_id: 'novel-worldbuilding' })
  cm.updateTurnStatus(turn.id, 'done', '等待选择')
  const reloaded = new ConversationManager(db)
  const request = getRequest(reloaded, turn.id)
  const resumed = resolveSkillUserInput(reloaded, session.id, { turnId: turn.id, requestId: request.id, answers: { genre: '玄幻' } })
  assert.deepEqual(resumed.skillPolicy, { mode: 'only', skillIds: ['novel-core', 'novel-worldbuilding'] })
  assert.match(resumed.context, /技能：novel-worldbuilding/)
  assert.match(resumed.context, /用户回答：玄幻/)
})

test('跨会话、缺答、过期、重复回答和未授权技能均不会推进流程', async (t) => {
  const { cm, session, turn, ask } = setup(t)
  await ask.handler(questionInput)
  cm.updateTurnStatus(turn.id, 'done', '等待选择')
  const request = getRequest(cm, turn.id)
  const answer = { turnId: turn.id, requestId: request.id, answers: { genre: '玄幻' } }
  assert.throws(() => resolveSkillUserInput(cm, 'other-session', answer), /不属于/)
  assert.throws(() => resolveSkillUserInput(cm, session.id, { ...answer, requestId: 'stale' }), /过期/)
  assert.throws(() => resolveSkillUserInput(cm, session.id, { ...answer, answers: {} }), /回答.*不能为空/)
  await assert.rejects(ask.handler({ ...questionInput, skill_id: 'other-skill' }), /不在本轮/)
  await assert.rejects(ask.handler({ ...questionInput, questions: [] }), /1–4/)
  cm.appendEvent(turn.id, { kind: 'user_input_answered', seq: 0, requestId: request.id, answers: answer.answers, responseTurnId: 'next-turn' })
  assert.throws(() => resolveSkillUserInput(cm, session.id, answer), /已经提交/)
})

test('流程第二次暂停后仍保留此前已确认的选择和完成步骤', async (t) => {
  const { cm, session, turn, ask } = setup(t)
  await ask.handler(questionInput)
  cm.updateTurnStatus(turn.id, 'done', '等待选择')
  const request = getRequest(cm, turn.id)
  const first = resolveSkillUserInput(cm, session.id, { turnId: turn.id, requestId: request.id, answers: { genre: '玄幻' } })
  const next = cm.createTurn({ sessionId: session.id, userMessage: '玄幻' })
  cm.appendEvent(next.id, { kind: 'user_input_requested', seq: 0, request: {
    ...request, id: 'question-two', step: '确认视角', decisions: first.decisions,
    steps: [{ skillId: 'story-long-write', id: 'genre', title: '确认题材', status: 'completed' }],
    questions: [{ id: 'pov', question: '采用什么叙述视角？', options: [] }]
  } })
  cm.updateTurnStatus(next.id, 'done', '等待视角')
  const second = resolveSkillUserInput(cm, session.id, { turnId: next.id, requestId: 'question-two', answers: { pov: '第三人称，限制主角视角' } })
  assert.equal(second.decisions.length, 2)
  assert.match(second.context, /用户回答：玄幻/)
  assert.match(second.context, /第三人称，限制主角视角/)
  assert.equal(second.steps[0].status, 'completed')
})

function ipcHarness(cm, db, planGate = async () => {}, runtime = {}) {
  const handlers = new Map()
  const pushed = []
  const captured = {}
  class Loop {
    async run(options) {
      captured.loop = options
      const turn = cm.createTurn({ sessionId: options.session.id, userMessage: options.turnInput.userMessage })
      options.onTurnCreated(turn.id)
      const result = { turnId: turn.id, finalText: '继续流程', status: 'done', toolCalls: [], agentIterations: 1, ...runtime.result }
      cm.updateTurnStatus(turn.id, result.status, result.finalText)
      return result
    }
  }
  const dependencies = {
    electron: { ipcMain: { handle: (name, handler) => handlers.set(name, handler) } },
    '@shared/assistant-runtime': shared,
    '../runtime/run-meta': { buildRunMeta: () => ({}) },
    './staged-changes-store': { stagedChangesStore: {} },
    './agent-loop': { AgentLoop: Loop },
    './state': { configureRuntimeState() {}, getSharedConversation: async () => cm },
    './commit-result': { finalizeCommitBatch() {} },
    './stage-response': { toStageResponse: (value) => value },
    './skill-interaction': { resolveSkillUserInput },
    './task-checkpoint': taskCheckpointModule
  }
  const { outputText } = ts.transpileModule(readFileSync(new URL('./ipc.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  })
  const exports = {}
  new Function('require', 'exports', outputText)((name) => dependencies[name] ?? require(name), exports)
  exports.registerAssistantIpcHandlers({
    ensureDb: async () => db,
    resolveTurnExecutionPlan: async ({ request }) => {
      captured.request = request
      await planGate()
      return { systemPrompt: '系统提示', tools: [], settings: {},
        runtimePlan: { requiresBatching: false, continuationLabel: '继续补充证据', continuationPrompt: '继续上一轮分析', ...runtime.plan },
        evidenceLedger: { snapshot: () => ({ budgetExhausted: false, notes: [], ...runtime.ledger }) },
        skillPlan: { mode: 'only', items: [{ id: 'story-long-write', name: '长篇写作', state: 'injected' }] }
      }
    }
  })
  return { captured, pushed, send: (payload) => handlers.get(shared.ASSISTANT_IPC_CHANNELS.TURN_SEND)({ sender: { send: (_channel, value) => pushed.push(value) } }, payload) }
}

test('真实提交入口验证回答、恢复原技能上下文并将已答状态推回原卡片', async (t) => {
  const { db, cm, session, turn, ask } = setup(t)
  await ask.handler(questionInput)
  cm.updateTurnStatus(turn.id, 'done', '等待选择')
  const request = getRequest(cm, turn.id)
  const harness = ipcHarness(cm, db)
  const payload = { sessionId: session.id, surface: { id: 'global-page', scope: 'project', maxSteps: 8, autoCommit: false },
    userMessage: '玄幻', skillPolicy: { mode: 'off', skillIds: [] },
    userInputResponse: { turnId: turn.id, requestId: request.id, answers: { genre: '玄幻' } }
  }
  const result = await harness.send(payload)
  assert.equal(result.status, 'done')
  assert.deepEqual(harness.captured.request.skillPolicy, { mode: 'only', skillIds: ['story-long-write'] })
  assert.match(harness.captured.loop.systemPrompt, /帮我开一本长篇小说/)
  assert.match(harness.captured.loop.systemPrompt, /用户回答：玄幻/)
  const answered = harness.pushed.find((event) => event.event.kind === 'user_input_answered')
  assert.equal(answered.turnId, turn.id)
  assert.equal(answered.event.responseTurnId, result.turnId)
  await assert.rejects(harness.send(payload), /已经提交/)
})

test('普通澄清卡片可提交选项并恢复原任务，规划只读取实际回答', async (t) => {
  const { db, cm, session } = setup(t)
  const attachments = shared.normalizeTurnAttachments([{
    kind: 'image', ref: 'image:reference', label: '参考图.png', size: 3,
    mimeType: 'image/png', dataUrl: 'data:image/png;base64,AQID'
  }])
  const turn = cm.createTurn({ sessionId: session.id, userMessage: '润色3章内容', attachments })
  cm.appendEvent(turn.id, { kind: 'skill_plan', seq: 0, mode: 'off', items: [] })
  const ask = createClarificationTool({ goal: turn.userMessage,
    onQuestion: (request) => cm.appendEvent(turn.id, { kind: 'user_input_requested', seq: 0, request })
  })
  const question = '润色第3章，还是润色3个章节？'
  await ask.handler({ step: '确认润色范围', question, options: ['第3章', '3个章节，下一步指定范围'] })
  cm.updateTurnStatus(turn.id, 'done', '等待范围确认')
  const request = getRequest(cm, turn.id)
  assert.equal(request.skillId, undefined)
  assert.equal(request.questions[0].options[0].label, '第3章')
  const harness = ipcHarness(cm, db)
  const payload = { sessionId: session.id, surface: { id: 'global-page', scope: 'project', maxSteps: 8, autoCommit: false },
    userMessage: question + '\n第3章', userInputResponse: { turnId: turn.id, requestId: request.id, answers: { clarification: '第3章' } }
  }
  const result = await harness.send(payload)
  assert.equal(result.status, 'done')
  assert.equal(harness.captured.request.userMessage, '第3章')
  assert.deepEqual(harness.captured.request.skillPolicy, { mode: 'off', skillIds: [] })
  assert.deepEqual(harness.captured.loop.turnInput.attachments, attachments)
  assert.equal(harness.captured.loop.turnInput.workflowGoal, '润色3章内容')
  assert.match(harness.captured.loop.systemPrompt, /用户回答：第3章/)
  const answered = harness.pushed.find(({ event }) => event.kind === 'user_input_answered')
  assert.deepEqual(answered.event.answers, { clarification: '第3章' })
  assert.equal(answered.event.responseTurnId, result.turnId)
})

test('连续点击同一请求也只允许一个会话任务进入规划', async (t) => {
  const { db, cm, session } = setup(t)
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const harness = ipcHarness(cm, db, () => gate)
  const payload = { sessionId: session.id, clientRequestId: 'same-click-id',
    surface: { id: 'global-page', scope: 'project', maxSteps: 8, autoCommit: false }, userMessage: '继续' }
  const running = harness.send(payload)
  await assert.rejects(harness.send(payload), /已有正在执行/)
  release()
  assert.equal((await running).status, 'done')
})

test('任务已完成时不因分批标记追加续问提示', async (t) => {
  const { db, cm, session } = setup(t)
  const harness = ipcHarness(cm, db, undefined, { plan: { requiresBatching: true } })
  const result = await harness.send({ sessionId: session.id,
    surface: { id: 'chapter-panel', scope: 'chapter', maxSteps: 16, autoCommit: false },
    userMessage: '请润色全部段落' })
  assert.equal(result.status, 'done')
  assert.equal(harness.pushed.some(({ event }) => event.kind === 'resumable'), false)
  const state = db.prepare('SELECT phase, resumable FROM assistant_turn_states WHERE turn_id = ?').get(result.turnId)
  assert.equal(state.phase, 'done')
  assert.equal(state.resumable, 0)
})

for (const kind of ['读取', '搜索']) {
  test(`${kind}达到自定义上限时续问提示保留实际限制原因`, async (t) => {
    const { db, cm, session } = setup(t)
    const reason = `本次发送的${kind}次数已达上限（6 次）。可在“助手执行上限”中调整。`
    const harness = ipcHarness(cm, db, undefined, { ledger: { budgetExhausted: true, notes: [reason] } })
    const result = await harness.send({ sessionId: session.id,
      surface: { id: 'global-page', scope: 'project', maxSteps: 16, autoCommit: false }, userMessage: '分析项目' })
    const continuation = harness.pushed.find(({ event }) => event.kind === 'resumable')
    assert.equal(continuation.event.reason, reason)
    const state = db.prepare('SELECT phase, resumable FROM assistant_turn_states WHERE turn_id = ?').get(result.turnId)
    assert.equal(state.phase, 'awaiting-continue')
    assert.equal(state.resumable, 1)
  })
}

for (const result of [{ waitingForUser: true }, { status: 'error' }, { status: 'canceled' }]) {
  test(`${JSON.stringify(result)} 不会追加工具预算续问提示`, async (t) => {
    const { db, cm, session } = setup(t)
    const harness = ipcHarness(cm, db, undefined, { result, ledger: { budgetExhausted: true } })
    await harness.send({ sessionId: session.id,
      surface: { id: 'global-page', scope: 'project', maxSteps: 16, autoCommit: false }, userMessage: '分析项目' })
    assert.equal(harness.pushed.some(({ event }) => event.kind === 'resumable'), false)
  })
}

function pendingTask(turnId) {
  return { goal: '修改三个设定', turnIds: [turnId], steps: Array.from({ length: 3 }, (_, index) => ({
    id: `step-${index}`, title: `修改设定${index}`, kind: 'worldview', action: 'update', entityId: `entity-${index}`,
    status: index === 0 ? 'staged' : 'pending', changeIds: index === 0 ? ['change-0'] : []
  })) }
}

test('批量任务部分完成时即使未触及读取预算，也按真实剩余目标提供继续入口', async (t) => {
  const { db, cm, session, turn } = setup(t)
  const taskCheckpoint = pendingTask(turn.id)
  const harness = ipcHarness(cm, db, undefined, { result: { taskCheckpoint } })
  const result = await harness.send({ sessionId: session.id,
    surface: { id: 'global-page', scope: 'project', maxSteps: 16, autoCommit: false }, userMessage: '修改三个设定' })
  const continuation = harness.pushed.find(({ event }) => event.kind === 'resumable').event
  assert.equal(continuation.label, '继续剩余 2 项')
  assert.match(continuation.reason, /还有 2 项未实际暂存/)
  assert.match(continuation.prompt, /原始目标：修改三个设定/)
  assert.equal(db.prepare('SELECT resumable FROM assistant_turn_states WHERE turn_id = ?').get(result.turnId).resumable, 1)
})

test('显式继续恢复落盘清单，旧按钮解析到最新后续批次', async (t) => {
  const { db, cm, session, turn } = setup(t)
  const checkpoint = pendingTask(turn.id)
  cm.appendEvent(turn.id, { kind: 'task_checkpoint', seq: 0, checkpoint })
  cm.updateTurnStatus(turn.id, 'done', '部分完成')
  const next = cm.createTurn({ sessionId: session.id, userMessage: '继续' })
  const latest = { ...checkpoint, turnIds: [turn.id, next.id], steps: checkpoint.steps.map((step, index) => ({
    ...step, status: 'staged', changeIds: [`change-${index}`]
  })) }
  cm.appendEvent(next.id, { kind: 'task_checkpoint', seq: 0, checkpoint: latest })
  cm.updateTurnStatus(next.id, 'done', '全部暂存')
  const harness = ipcHarness(new ConversationManager(db), db)
  await harness.send({ sessionId: session.id, resumeOfTurnId: turn.id,
    surface: { id: 'global-page', scope: 'project', maxSteps: 16, autoCommit: false }, userMessage: '继续' })
  assert.deepEqual(harness.captured.loop.resumeTask, latest)
})

test('中断后输入简短“继续”能恢复上一轮任务，但新需求不自动继承修改清单', async (t) => {
  const { db, cm, session, turn } = setup(t)
  const checkpoint = pendingTask(turn.id)
  cm.appendEvent(turn.id, { kind: 'task_checkpoint', seq: 0, checkpoint })
  cm.updateTurnStatus(turn.id, 'canceled', '只完成一部分')
  const harness = ipcHarness(cm, db)
  const surface = { id: 'global-page', scope: 'project', maxSteps: 16, autoCommit: false }
  await harness.send({ sessionId: session.id, surface, userMessage: '继续' })
  assert.deepEqual(harness.captured.loop.resumeTask, checkpoint)
  await harness.send({ sessionId: session.id, surface, userMessage: '先讨论一下主角的动机' })
  assert.equal(harness.captured.loop.resumeTask, undefined)
})

test('任务续跑不能使用其他会话的轮次或检查点引用', async (t) => {
  const { db, cm, session, turn } = setup(t)
  const other = cm.createSession({ projectId: 'project-1', surfaceId: 'global-page', title: '其他会话' })
  const foreignTurn = cm.createTurn({ sessionId: other.id, userMessage: '其他任务' })
  cm.updateTurnStatus(foreignTurn.id, 'done', '其他结果')
  const harness = ipcHarness(cm, db)
  const payload = { sessionId: session.id,
    surface: { id: 'global-page', scope: 'project', maxSteps: 16, autoCommit: false }, userMessage: '继续' }
  await assert.rejects(harness.send({ ...payload, resumeOfTurnId: foreignTurn.id }), /不属于当前会话/)
  cm.appendEvent(turn.id, { kind: 'task_checkpoint', seq: 0,
    checkpoint: { ...pendingTask(turn.id), turnIds: [turn.id, foreignTurn.id] } })
  cm.updateTurnStatus(turn.id, 'done', '部分完成')
  await assert.rejects(harness.send({ ...payload, resumeOfTurnId: turn.id }), /不属于当前会话/)
  assert.equal(harness.captured.loop, undefined)
})

test('续跑沿用原任务附件，用户新提供的附件优先', async (t) => {
  const { db, cm, session } = setup(t)
  const original = { kind: 'document', ref: 'document:original', label: '原始设定.txt',
    mimeType: 'text/plain', size: 6, content: '设定' }
  const source = cm.createTurn({ sessionId: session.id, userMessage: '根据附件修改设定', attachments: [original] })
  cm.appendEvent(source.id, { kind: 'task_checkpoint', seq: 0, checkpoint: pendingTask(source.id) })
  cm.updateTurnStatus(source.id, 'done', '部分完成')
  const harness = ipcHarness(cm, db)
  const payload = { sessionId: session.id, resumeOfTurnId: source.id,
    surface: { id: 'global-page', scope: 'project', maxSteps: 16, autoCommit: false }, userMessage: '继续' }
  await harness.send(payload)
  assert.deepEqual(harness.captured.loop.turnInput.attachments, [original])
  const replacement = { ...original, ref: 'document:updated', label: '更新设定.txt' }
  await harness.send({ ...payload, attachments: [replacement] })
  assert.deepEqual(harness.captured.loop.turnInput.attachments, [replacement])
})
