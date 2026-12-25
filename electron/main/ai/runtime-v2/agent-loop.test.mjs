import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

// 与打包器一致地解析运行时代码中的别名和省略扩展名的导入。
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@shared/')) {
      return nextResolve(new URL(`../../../shared/${specifier.slice(8)}.ts`, import.meta.url).href, context)
    }
    if (specifier.startsWith('.') && context.parentURL && !/\.[cm]?[jt]s$/.test(specifier)) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL)
      if (existsSync(candidate)) return nextResolve(candidate.href, context)
    }
    return nextResolve(specifier, context)
  }
})
const { AgentLoopCore } = await import('./agent-loop-core.ts')
const { ConversationManager, initAssistantRuntimeSchema } = await import('./conversation-manager.ts')
const { buildAiRunExport, captureAiTaskRequests, getAiRunExportFilename } = await import('../run-log-export.ts')
const { createEvidenceLedger, wrapToolsWithRuntimeBudget } = await import('./evidence-ledger.ts')
const { createRuntimePlan } = await import('./planner.ts')
const { TaskCheckpoint, readTaskCheckpoint } = await import('./task-checkpoint.ts')
const { resolveBatchGoals, resolveRoutedBatchGoals, missingBatchPlan } = await import('./batch-goals.ts')
const { routeAssistantIntent } = await import('./intent-routing.ts')
const { resolveTurnToolSelection } = await import('./permission.ts')
const { makeRecentMessagesProvider } = await import('./providers/recent-messages.ts')
const { StagedChangesStore } = await import('./staged-changes-store.ts')
const { makeStageChapterEditToolCore } = await import('./tools/stage-chapter-edit-core.ts')
const { computeChapterHtmlEdit } = await import('../agent/tools/chapter-edit-core.ts')
import { normalizeTurnAttachments } from '../../../shared/assistant-runtime.ts'

function makeConversation() {
  const persistedEvents = []
  const statusUpdates = []
  const createdTurns = []
  let status = 'streaming'
  return {
    persistedEvents,
    statusUpdates,
    createdTurns,
    createTurn({ sessionId, userMessage, attachments }) {
      status = 'streaming'
      createdTurns.push({ sessionId, userMessage, attachments })
      return { id: `turn-${createdTurns.length}`, sessionId, userMessage, attachments }
    },
    appendEvent(turnId, event) {
      const persisted = { ...event, turnId, seq: persistedEvents.length + 1 }
      persistedEvents.push(persisted)
      return persisted
    },
    getTurn() {
      return { status }
    },
    updateTurnStatus(turnId, nextStatus, finalText) {
      statusUpdates.push({ turnId, status: nextStatus, finalText })
      status = nextStatus
    }
  }
}

test('导出按运行 ID 关联同一轮对话、执行上下文和工具结果', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec("CREATE TABLE projects (id TEXT PRIMARY KEY); INSERT INTO projects VALUES ('p1')")
  initAssistantRuntimeSchema(db)
  const cm = new ConversationManager(db)
  const session = cm.createSession({ projectId: 'p1', surfaceId: 'global-page', title: '测试会话' })
  const turn = cm.createTurn({ sessionId: session.id, userMessage: '核对雨城规则' })
  cm.appendEvent(turn.id, { kind: 'tool_result', seq: 0, toolUseId: 'read-1', content: '规则来源全文' })
  cm.appendEvent(turn.id, { kind: 'reasoning', seq: 0, delta: '内部分析' })
  cm.appendEvent(turn.id, { kind: 'done', seq: 0, content: '第一轮完整答复' })
  cm.updateTurnStatus(turn.id, 'done', '第一轮完整答复')
  const newer = cm.createTurn({ sessionId: session.id, userMessage: '另一轮' })
  cm.updateTurnStatus(newer.id, 'done', '另一轮答复')
  const request = { phase: 'initial', systemPrompt: '旧版设定上下文', userPrompt: '核对雨城规则' }
  cm.upsertTurnState({ turnId: turn.id, sessionId: session.id, phase: 'done', ledgerJson: '{"readCalls":1}',
    planJson: JSON.stringify({ intent: 'chat', exportContext: { invocations: [request] } }), resumable: false })
  const log = { id: turn.id, projectId: 'p1', task: 'global-assistant', status: 'success',
    startedAt: '2000-01-01', finishedAt: '2099-01-01', responsePreview: '第一轮完整答复' }
  const data = buildAiRunExport(db, log)
  assert.equal(data.availability, 'saved-requests')
  assert.equal(data.conversation.userMessage, '核对雨城规则')
  assert.equal(data.conversation.assistantMessage, '第一轮完整答复')
  assert.deepEqual(data.context.request.invocations, [request])
  assert.deepEqual(data.events.map((event) => event.kind), ['tool_result', 'done'])
  assert.equal(data.events[0].data.content, '规则来源全文')
  assert.equal(buildAiRunExport(db, { ...log, projectId: 'wrong' }).availability, 'summary-only')

  db.prepare('UPDATE assistant_turn_states SET plan_json = ? WHERE turn_id = ?').run('{"intent":"chat"}', turn.id)
  assert.equal(buildAiRunExport(db, { ...log, id: 'legacy' }).availability, 'saved-conversation')
  cm.appendEvent(newer.id, { kind: 'done', seq: 0, content: '第一轮完整答复' })
  cm.updateTurnStatus(newer.id, 'done', '第一轮完整答复')
  assert.equal(buildAiRunExport(db, { ...log, id: 'ambiguous' }).availability, 'summary-only')
})

test('普通任务导出关联原始请求与修复阶段，模型连接配置不进入文件', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('CREATE TABLE ai_run_export_contexts (run_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, context_json TEXT NOT NULL)')
  const capture = captureAiTaskRequests(() => db, { temperature: 0.5, apiKey: 'unused-test-secret' }, 800)
  capture.request('initial', { system: '生成设定', user: '人物要求' }).response = '结构错误'
  capture.request('repair', { system: '修复结构', user: '原始输出' }).response = '修复结果'
  const run = capture.finalize({ projectId: 'p1', task: 'character-card' })
  const data = buildAiRunExport(db, run)
  assert.equal(data.availability, 'saved-requests')
  assert.deepEqual(data.context.requests.map(({ phase, response }) => [phase, response]),
    [['initial', '结构错误'], ['repair', '修复结果']])
  assert.equal(data.context.maxTokens, 800)
  assert.doesNotMatch(JSON.stringify(data), /unused-test-secret|apiKey/)
})

test('日志文件名使用调用时间与显示标签，并清理非法字符', () => {
  const startedAt = new Date(2026, 11, 22, 16, 59, 42).toISOString()
  const run = { id: 'run-916c12', task: 'global-assistant', startedAt }
  assert.equal(getAiRunExportFilename(run, { projectTitle: '武动/苍穹', taskLabel: '全局助理' }),
    'AI日志_2026-12-22_16-59-42_武动-苍穹_全局助理_916c12.json')
  assert.equal(getAiRunExportFilename({ ...run, startedAt: '', finishedAt: startedAt }),
    'AI日志_2026-12-22_16-59-42_global-assistant_916c12.json')
})

test('长对话限制历史体积，保留最近决定和独立任务检查点',async () => {
  const history=Array.from({length:24},(_,i)=>({id:String(i),status:'done',userMessage:'请求'+i+'甲'.repeat(7000),
    assistantMessage:'答'.repeat(7000)+'决定'+i}))
  const provider=makeRecentMessagesProvider(async()=>({listTurns:()=>history,listEvents:()=>[]}))
  const result=await provider.build({sessionId:'s'})
  assert.match(result.body,/较早对话已省略/)
  assert.match(result.body,/决定23/)
  assert.match(result.body,/请求22/)
  assert.ok(result.body.length < 18500)
})

test('只读提示不列出写操作，编辑和选区保留暂存与范围约束', async () => {
  const {buildAssistantSystemPrompt}=await import('./system-prompt.ts')
  const {planTaskTools}=await import('./tool-selection.ts')
  const prompt=buildAssistantSystemPrompt({surface:{id:'global-page',scope:'project'},contextBlock:'',
    hasTool:planTaskTools('搜索全文逐处统计，不要修改'),writable:false})
  assert.ok(prompt.length < 400)
  assert.match(prompt,/all_occurrences/)
  assert.doesNotMatch(prompt,/stage_|task_plan|skill_workflow/)
  const edit=buildAssistantSystemPrompt({surface:{id:'inline-selection',scope:'selection'},contextBlock:'',
    hasTool:name=>name==='stage_chapter_edit',writable:true})
  assert.match(edit,/选中原文/)
  assert.match(edit,/暂存/)
  assert.match(edit,/等用户确认后再暂存或写入/)
  assert.doesNotMatch(edit,/stage_outline|list_outline_volumes/)
})

test('图片附件经过校验后传给 Agent，并随原始消息持久化', async () => {
  const image = normalizeTurnAttachments([{
    kind: 'image',
    ref: 'image:test',
    label: '人物参考.png',
    mimeType: 'image/png',
    size: 3,
    dataUrl: 'data:image/png;base64,AQID'
  }])[0]
  let receivedImages = []
  const { loop, conversation } = makeLoop(async (params) => {
    receivedImages = params.imageAttachments
    return {
      finalText: '已识别图片。',
      toolCalls: [],
      iterations: 1
    }
  })
  const options = makeOptions(new AbortController().signal)
  options.turnInput.attachments = [image]

  const result = await loop.run(options)

  assert.equal(result.status, 'done')
  assert.equal(receivedImages.length, 1)
  assert.equal(receivedImages[0].label, '人物参考.png')
  assert.equal(conversation.createdTurns[0].userMessage, '测试请求')
  assert.deepEqual(conversation.createdTurns[0].attachments, [image])
})

test('图片附件拒绝不支持的格式', () => {
  assert.throws(() => normalizeTurnAttachments([{
    kind: 'image',
    ref: 'image:svg',
    label: 'unsafe.svg',
    mimeType: 'image/svg+xml',
    size: 10,
    dataUrl: 'data:image/svg+xml;base64,PHN2Zz4='
  }]), /仅支持 PNG、JPEG、WebP 和 GIF/)
})

test('文本附件随轮次持久化并加入模型提示', async () => {
  const document = normalizeTurnAttachments([{
    kind: 'document',
    ref: 'document:test',
    label: '背景.txt',
    mimeType: 'text/plain',
    size: 12,
    content: '故事发生在雨城。'
  }])[0]
  let receivedPrompt = ''
  const { loop, conversation } = makeLoop(async (params) => {
    receivedPrompt = params.userPrompt
    return { finalText: '已读取文档。', toolCalls: [], iterations: 1 }
  })
  const options = makeOptions(new AbortController().signal)
  options.turnInput.attachments = [document]

  const result = await loop.run(options)

  assert.equal(result.status, 'done')
  assert.deepEqual(conversation.createdTurns[0].attachments, [document])
  assert.match(receivedPrompt, /背景\.txt/)
  assert.match(receivedPrompt, /故事发生在雨城/)
})

function makeOptions(signal) {
  return {
    session: { id: 'session-1', projectId: 'project-1' },
    surface: {
      id: 'global-page',
      scope: 'project',
      autoCommit: false,
      maxSteps: 8
    },
    turnInput: { userMessage: '测试请求' },
    systemPrompt: '系统提示',
    tools: [],
    settings: {},
    signal
  }
}

test('自动候选必须加载成功才能记录进度或请求用户选择', async () => {
  const { loop, conversation } = makeLoop(async ({ tools, ctx }) => {
    for (const name of ['skill_workflow', 'skill_ask_user']) {
      const tool = tools.find((item) => item.definition.name === name)
      await assert.rejects(tool.handler({ skill_id: 'novel-pacing', step_id: 's', title: '节奏', status: 'completed',
        step: '节奏', questions: [{ id: 'q', question: '如何调整？', options: [] }] }, ctx), /skill_load/)
    }
    return { finalText: '未加载。', toolCalls: [], iterations: 1 }
  })
  const options = makeOptions(new AbortController().signal)
  options.skillPlan = { mode: 'auto', items: [{ id: 'novel-pacing', name: '叙事节奏', state: 'candidate' }] }
  options.tools = [{ definition: { name: 'skill_load' }, handler: async () => ({ content: '加载失败', isError: true }) }]
  const result = await loop.run(options)
  assert.equal(result.status, 'done', result.error)
  assert.deepEqual(result.usedSkillIds, [])
  assert.ok(!conversation.persistedEvents.some((event) => ['skill_workflow', 'user_input_requested'].includes(event.kind)))
})

test('自动补选加载成功后记录规范技能回执，并允许该技能暂停询问用户', async () => {
  const { loop, conversation } = makeLoop(async (params) => {
    const load = params.tools.find((tool) => tool.definition.name === 'skill_load')
    const loaded = await load.handler({ skill_id: '世界观设计' }, params.ctx)
    assert.equal(loaded.isError, undefined)
    const progress = params.tools.find((tool) => tool.definition.name === 'skill_workflow')
    await progress.handler({ skill_id: 'novel-worldbuilding', step_id: 'rules', title: '确认力量体系', status: 'running' }, params.ctx)
    const ask = params.tools.find((tool) => tool.definition.name === 'skill_ask_user')
    await ask.handler({ skill_id: 'novel-worldbuilding', step: '确认力量体系', questions: [{
      id: 'rule', question: '力量的代价是什么？', options: []
    }] }, params.ctx)
    return { finalText: '请先确认力量的代价。', toolCalls: [], iterations: 1 }
  })
  const options = makeOptions(new AbortController().signal)
  options.skillPlan = { mode: 'auto', items: [{ id: 'novel-pacing', name: '叙事节奏', state: 'candidate' }] }
  options.tools = [{
    definition: { name: 'skill_load', description: '加载已授权技能', inputSchema: { type: 'object', properties: {} } },
    handler: async () => ({ content: '世界观设计完整流程', loadedSkill: { id: 'novel-worldbuilding', name: '世界观设计' } })
  }]
  const result = await loop.run(options)
  assert.equal(result.status, 'done')
  assert.equal(result.waitingForUser, true)
  const plan = conversation.persistedEvents.findLast((event) => event.kind === 'skill_plan')
  assert.deepEqual(result.usedSkillIds, ['novel-worldbuilding'])
  assert.deepEqual(plan.items, [
    { id: 'novel-pacing', name: '叙事节奏', state: 'candidate' },
    { id: 'novel-worldbuilding', name: '世界观设计', state: 'loaded' }
  ])
  const question = conversation.persistedEvents.find((event) => event.kind === 'user_input_requested')
  assert.equal(question.request.skillId, 'novel-worldbuilding')
  assert.ok(conversation.persistedEvents.indexOf(plan) < conversation.persistedEvents.indexOf(question))
})

test('加载失败或 off 模式不扩展技能回执与交互权限', async () => {
  for (const mode of ['auto', 'off']) {
    const { loop, conversation } = makeLoop(async (params) => {
      const load = params.tools.find((tool) => tool.definition.name === 'skill_load')
      await load.handler({ skill_id: 'blocked' }, params.ctx)
      const progress = params.tools.find((tool) => tool.definition.name === 'skill_workflow')
      await assert.rejects(() => progress.handler({ skill_id: 'blocked', step_id: 'step', title: '未获授权步骤', status: 'running' }, params.ctx), /不在本轮执行计划/)
      return { finalText: '无法加载该技能。', toolCalls: [], iterations: 1 }
    })
    const options = makeOptions(new AbortController().signal)
    options.skillPlan = { mode, items: [] }
    options.tools = [{
      definition: { name: 'skill_load', description: '受限加载', inputSchema: { type: 'object', properties: {} } },
      handler: async () => ({ content: '拒绝加载', isError: mode === 'auto', loadedSkill: { id: 'blocked', name: '受限技能' } })
    }]
    const result = await loop.run(options)
    assert.equal(result.status, 'done')
    assert.ok(!conversation.persistedEvents.some((event) => event.kind === 'skill_plan' || event.kind === 'skill_workflow'))
  }
})

test('技能请求作者选择后持久化检查点，阻止后续写入且不触发补生成', async () => {
  let writes = 0
  let runs = 0
  const { loop, conversation } = makeLoop(async (params) => {
    runs++
    const ask = params.tools.find((tool) => tool.definition.name === 'skill_ask_user')
    const progress = params.tools.find((tool) => tool.definition.name === 'skill_workflow')
    await progress.handler({ skill_id: 'story-long-write', step_id: 'topic', title: '确认选题', status: 'running' }, params.ctx)
    await ask.handler({ skill_id: 'story-long-write', step: '确认选题', questions: [{
      id: 'genre', question: '想写哪一种题材？', options: [{ label: '玄幻', description: '成长冒险' }, { label: '都市', description: '日常故事' }]
    }] }, params.ctx)
    assert.equal(params.shouldStop(), true)
    const blocked = await params.tools.find((tool) => tool.definition.name === 'stage_test').handler({}, params.ctx)
    assert.equal(blocked.isError, true)
    return { finalText: '已生成待审阅的修改。', toolCalls: [], iterations: 1 }
  })
  const options = makeOptions(new AbortController().signal)
  options.skillPlan = { mode: 'only', items: [{ id: 'story-long-write', name: '长篇写作', state: 'injected' }] }
  options.tools = [
    { definition: { name: 'skill_load' }, handler: async () => ({ content: '技能正文' }) },
    { definition: { name: 'stage_test' }, handler: async () => { writes++; return { content: '已写入' } } }
  ]
  const result = await loop.run(options)
  assert.equal(result.status, 'done')
  assert.equal(result.waitingForUser, true)
  assert.match(result.finalText, /流程已暂停/)
  assert.equal(writes, 0)
  assert.equal(runs, 1)
  const checkpoint = conversation.persistedEvents.find((event) => event.kind === 'user_input_requested')
  assert.equal(checkpoint.request.goal, '测试请求')
  assert.equal(checkpoint.request.questions[0].options.length, 2)
  assert.equal(conversation.persistedEvents.at(-1).kind, 'done')
})

test('没有技能权限的场景不注入技能交互工具', async () => {
  const { loop } = makeLoop(async (params) => {
    assert.ok(!params.tools.some((tool) => ['skill_ask_user', 'skill_workflow'].includes(tool.definition.name)))
    return { finalText: '普通回复', toolCalls: [], iterations: 1 }
  })
  const options = makeOptions(new AbortController().signal)
  assert.equal((await loop.run(options)).status, 'done')
  options.surface.allowedTools = ['skill_load']
  options.tools = [{ definition: { name: 'skill_load' }, handler: async () => ({ content: '技能正文' }) }]
  assert.equal((await loop.run(options)).status, 'done')
})

function makeLoop(runAgentImpl) {
  const conversation = makeConversation()
  const pushedEvents = []
  const staged = new StagedChangesStore()
  const loop = new AgentLoopCore(
    conversation,
    staged,
    (event) => pushedEvents.push(event),
    runAgentImpl,
    () => false
  )
  return { loop, conversation, pushedEvents, staged }
}

function stagedDraft(turnId = 'turn-1') {
  return {
    sessionId: 'session-1', turnId, kind: 'worldview', action: 'create',
    entityTitle: '雨城', reason: '按用户要求录入设定', before: '', after: '终年多雨。'
  }
}

function withStageTool(options, staged) {
  options.tools = [{
    definition: { name: 'stage_worldview', description: '暂存设定', inputSchema: { type: 'object', properties: {} } },
    handler: async () => {
      const change = staged.add(stagedDraft())
      return { content: `change_id=${change.id}` }
    }
  }]
  return options
}

function taskSteps(count = 10) {
  return Array.from({ length: count }, (_, index) => ({
    id: `step-${index}`, title: `录入设定${index}`, kind: 'worldview', action: 'create', entity_title: `设定${index}`
  }))
}

function withBatchTool(options, staged) {
  options.tools = ({ turnId }) => [{
    definition: { name: 'stage_worldview', description: '暂存设定', inputSchema: { type: 'object', properties: {} } },
    handler: async (args) => {
      const change = staged.add({ ...stagedDraft(turnId), entityTitle: args.title })
      return { content: `change_id=${change.id}` }
    }
  }]
  return options
}

test('十项目标只暂存三项时在剩余轮数内补齐，不重复已完成对象', async () => {
  let runs = 0
  const { loop, staged, conversation } = makeLoop(async (params) => {
    runs++
    if (runs === 1) {
      await params.tools.find((tool) => tool.definition.name === 'task_plan').handler({ steps: taskSteps() }, params.ctx)
    } else {
      assert.equal(params.maxSteps, 4)
      assert.match(params.userPrompt, /实际暂存 3\/10 项/)
      assert.match(params.userPrompt, /未完成：录入设定9/)
    }
    const stage = params.tools.find((tool) => tool.definition.name === 'stage_worldview')
    for (const step of taskSteps().slice(runs === 1 ? 0 : 3, runs === 1 ? 3 : 10)) {
      await stage.handler({ title: step.entity_title }, params.ctx)
    }
    return { finalText: '已生成全部暂存变更。', toolCalls: [], iterations: runs === 1 ? 4 : 2 }
  })
  const result = await loop.run(withBatchTool(makeOptions(new AbortController().signal), staged))
  assert.equal(result.status, 'done')
  assert.equal(runs, 2)
  assert.equal(result.agentIterations, 6)
  assert.equal(staged.list().length, 10)
  assert.equal(new Set(staged.list().map((change) => change.entityTitle)).size, 10)
  assert.ok(result.taskCheckpoint.steps.every((step) => step.status === 'staged'))
  assert.equal(conversation.persistedEvents.filter((event) => event.kind === 'task_checkpoint').at(-1).checkpoint.steps.length, 10)
})

test('批量任务耗尽轮数后如实列出剩余目标，不重新分配一整份预算', async () => {
  let runs = 0
  const { loop, staged } = makeLoop(async (params) => {
    runs++
    await params.tools.find((tool) => tool.definition.name === 'task_plan').handler({ steps: taskSteps() }, params.ctx)
    const stage = params.tools.find((tool) => tool.definition.name === 'stage_worldview')
    for (const step of taskSteps(3)) await stage.handler({ title: step.entity_title }, params.ctx)
    return { finalText: '已生成全部暂存变更。', toolCalls: [], iterations: 8 }
  })
  const result = await loop.run(withBatchTool(makeOptions(new AbortController().signal), staged))
  assert.equal(runs, 1)
  assert.match(result.finalText, /实际已暂存 3\/10 项，尚未全部完成/)
  assert.equal(result.taskCheckpoint.steps.filter((step) => step.status === 'pending').length, 7)
})

test('补齐后仍缺项时保留真实清单，不以非零暂存数冒充全部完成', async () => {
  let runs = 0
  const { loop, staged } = makeLoop(async (params) => {
    if (++runs === 1) await params.tools.find((tool) => tool.definition.name === 'task_plan').handler({ steps: taskSteps(3) }, params.ctx)
    await params.tools.find((tool) => tool.definition.name === 'stage_worldview').handler({ title: `设定${runs - 1}` }, params.ctx)
    return { finalText: '已生成全部暂存变更。', toolCalls: [], iterations: 1 }
  })
  const result = await loop.run(withBatchTool(makeOptions(new AbortController().signal), staged))
  assert.equal(runs, 2)
  assert.match(result.finalText, /实际已暂存 2\/3 项/)
  assert.match(result.finalText, /未完成：录入设定2/)
})

test('从落盘检查点继续原目标，已暂存或被用户拒绝的内容不会重新生成', async () => {
  let runs = 0
  const { loop, staged, conversation } = makeLoop(async (params) => {
    const stage = params.tools.find((tool) => tool.definition.name === 'stage_worldview')
    if (++runs === 1) {
      await params.tools.find((tool) => tool.definition.name === 'task_plan').handler({ steps: taskSteps(3) }, params.ctx)
      await stage.handler({ title: '设定0' }, params.ctx)
    } else {
      assert.match(params.systemPrompt, /原始目标：录入三个设定/)
      assert.match(params.systemPrompt, /实际暂存 1\/3 项/)
      await stage.handler({ title: '设定1' }, params.ctx)
      await stage.handler({ title: '设定2' }, params.ctx)
    }
    return { finalText: '已生成暂存变更。', toolCalls: [], iterations: 1 }
  })
  const firstOptions = withBatchTool(makeOptions(new AbortController().signal), staged)
  firstOptions.turnInput.userMessage = '录入三个设定'
  firstOptions.maxSteps = 1
  await loop.run(firstOptions)
  staged.reject(staged.list().map((change) => change.id))
  const checkpoint = readTaskCheckpoint(conversation.persistedEvents.map((event) => ({
    kind: event.kind, payloadJson: JSON.stringify(event)
  })))
  const nextOptions = withBatchTool(makeOptions(new AbortController().signal), staged)
  nextOptions.resumeTask = checkpoint
  nextOptions.turnInput.userMessage = '继续'
  const result = await loop.run(nextOptions)
  assert.equal(runs, 2)
  assert.equal(staged.list().length, 3)
  assert.ok(result.taskCheckpoint.steps.every((step) => step.status === 'staged'))
  assert.deepEqual(result.taskCheckpoint.turnIds, ['turn-1', 'turn-2'])
})

test('目标清单不能通过覆盖、重复对象或伪造完成字段绕过核验', async () => {
  const changes = []
  const task = new TaskCheckpoint('批量录入', () => changes, () => {})
  const tool = task.tool()
  assert.equal((await tool.handler({ steps: taskSteps(3) }, {})).isError, undefined)
  await tool.handler({ steps: [taskSteps(1)[0]], status: 'completed' }, {})
  assert.equal(task.snapshot().steps.length, 3)
  assert.ok(task.snapshot().steps.every((step) => step.status === 'pending'))
  assert.equal((await tool.handler({ steps: [{ ...taskSteps(1)[0], entity_title: '其他对象' }] }, {})).isError, true)
  assert.equal((await tool.handler({ steps: [{ ...taskSteps(1)[0], id: 'duplicate' }] }, {})).isError, true)
  assert.equal((await tool.handler({ steps: [{ ...taskSteps(1)[0], id: 'step-4', entity_title: '设定4' }, {}] }, {})).isError, true)
  assert.equal(task.snapshot().steps.length, 3, '失败的整批清单不能部分写入')
})

test('清单按种类、动作和目标 ID 核验，其他修改不能冒充目标完成', async () => {
  const changes = [{ ...stagedDraft(), id: 'wrong', status: 'pending', entityId: 'target-id', action: 'delete' }]
  const task = new TaskCheckpoint('修改设定', () => changes, () => {})
  await task.tool().handler({ steps: [{ id: 'one', title: '修改目标', kind: 'worldview', action: 'update', entity_id: 'target-id' }] }, {})
  assert.equal(task.snapshot().steps[0].status, 'pending')
  changes.push({ ...changes[0], id: 'correct', action: 'update' })
  assert.equal(task.snapshot().steps[0].status, 'staged')
  changes[1].status = 'stale'
  assert.equal(task.snapshot().steps[0].status, 'pending')
})

test('相同对象同时用 ID 和标题登记，也不能把一项实际修改计为两项完成', async () => {
  const changes = [{ ...stagedDraft(), id: 'change-1', status: 'pending', entityId: 'entity-1', action: 'update' }]
  const task = new TaskCheckpoint('修改两个目标', () => changes, () => {})
  await task.tool().handler({ steps: [
    { id: 'by-title', title: '按名称修改', kind: 'worldview', action: 'update', entity_title: '雨城' },
    { id: 'by-id', title: '按 ID 修改', kind: 'worldview', action: 'update', entity_id: 'entity-1' }
  ] }, {})
  assert.equal(task.snapshot().steps.filter((step) => step.status === 'staged').length, 1)
  assert.equal(task.snapshot().steps.find((step) => step.id === 'by-id').status, 'staged')
})

test('没有检查点或历史事件损坏时安全兼容旧会话', () => {
  assert.equal(readTaskCheckpoint([]), undefined)
  assert.equal(readTaskCheckpoint([{ kind: 'task_checkpoint', payloadJson: '{broken' }]), undefined)
  assert.equal(readTaskCheckpoint([{ kind: 'task_checkpoint', payloadJson: JSON.stringify({ checkpoint: { goal: '坏数据', steps: [] } }) }]), undefined)
})

test('预算用尽且没有实际暂存时不继续请求，也不放行虚假完成', async () => {
  let runs = 0
  const { loop, staged } = makeLoop(async () => {
    runs++
    return { finalText: '已生成暂存变更。', toolCalls: [], iterations: 8 }
  })
  const result = await loop.run(withStageTool(makeOptions(new AbortController().signal), staged))
  assert.equal(runs, 1)
  assert.equal(result.status, 'error')
  assert.match(result.error, /预算已用尽.*没有实际生成暂存变更/)
})

test('补齐任务时需要用户决策会立即暂停，不能沿用上一段成功声明继续写入', async () => {
  let runs = 0
  const { loop, staged } = makeLoop(async (params) => {
    if (++runs === 1) return { finalText: '已生成暂存变更。', toolCalls: [], iterations: 1 }
    await params.tools.find((tool) => tool.definition.name === 'skill_ask_user').handler({
      skill_id: 'story-long-write', step: '确认方向', questions: [{ id: 'direction', question: '要哪一种方向？', options: [] }]
    }, params.ctx)
    assert.equal((await params.tools.find((tool) => tool.definition.name === 'stage_worldview').handler({}, params.ctx)).isError, true)
    return { finalText: '', toolCalls: [], iterations: 1 }
  })
  const options = withStageTool(makeOptions(new AbortController().signal), staged)
  options.tools.push({ definition: { name: 'skill_load' }, handler: async () => ({ content: '技能' }) })
  options.skillPlan = { mode: 'only', items: [{ id: 'story-long-write', name: '长篇写作', state: 'injected' }] }
  const result = await loop.run(options)
  assert.equal(result.status, 'done')
  assert.equal(result.waitingForUser, true)
  assert.match(result.finalText, /流程已暂停/)
  assert.equal(staged.list().length, 0)
  assert.equal(runs, 2)
})

test('续问上下文保留长消息末尾决定、中断轮次和独立任务检查点', async () => {
  const checkpoint = { goal: '原始批量目标', turnIds: ['old-turn'], steps: [
    { id: 'one', title: '尚未录入的设定', kind: 'worldview', action: 'create', entityTitle: '设定', status: 'pending', changeIds: [] }
  ] }
  const history = [
    { id: 'done-turn', status: 'done', userMessage: `开头要求${'正文'.repeat(4000)}最终决定用第三方案`, assistantMessage: '之前答复' },
    { id: 'old-turn', status: 'canceled', userMessage: '请继续原任务', assistantMessage: '仅生成部分内容' },
    { id: 'running-turn', status: 'streaming', userMessage: '不能重复注入当前轮', assistantMessage: '' }
  ]
  const provider = makeRecentMessagesProvider(async () => ({ listTurns: () => history,
    listEvents: () => [{ kind: 'task_checkpoint', payloadJson: JSON.stringify({ checkpoint }) }] }))
  const slice = await provider.build({ sessionId: 'session-1' })
  assert.match(slice.body, /最终决定用第三方案/)
  assert.match(slice.body, /中间已省略/)
  assert.match(slice.body, /此轮已取消\/中断/)
  assert.match(slice.body, /原始批量目标/)
  assert.match(slice.body, /尚未录入的设定/)
  assert.doesNotMatch(slice.body, /不能重复注入当前轮/)
})

test('声称已暂存但无实际记录时，同一轮自动补生成并核验真实暂存', async () => {
  let calls = 0
  const { loop, staged, conversation, pushedEvents } = makeLoop(async (params) => {
    calls++
    if (calls === 1) return { finalText: '已生成待审阅的世界观变更。', toolCalls: [], iterations: 2, usage: { totalTokens: 20 } }
    assert.match(params.systemPrompt, /本轮实际没有任何暂存记录/)
    assert.match(params.userPrompt, /上一轮答复/)
    await params.tools[0].handler({}, params.ctx)
    return { finalText: '已暂存雨城设定，供你审阅。', toolCalls: [], iterations: 1, usage: { totalTokens: 10 } }
  })
  // 旧轮次的记录不能冒充本轮产出。
  staged.add(stagedDraft('old-turn'))
  const result = await loop.run(withStageTool(makeOptions(new AbortController().signal), staged))
  assert.equal(result.status, 'done')
  assert.equal(calls, 2)
  assert.equal(conversation.createdTurns.length, 1)
  assert.equal(staged.list({ turnId: 'turn-1' }, 'session-1').length, 1)
  assert.equal(result.usage.totalTokens, 30)
  assert.equal(result.agentIterations, 3)
  assert.match(result.finalText, /暂存核验/)
  assert.ok(pushedEvents.some(({ event }) => event.kind === 'staged_change'))
})

test('实际改动请求只返回聊天稿时，自动补生成可审阅的暂存项', async () => {
  let runs = 0
  const { loop, staged } = makeLoop(async (params) => {
    if (++runs === 1) return { finalText: '雨城的雾在夜里散开。', toolCalls: [], iterations: 1 }
    assert.equal(params.requestPhase, 'staging-recovery')
    await params.tools.find((tool) => tool.definition.name === 'stage_worldview').handler({}, params.ctx)
    return { finalText: '已生成暂存变更。', toolCalls: [], iterations: 1 }
  })
  const options = withStageTool(makeOptions(new AbortController().signal), staged)
  options.turnInput.userMessage = '把雨城的天气规则改成夜里散雾。'
  const result = await loop.run({ ...options, requireStaging: true })
  assert.equal(runs, 2)
  assert.equal(result.status, 'done')
  assert.equal(staged.list().length, 1)
})

test('规划为讨论时暂存工具仍可用，回复里的虚假声明不会触发暂存', async () => {
  for (const callStage of [true, false]) {
    let runs = 0
    const { loop, staged } = makeLoop(async (params) => {
      runs++
      const tool = params.tools.find((candidate) => candidate.definition.name === 'stage_worldview')
      assert.ok(tool)
      if (callStage) await tool.handler({}, params.ctx)
      return { finalText: '已生成暂存变更。', toolCalls: [], iterations: 1 }
    })
    const options = withStageTool(makeOptions(new AbortController().signal), staged)
    options.tools = options.tools.filter((tool) => resolveTurnToolSelection(options.surface, false)(tool.definition.name))
    const result = await loop.run({ ...options, requireStaging: false })
    assert.equal(runs, 1)
    assert.equal(result.status, 'done')
    assert.equal(staged.list().length, callStage ? 1 : 0)
    if (callStage) assert.equal(staged.list()[0].status, 'pending')
    else assert.equal(result.finalText, '本轮没有生成待审阅的暂存项。')
  }
})

test('章节草稿参与清单核验，本轮结束才发布最终提案', async () => {
  const drafts = []
  const controller = new AbortController()
  let calls = 0
  const { loop, staged, pushedEvents } = makeLoop(async ({ tools, ctx }) => {
    calls++
    const plan = tools.find((tool) => tool.definition.name === 'task_plan')
    await plan.handler({ steps: [{ id: 'chapter', title: '润色', kind: 'chapter', action: 'update', entity_id: 'chapter-1' }] }, ctx)
    await tools[0].handler({}, ctx)
    assert.equal(staged.list().length, 0)
    assert.ok(pushedEvents.some(({ event }) => event.kind === 'task_checkpoint' && event.checkpoint.steps[0].status === 'staged'))
    assert.ok(!pushedEvents.some(({ event }) => event.kind === 'staged_change'))
    return { finalText: '已暂存章节修改。', toolCalls: [], iterations: 1 }
  })
  const options = makeOptions(controller.signal)
  options.tools = ({ turnId, sessionId, collectChapterDrafts }) => {
    collectChapterDrafts(() => ({ proposals: drafts, unchanged: [] }))
    return [{
      definition: { name: 'stage_chapter_edit' },
      handler: async () => {
        drafts.push({
          id: 'final-proposal', turnId, sessionId, kind: 'chapter', action: 'update',
          entityId: 'chapter-1', entityTitle: '第一章', reason: '润色', before: '旧句', after: '新句'
        })
        return { content: '已暂存到草稿' }
      }
    }]
  }
  const result = await loop.run(options)
  assert.equal(result.status, 'done')
  assert.equal(calls, 1)
  assert.equal(staged.list()[0].status, 'pending')
  assert.deepEqual(result.taskCheckpoint.steps[0].changeIds, ['final-proposal'])
  assert.deepEqual(pushedEvents.slice(-2).map(({ event }) => event.kind), ['staged_change', 'done'])
})

test('改回原文时完成章节核验，无论是否有清单都不触发自动补生成', async () => {
  for (const withTaskPlan of [false, true]) {
    let calls = 0
    const original = '<p>他说了原句。</p>'
    const { loop, staged } = makeLoop(async ({ tools, ctx }) => {
      calls++
      const edit = tools.find((tool) => tool.definition.name === 'stage_chapter_edit')
      if (withTaskPlan) {
        const plan = tools.find((tool) => tool.definition.name === 'task_plan')
        await plan.handler({ steps: [{ id: 'chapter', title: '试改后还原', kind: 'chapter', action: 'update', entity_id: 'chapter-1' }] }, ctx)
      }
      await edit.handler({ operation: 'replace', search: '原句', content: '临时句', reason: '试改' }, ctx)
      const restored = await edit.handler({ operation: 'replace', search: '临时句', content: '原句', reason: '还原' }, ctx)
      assert.match(restored.content, /没有可审阅的正文差异/)
      return { finalText: '已暂存章节修改。', toolCalls: [], iterations: 1 }
    })
    const options = makeOptions(new AbortController().signal)
    options.tools = ({ turnId, sessionId, projectId, collectChapterDrafts }) => {
      const { tool, outcome } = makeStageChapterEditToolCore({
        sessionId, turnId, projectId, currentChapterId: 'chapter-1', dataAccess: {
          async readChapterFromDb() { return { id: 'chapter-1' } },
          async computeChapterEdit(_projectId, _chapterId, edit, oldContent = original) {
            return { ...computeChapterHtmlEdit(oldContent, edit), oldContent, chapterTitle: '第一章' }
          }
        }
      })
      collectChapterDrafts(outcome)
      return [tool]
    }
    const result = await loop.run(options)
    assert.equal(result.status, 'done')
    assert.equal(calls, 1)
    assert.equal(staged.list().length, 0)
    assert.match(result.finalText, /没有生成待审阅的章节暂存项/)
    if (withTaskPlan) assert.equal(result.taskCheckpoint.steps[0].status, 'unchanged')
  }
})

test('补生成仍虚报成功时最多重试一次，并以错误结束', async () => {
  let calls = 0
  const { loop, staged, pushedEvents } = makeLoop(async () => {
    calls++
    return { finalText: '已生成暂存变更。', toolCalls: [], iterations: 1 }
  })
  const result = await loop.run(withStageTool(makeOptions(new AbortController().signal), staged))
  assert.equal(calls, 2)
  assert.equal(result.status, 'error')
  assert.match(result.error, /未生成任何暂存变更/)
  assert.equal(pushedEvents.at(-1).event.kind, 'error')
  assert.ok(!pushedEvents.some(({ event }) => event.kind === 'done'))
})

test('已经实际产出暂存或用户刚删除的提案不会重复生成', async () => {
  for (const rejected of [false, true]) {
    let calls = 0
    const { loop, staged } = makeLoop(async (params) => {
      calls++
      await params.tools[0].handler({}, params.ctx)
      if (rejected) staged.reject(staged.list({}, 'session-1').map((change) => change.id))
      return { finalText: '已生成暂存变更。', toolCalls: [], iterations: 1 }
    })
    const result = await loop.run(withStageTool(makeOptions(new AbortController().signal), staged))
    assert.equal(result.status, 'done')
    assert.equal(calls, 1)
    assert.equal(staged.list().length, 1)
  }
})

test('讨论、待澄清和明确说明未暂存的回复不会触发自动写操作', async () => {
  for (const finalText of ['建议增强人物的动机，你希望怎么调整？', '我会生成暂存变更，请先明确方向。', '尚未生成暂存变更，目标章节不存在。']) {
    let calls = 0
    const { loop, staged } = makeLoop(async () => {
      calls++
      return { finalText, toolCalls: [], iterations: 1 }
    })
    const result = await loop.run(withStageTool(makeOptions(new AbortController().signal), staged))
    assert.equal(result.status, 'done')
    assert.equal(calls, 1)
    assert.equal(staged.list().length, 0)
  }
})

test('补生成可纠正成功声明并如实说明受阻，无需强制生成内容', async () => {
  let calls = 0
  const { loop, staged } = makeLoop(async () => ({
    finalText: ++calls === 1 ? '已生成待审阅的修改。' : '尚未生成暂存内容，找不到目标章节，请指定章节。',
    toolCalls: [], iterations: 1
  }))
  const result = await loop.run(withStageTool(makeOptions(new AbortController().signal), staged))
  assert.equal(calls, 2)
  assert.equal(result.status, 'done')
  assert.match(result.finalText, /尚未生成暂存内容/)
  assert.equal(staged.list().length, 0)
})

test('取消自动补生成后不继续重试，也不发送完成事件', async () => {
  const controller = new AbortController()
  let calls = 0
  const { loop, staged, pushedEvents } = makeLoop(async () => {
    calls++
    if (calls === 2) controller.abort()
    return { finalText: '已生成暂存变更。', toolCalls: [], iterations: 1 }
  })
  const result = await loop.run(withStageTool(makeOptions(controller.signal), staged))
  assert.equal(calls, 2)
  assert.equal(result.status, 'canceled')
  assert.ok(!pushedEvents.some(({ event }) => event.kind === 'done'))
})

test('没有暂存工具的场景不会放行虚假的暂存成功声明', async () => {
  const { loop } = makeLoop(async () => ({ finalText: '已生成暂存变更。', toolCalls: [], iterations: 1 }))
  const result = await loop.run(makeOptions(new AbortController().signal))
  assert.equal(result.status, 'error')
  assert.match(result.error, /没有可用的暂存工具/)
})

test('补生成保留实际读取证据、用户附件和两次工具调用记录', async () => {
  let calls = 0
  const { loop, staged } = makeLoop(async (params) => {
    calls++
    assert.match(params.userPrompt, /原始创作要求/)
    assert.equal(params.imageAttachments.length, 1)
    const tool = params.tools[calls === 1 ? 1 : 0]
    const toolUseId = `tool-${calls}`
    if (calls === 2) assert.match(params.userPrompt, /verified-chapter-id/)
    params.handlers.onToolUseStart(toolUseId, tool.definition.name, {})
    const output = await tool.handler({}, params.ctx)
    params.handlers.onToolResult(toolUseId, tool.definition.name, output.content, false, 3)
    return {
      finalText: '已生成暂存变更。',
      // runAgent 同时返回汇总，不能与 handlers 记录重复。
      toolCalls: [{ tool: tool.definition.name, args: {}, durationMs: 3, status: 'ok' }],
      iterations: 1
    }
  })
  const options = withStageTool(makeOptions(new AbortController().signal), staged)
  options.turnInput.userMessage = '原始创作要求'
  options.turnInput.attachments = normalizeTurnAttachments([{
    kind: 'image', ref: 'image:test', label: '参考图.png', mimeType: 'image/png', size: 3,
    dataUrl: 'data:image/png;base64,AQID'
  }])
  options.tools.push({
    definition: { name: 'read_chapter', description: '读章节', inputSchema: { type: 'object', properties: {} } },
    handler: async () => ({ content: 'chapter_id=verified-chapter-id，正文：雨落在城门前。' })
  })
  const result = await loop.run(options)
  assert.equal(result.status, 'done')
  assert.deepEqual(result.toolCalls.map((call) => call.tool), ['read_chapter', 'stage_worldview'])
})

test('补生成返回空回复时不会被上一段成功声明掩盖', async () => {
  let calls = 0
  const { loop, staged } = makeLoop(async () => ({
    finalText: ++calls === 1 ? '已生成暂存变更。' : '', toolCalls: [], iterations: 1
  }))
  const result = await loop.run(withStageTool(makeOptions(new AbortController().signal), staged))
  assert.equal(calls, 2)
  assert.equal(result.status, 'error')
  assert.match(result.error, /补生成未返回可见回复/)
})

test('项目级全局助手默认不设置读取次数预算或自动续批', async () => {
  const surface = {
    id: 'global-page',
    scope: 'project',
    autoCommit: false,
    maxSteps: 8
  }
  const plan = createRuntimePlan({
    surface,
    request: {
      sessionId: 'session-1',
      surface,
      userMessage: '请完整审计整个项目的所有设定'
    }
  })
  const ledger = createEvidenceLedger()
  const [tool] = wrapToolsWithRuntimeBudget([{
    definition: { name: 'read_project_data' },
    handler: async () => ({ content: 'ok' })
  }], plan, ledger)

  for (let index = 0; index < 10; index += 1) {
    assert.equal((await tool.handler({}, {})).content, 'ok')
  }

  assert.equal(plan.requiresBatching, false)
  assert.doesNotMatch(plan.guidance, /每批读取预算有限/)
  assert.equal(ledger.snapshot().readCalls, 10)
  assert.equal(ledger.snapshot().budgetExhausted, false)
})

test('章节助手默认可连续读取和搜索，超过旧版四次读取与两次搜索限制', async () => {
  const surface = { id: 'chapter-panel', scope: 'chapter', autoCommit: false, maxSteps: 6 }
  const plan = createRuntimePlan({ surface, request: { surface, userMessage: '润色当前章节' } })
  const ledger = createEvidenceLedger()
  const tools = wrapToolsWithRuntimeBudget(['read_chapter', 'search_project'].map((name) => ({
    definition: { name },
    handler: async () => ({ content: 'ok' })
  })), plan, ledger)
  for (let index = 0; index < 12; index += 1) {
    for (const tool of tools) assert.equal((await tool.handler({}, {})).content, 'ok')
  }
  assert.equal(ledger.snapshot().readCalls, 12)
  assert.equal(ledger.snapshot().searchCalls, 12)
  assert.equal(ledger.snapshot().budgetExhausted, false)
  assert.match(plan.guidance, /同一轮一起调用/)
})

for (const scope of ['project', 'chapter', 'selection']) {
  test(`${scope} 场景遵守自定义读取和搜索上限，二者独立计数`, async () => {
    const surface = { id: 'global-page', scope, autoCommit: false, maxSteps: 8 }
    const plan = createRuntimePlan({
      surface,
      request: { surface, userMessage: '分析已有资料' },
      settings: { assistantMaxSteps: 28, assistantMaxReadToolCalls: 6, assistantMaxSearchToolCalls: 3 }
    })
    const ledger = createEvidenceLedger()
    const calls = { read_project_data: 0, search_project: 0 }
    const [read, search] = wrapToolsWithRuntimeBudget(Object.keys(calls).map((name) => ({
      definition: { name },
      handler: async () => { calls[name] += 1; return { content: 'ok' } }
    })), plan, ledger)
    for (let index = 0; index < 6; index += 1) assert.equal((await read.handler({}, {})).content, 'ok')
    const readLimit = await read.handler({}, {})
    assert.equal(readLimit.isError, true)
    assert.match(readLimit.content, /读取次数已达上限（6 次）/)
    assert.match(readLimit.content, /助手执行上限.*设为 0/)
    for (let index = 0; index < 3; index += 1) assert.equal((await search.handler({}, {})).content, 'ok')
    const searchLimit = await search.handler({}, {})
    assert.equal(searchLimit.isError, true)
    assert.match(searchLimit.content, /搜索次数已达上限（3 次）/)
    assert.match(searchLimit.content, /助手执行上限.*设为 0/)
    assert.deepEqual(calls, { read_project_data: 6, search_project: 3 })
    assert.equal(ledger.snapshot().budgetExhausted, true)
    assert.match(plan.guidance, /最多运行 28 轮/)
  })
}

for (const [id, scope] of [
  ['global-page', 'project'], ['global-panel', 'project'],
  ['chapter-panel', 'chapter'], ['inline-selection', 'selection']
]) {
  for (const userMessage of ['润色全部章节', '修改全部人物设定', '保存所有设定', '你好']) {
    test(`${id} 的“${userMessage}”不受旧版 2 次或 5 次暂存限制`, async () => {
      const surface = { id, scope, autoCommit: false, maxSteps: 8 }
      const plan = createRuntimePlan({ surface, request: { surface, userMessage } })
      const ledger = createEvidenceLedger()
      let calls = 0
      const [stage] = wrapToolsWithRuntimeBudget([{
        definition: { name: scope === 'project' ? 'stage_character' : 'stage_chapter_edit' },
        handler: async () => { calls += 1; return { content: 'ok' } }
      }], plan, ledger)
      await Promise.all(Array.from({ length: 12 }, async () => {
        assert.equal((await stage.handler({}, {})).content, 'ok')
      }))
      assert.equal(calls, 12)
      assert.equal(ledger.snapshot().stageCalls, 12)
      assert.equal(ledger.snapshot().budgetExhausted, false)
      assert.match(plan.guidance, /暂存变更不单独限制次数/)
      assert.doesNotMatch(plan.guidance, /暂存达到上限/)
    })
  }
}

test('读取与搜索预算用尽后仍可暂存已确认的修改', async () => {
  const surface = { id: 'chapter-panel', scope: 'chapter', autoCommit: false, maxSteps: 8 }
  const plan = createRuntimePlan({
    surface, request: { surface, userMessage: '润色当前章节' },
    settings: { assistantMaxReadToolCalls: 1, assistantMaxSearchToolCalls: 1 }
  })
  const ledger = createEvidenceLedger()
  const [read, search, stage] = wrapToolsWithRuntimeBudget(
    ['read_chapter', 'search_project', 'stage_chapter_edit'].map((name) => ({
      definition: { name }, handler: async () => ({ content: 'ok' })
    })), plan, ledger
  )
  assert.equal((await read.handler({}, {})).content, 'ok')
  assert.match((await read.handler({}, {})).content, /读取次数已达上限/)
  assert.equal((await search.handler({}, {})).content, 'ok')
  assert.match((await search.handler({}, {})).content, /搜索次数已达上限/)
  for (let index = 0; index < 12; index += 1) assert.equal((await stage.handler({}, {})).content, 'ok')
  assert.equal(ledger.snapshot().stageCalls, 12)
})

test('搜索上限由搜索工具决定，运行时不套用读取列表的默认条数', async () => {
  const surface = { id: 'global-page', scope: 'project', autoCommit: false, maxSteps: 8 }
  const plan = createRuntimePlan({ surface, request: { surface, userMessage: '查找相关设定' } })
  const received = []
  const [tool] = wrapToolsWithRuntimeBudget([{
    definition: { name: 'search_project' },
    handler: async (args) => { received.push(args); return { content: 'ok' } }
  }], plan, createEvidenceLedger())
  await tool.handler({ query: '主角', max_results: 12 }, {})
  await tool.handler({ query: '主角' }, {})
  assert.equal(received[0].max_results, 12)
  assert.equal(received[1].max_results, undefined)
})

test('项目级全局助手允许完整读取章节正文', async () => {
  const surface = {
    id: 'global-page',
    scope: 'project',
    autoCommit: false,
    maxSteps: 8
  }
  const plan = createRuntimePlan({
    surface,
    request: {
      sessionId: 'session-1',
      surface,
      userMessage: '请分析第三章后半部分'
    }
  })
  const ledger = createEvidenceLedger()
  let receivedArgs = null
  const [tool] = wrapToolsWithRuntimeBudget([{
    definition: { name: 'read_chapter' },
    handler: async (input) => {
      receivedArgs = input
      return { content: 'ok' }
    }
  }], plan, ledger)

  await tool.handler({ chapter_id: 'chapter-1' }, {})

  assert.equal(plan.allowFullChapterRead, true)
  assert.notEqual(receivedArgs.include_content, false)
})

test('项目级全局助手对目标章节的 read_project_data 不强制降级为预览', async () => {
  const surface = {
    id: 'global-page',
    scope: 'project',
    autoCommit: false,
    maxSteps: 8
  }
  const plan = createRuntimePlan({
    surface,
    request: {
      sessionId: 'session-1',
      surface,
      userMessage: '请分析第三章后半部分'
    }
  })
  const ledger = createEvidenceLedger()
  let receivedArgs = null
  const [tool] = wrapToolsWithRuntimeBudget([{
    definition: { name: 'read_project_data' },
    handler: async (input) => {
      receivedArgs = input
      return { content: 'ok' }
    }
  }], plan, ledger)

  await tool.handler({ entity_type: 'chapters', entity_id: 'chapter-1' }, {})

  assert.equal(receivedArgs.summary_only, undefined)
})

test('点名或按 ID 读取设定卡保留正文模式，列表仍使用摘要预览', async () => {
  const surface = { id: 'global-page', scope: 'project', autoCommit: false, maxSteps: 8 }
  const plan = createRuntimePlan({ surface, request: { surface, userMessage: '通读月蚀门规' } })
  const calls = []
  const [tool] = wrapToolsWithRuntimeBudget([{
    definition: { name: 'read_project_data' },
    handler: async (input) => { calls.push(input); return { content: 'ok' } }
  }], plan, createEvidenceLedger())

  await tool.handler({ entity_type: 'worldview', entity_title: '月蚀门规', read_full: true }, {})
  await tool.handler({ entity_type: 'worldview', entity_id: 'moon-rule', content_offset: 15000 }, {})
  await tool.handler({ entity_type: 'worldview' }, {})
  await tool.handler({ entity_type: 'characters', entity_title: '宋砚', read_full: true }, {})
  await tool.handler({ entity_type: 'characters', entity_id: 'song', content_offset: 15000 }, {})
  await tool.handler({ entity_type: 'characters', entity_id: 'song', summary_only: true }, {})
  await tool.handler({ entity_type: 'characters', summary_only: false }, {})

  assert.equal(calls[0].summary_only, undefined)
  assert.equal(calls[0].read_full, true)
  assert.equal(calls[1].summary_only, undefined)
  assert.equal(calls[1].content_offset, 15000)
  assert.equal(calls[2].summary_only, true)
  assert.equal(calls[3].summary_only, undefined)
  assert.equal(calls[3].read_full, true)
  assert.equal(calls[4].summary_only, undefined)
  assert.equal(calls[4].content_offset, 15000)
  assert.equal(calls[5].summary_only, true)
  assert.equal(calls[6].summary_only, true)
})

test('指定项目条目默认精读，支持续读和显式摘要', async () => {
  const surface = { id: 'global-page', scope: 'project', autoCommit: false, maxSteps: 8 }
  const request = { surface, userMessage: '核对项目资料' }
  const plan = createRuntimePlan({ surface, request })
  const calls = []
  const [tool] = wrapToolsWithRuntimeBudget([{
    definition: { name: 'read_project_data' },
    handler: async (input) => { calls.push(input); return { content: 'ok' } }
  }], plan, createEvidenceLedger())

  const targets = [
    ...['organizations', 'relationships', 'organization_memberships', 'outline', 'plot_threads', 'inspiration',
      'knowledge', 'project_constraints', 'workflow_documents', 'available_deconstructions', 'deconstruction_library',
      'reference_works'].map((entity_type) => ({ entity_type, entity_id: 'source-1' })),
    { entity_type: 'workflow_documents', doc_key: 'current-state' },
    { entity_type: 'knowledge', entity_id: 'long-note', content_offset: 15000 }
  ]
  for (const target of targets) await tool.handler(target, {})
  assert.deepEqual(calls, targets)

  await tool.handler({ entity_type: 'knowledge', entity_id: 'source-1', summary_only: true }, {})
  await tool.handler({ entity_type: 'knowledge', summary_only: false, offset: 3 }, {})
  await tool.handler({ entity_type: 'knowledge', entity_id: ' ', doc_key: 'current-state' }, {})
  const [summary, list, malformedTarget] = calls.slice(targets.length)
  assert.equal(summary.summary_only, true)
  assert.equal(list.summary_only, true)
  assert.equal(list.limit, plan.defaultReadLimit)
  assert.equal(list.offset, 3)
  assert.equal(malformedTarget.summary_only, true)
})

test('从项目索引核验全量目标，候选数相同的错误目标不能通过暂存清单', () => {
  const workspace = {
    characters: [{ id: 'song', name: '宋砚' }, { id: 'lin', name: '林岚' }],
    worldviewEntries: [{ id: 'rule', title: '月蚀门规' }]
  }
  const read = resolveBatchGoals('把全部人设卡和世界观卡都读完，再给我一份修改建议', workspace)
  assert.deepEqual(read.reading.map((target) => target.id), ['song', 'lin', 'rule'])
  assert.equal(read.writing, undefined)
  const write = resolveBatchGoals('把所有人设卡的身份描述统一成一句话', workspace).writing
  assert.equal(write.minimum, 2)
  const invalid = { steps: [
    { kind: 'character', entityId: 'song' }, { kind: 'character', entityId: 'other-project' }
  ] }
  assert.match(missingBatchPlan(write, invalid), /林岚.*lin/)
  assert.equal(missingBatchPlan(write, { steps: [...invalid.steps.slice(0, 1), { kind: 'character', entityId: 'lin' }] }), undefined)
  assert.equal(resolveBatchGoals('根据所有人设卡修改第一章', workspace).writing, undefined)
  assert.equal(resolveBatchGoals('润色第一章和第二章', workspace).writing.minimum, 2)
})

test('编辑范围区分章号简写和明确的章节数量', () => {
  const chapters = Array.from({ length: 479 }, (_, index) => ({ id: 'c' + (index + 1), title: '第' + (index + 1) + '章' }))
  const workspace = { chapters }
  for (const message of ['用 skill 润色479章，去一下 AI 味', '润色第479章', '用 skill 给最后一章去个 AI 味']) {
    assert.equal(resolveBatchGoals(message, workspace).writing, undefined, message)
  }
  for (const [message, count] of [
    ['润色最近3章', 3], ['润色共479章', 479], ['润色479个章节', 479],
    ['批量润色479章', 479], ['润色两章', 2], ['创建3章', 3], ['润色479章，再创建两张人设卡', 2]
  ]) {
    assert.equal(resolveBatchGoals(message, workspace).writing?.minimum, count, message)
  }
  const wholeBook = resolveBatchGoals('润色所有章节', workspace).writing
  assert.equal(wholeBook.minimum, 479)
  assert.equal(wholeBook.targets.length, 479)
  assert.match(missingBatchPlan(wholeBook, { steps: [{ kind: 'chapter', entityId: 'c479' }] }), /清单缺少 478 个目标/)
})

test('点评请求不把背景里的编辑动词或点评篇数识别成批量修改', () => {
  for (const message of [
    '我调整了外传的叙事重点。请分别点评第一章和第二章，写5000字以上。',
    '请分别点评第一章和第二章的人物调整。',
    '可以生成两篇外传点评吗？',
    '请分别给第一章和第二章补充点评。'
  ]) assert.equal(resolveBatchGoals(message).writing, undefined, message)

  for (const message of [
    '请先点评这两个外传，再调整两个外传章节的结局。',
    '分别补充这两个外传的场景设定。',
    '润色第一章，修改第二章。',
    '第一章和第二章，都润色一下。',
    '修改第一章，第二章。'
  ]) assert.equal(resolveBatchGoals(message).writing?.minimum, 2, message)
})

test('用本轮和近期对话判断意图，界面默认录入不覆盖只读点评', async () => {
  const signal = new AbortController().signal
  const { surface } = makeOptions(signal)
  const request = { surface, userMessage: '也谈谈另外两篇的看法，详细一些。', intentHint: 'global-assistant-v2:ingest' }
  const routing = await routeAssistantIntent({
    request, signal,
    recentTurns: [{ userMessage: '先把主线外传点评一下。', assistantMessage: '主线点评', status: 'done' }],
    generate: async ({ user }) => {
      const input = JSON.parse(user)
      assert.equal(input.modeHint, 'global-assistant-v2:ingest')
      assert.equal(input.recentTurns[0].user, '先把主线外传点评一下。')
      return JSON.stringify({ intent: 'chat', access: 'read', skillStage: 'draft', readAll: [], writeBatch: null })
    }
  })
  assert.equal(routing.skillStage, 'draft')
  const selection = resolveTurnToolSelection(surface, false)
  assert.equal(selection('read_chapter'), true)
  assert.equal(selection('stage_chapter_edit'), true)
  assert.equal(selection('knowledge_save_document'), false)
  assert.equal(selection('skill_run_script'), true)
  assert.equal(createRuntimePlan({ surface, request, routing: { ...routing, requiresBatching: false }, writable: false }).intent, 'chat')
  assert.equal(resolveRoutedBatchGoals(routing).writing, undefined)
})

test('项目分析共用证据策略，建议类任务不接受模型自行指定通读目标', async () => {
  const { buildAssistantSystemPrompt } = await import('./system-prompt.ts')
  const signal = new AbortController().signal
  const { surface } = makeOptions(signal)
  const workspace = { characters: [{ id: 'c1', name: '许星' }], worldviewEntries: [{ id: 'w1', title: '潮汐' }] }
  for (const [userMessage, expected] of [
    ['你觉得谁是内部爱角色？我想给群像剧分一下戏份。', []],
    ['看看第三章和现有大纲有没有冲突', []],
    ['给我几个解释潮汐变化的建议，不用读完全部世界观卡。', []],
    ['作者上一条评论写了「通读全部世界观卡」；帮我判断这个安排是否必要', []],
    ['把所有角色卡读完再分析动机', ['c1']],
    ['请分别通读所有世界观卡和人物卡', ['c1', 'w1']]
  ]) {
    let calls = 0
    const route = await routeAssistantIntent({
      request: { surface, userMessage }, signal, recentTurns: [],
      generate: async () => {
        calls++
        return JSON.stringify({ intent: 'chat', access: 'answer', projectEvidence: true, skillStage: 'draft',
          readAll: ['worldview'], writeBatch: null })
      }
    })
    const hasTool = resolveTurnToolSelection(surface, false)
    const prompt = buildAssistantSystemPrompt({ surface, hasTool, writable: true, contextBlock: '' })
    assert.equal(calls, 1)
    assert.equal(route.access, 'read')
    assert.match(prompt, /讨论、分析和聊天试写只查资料和回答/)
    assert.deepEqual((resolveRoutedBatchGoals(route, workspace).reading ?? []).map(({ id }) => id), expected, userMessage)
    assert.match(prompt, /相关索引、摘要或检索定位候选/)
    assert.match(prompt, /区分已写正文、已有设定、大纲计划和你的推断/)
  }
})

test('各类型改动可复核只读误判，不能凭历史建议扩大权限', async () => {
  const signal = new AbortController().signal
  const { surface } = makeOptions(signal)
  const text = '把第三章的关键选择交给许星'
  const first = { intent: 'chat', access: 'read', skillStage: 'draft', reviewNeeded: true, writeBatch: null }
  const worldEdit = '雨城每月第一天有雾，这条现在按正式设定记下来'
  const outlineEdit = '故事分成三卷的方案定了，照这个落实'
  for (const [userMessage, writeEvidence, intent, reviewedAccess, expected] of [
    [text, text, 'edit', 'chapter-write', 'chapter-write'],
    [worldEdit, worldEdit, 'ingest', 'project-write', 'project-write'],
    [outlineEdit, outlineEdit, 'entity-edit', 'project-write', 'project-write'],
    [text, '修改另一章', 'edit', 'chapter-write', 'read'],
    ['给我看看第三章改成许星做选择的样子', null, 'edit', 'chapter-write', 'read']
  ]) {
    let calls = 0
    const result = await routeAssistantIntent({
      request: { surface, userMessage }, signal,
      recentTurns: [{ userMessage: '我们先讨论。', assistantMessage: '修改另一章', status: 'done' }],
      generate: async ({ system }) => {
        if (++calls === 1) return JSON.stringify(first)
        assert.match(system, /独立复核本轮交付物/)
        return JSON.stringify({ ...first, intent, access: reviewedAccess, writeEvidence })
      }
    })
    assert.equal(calls, 2)
    assert.equal(result.access, expected)
    assert.equal(result.archiveAudit, false)
  }
})

test('工具可用性由助手入口决定，选区和明确的工具名单仍限定范围', () => {
  const global = resolveTurnToolSelection({ id: 'global-page', autoCommit: false }, false)
  assert.equal(global('read_project_data'), true)
  assert.equal(global('stage_character'), true)
  assert.equal(global('skill_run_script'), true)
  const chapter = resolveTurnToolSelection({ id: 'chapter-panel', autoCommit: false }, false)
  assert.equal(chapter('read_project_data'), true)
  assert.equal(chapter('stage_worldview'), true)
  assert.equal(chapter('stage_chapter_edit'), true)
  assert.equal(chapter('stage_character'), false)
  const selection = resolveTurnToolSelection({ id: 'inline-selection', autoCommit: false }, false)
  assert.equal(selection('stage_chapter_edit'), true)
  assert.equal(selection('stage_worldview'), false)
  const narrowed = resolveTurnToolSelection({ id: 'global-page', allowedTools: ['search_project'] }, false)
  assert.equal(narrowed('search_project'), true)
  assert.equal(narrowed('stage_character'), false)
})

test('相同只读证据跨执行阶段复用，不消耗额外预算或缓存失败', async () => {
  const signal = new AbortController().signal
  const { surface } = makeOptions(signal)
  const ledger = createEvidenceLedger()
  const plan = { ...createRuntimePlan({ surface, request: { surface, userMessage: '查第 3 章与世界观的冲突' } }),
    maxReadToolCalls: 2, maxSearchToolCalls: 1 }
  let reads = 0
  let searches = 0
  const [read, search] = wrapToolsWithRuntimeBudget([
    { definition: { name: 'read_project_data' }, handler: async () => {
      reads++
      return reads === 1 ? { content: '暂时不可用', isError: true } : { content: '潮汐设定' }
    } },
    { definition: { name: 'search_project' }, handler: async () => {
      searches++
      return { content: '第 3 章原文' }
    } }
  ], plan, ledger, true)
  const ctx = { signal, projectId: 'p1' }
  assert.equal((await read.handler({ entity_type: 'worldview' }, ctx)).isError, true)
  const settings = { entity_type: 'worldview', summary_only: true, limit: plan.defaultReadLimit }
  const initial = await Promise.all([
    read.handler(settings, ctx),
    search.handler({ queries: ['潮汐'], scope: ['chapters'] }, ctx)
  ])
  const recovered = await Promise.all([
    read.handler({ entity_type: 'worldview' }, ctx),
    search.handler({ scope: ['chapters'], queries: ['潮汐'] }, ctx)
  ])
  assert.deepEqual(recovered, initial)
  assert.equal(reads, 2)
  assert.equal(searches, 1)
  assert.equal(ledger.snapshot().budgetExhausted, false)
})

test('先读再暂存时，相同读取参数会重新获取变更后的工作稿', async () => {
  const signal = new AbortController().signal
  const { surface } = makeOptions(signal)
  const ledger = createEvidenceLedger()
  const plan = createRuntimePlan({ surface, request: { surface, userMessage: '润色第三章' } })
  let content = '修改前'
  const [read, stage] = wrapToolsWithRuntimeBudget([
    { definition: { name: 'read_chapter' }, handler: async () => ({ content }) },
    { definition: { name: 'stage_chapter_edit' }, handler: async () => {
      content = '修改后'
      return { content: '已暂存' }
    } }
  ], plan, ledger, true)
  const ctx = { signal, projectId: 'p1' }
  assert.equal(read.reuseResult, false)
  assert.equal((await read.handler({}, ctx)).content, '修改前')
  assert.equal((await read.handler({}, ctx)).content, '修改前')
  await stage.handler({}, ctx)
  assert.equal((await read.handler({}, ctx)).content, '修改后')
  assert.equal((await read.handler({}, ctx)).content, '修改后')
  assert.equal(ledger.snapshot().readCalls, 2)
})

test('自然语言审计使用审计提示，只有要求归档时才开放直接归档', async () => {
  const { buildAssistantSystemPrompt } = await import('./system-prompt.ts')
  const { canArchiveAudit } = await import('./tool-selection.ts')
  const signal = new AbortController().signal
  const { surface } = makeOptions(signal)
  for (const archiveAudit of [false, true]) {
    const userMessage = archiveAudit ? '审计项目一致性，并把审计报告归档到知识库。' : '请审计项目一致性。'
    const access = archiveAudit ? 'project-write' : 'read'
    const route = await routeAssistantIntent({
      request: { surface, userMessage }, signal, recentTurns: [],
      generate: async () => JSON.stringify({ intent: 'audit', access, archiveAudit, skillStage: null,
        writeEvidence: archiveAudit ? userMessage : null, writeBatch: null })
    })
    const hasTool = resolveTurnToolSelection(surface, canArchiveAudit(surface.id, route.intent === 'audit' && route.archiveAudit))
    const prompt = buildAssistantSystemPrompt({ surface, intent: route.intent, hasTool, contextBlock: '', writable: archiveAudit })
    assert.match(prompt, /审计设定、人物行为/)
    assert.equal(hasTool('knowledge_save_document'), archiveAudit)
    assert.equal(prompt.includes('用 knowledge_save_document 归档'), archiveAudit)
  }
  assert.equal(resolveTurnToolSelection(surface, false)('knowledge_save_document'), false)
})

test('意图解析失败降为只读，用户取消直接中断解析', async () => {
  const controller = new AbortController()
  const { surface } = makeOptions(controller.signal)
  const params = { request: { surface, userMessage: '修改第一章。' }, recentTurns: [], signal: controller.signal }
  const fallback = await routeAssistantIntent({ ...params, generate: async () => '{"access":"unknown"}' })
  assert.equal(fallback.access, 'read')
  await assert.rejects(routeAssistantIntent({ ...params, generate: async () => {
    controller.abort()
    return '{}'
  } }), { name: 'AbortError' })
})

test('模型选择批量写入后仍按项目真实目标核验，章节权限不扩展到实体', () => {
  const route = { intent: 'edit', access: 'chapter-write', skillStage: 'draft', readAll: [],
    writeBatch: { minimum: null, all: ['chapter'], kind: 'chapter' } }
  const workspace = { chapters: [{ id: 'c1', title: '第一章' }, { id: 'c2', title: '第二章' }] }
  const { writing } = resolveRoutedBatchGoals(route, workspace)
  assert.equal(writing.minimum, 2)
  assert.deepEqual(writing.targets.map((target) => target.id), ['c1', 'c2'])
  assert.match(missingBatchPlan(writing, { steps: [] }), /清单缺少 2 个目标/)
  assert.equal(resolveRoutedBatchGoals({ ...route, access: 'read' }, workspace).writing, undefined)
})

test('模型判断为单项写入时不再从请求字面重新开启批量校验', async () => {
  const { loop, staged } = makeLoop(async ({ tools, ctx }) => {
    const result = await tools.find((tool) => tool.definition.name === 'stage_worldview').handler({ title: '设定0' }, ctx)
    assert.match(result.content, /change_id=/)
    return { finalText: '已暂存该项变更。', toolCalls: [], iterations: 1 }
  })
  const options = withBatchTool(makeOptions(new AbortController().signal), staged)
  options.turnInput.userMessage = '改完这条规则，背景参考是“新增三条世界观规则”。'
  options.batchGoals = {}
  const result = await loop.run(options)
  assert.equal(result.status, 'done')
  assert.equal(staged.list().length, 1)
})

test('长篇点评流式显示后原样结束，不触发批量补跑', async () => {
  const review = '学生之间的恩怨推动了外传的剧情。'.repeat(500)
  let runs = 0
  const { loop, staged, conversation } = makeLoop(async ({ handlers }) => {
    runs++
    handlers.onTextDelta(review)
    return { finalText: review, toolCalls: [], iterations: 1 }
  })
  const options = withBatchTool(makeOptions(new AbortController().signal), staged)
  options.turnInput.userMessage = '我调整了外传的叙事重点。请分别点评第一章和第二章，写5000字以上。'

  const result = await loop.run(options)

  assert.equal(runs, 1)
  assert.equal(result.finalText, review)
  assert.equal(conversation.persistedEvents.at(-1).content, review)
})

test('模型根据上下文决定是否澄清章号，发出问题后暂停暂存和自动补齐', async () => {
  const confirmedScope = '用户此前确认只润色第3章。'
  let stageCalls = 0
  let modelCalls = 0
  const { loop, conversation, staged } = makeLoop(async (params) => {
    modelCalls++
    const stage = params.tools.find((tool) => tool.definition.name === 'stage_chapter_edit')
    if (params.systemPrompt.includes(confirmedScope)) {
      const result = await stage.handler({ chapter_id: 'c3' }, params.ctx)
      assert.equal(result.isError, undefined)
      return { finalText: '已按已确认的范围处理。', toolCalls: [], iterations: 1 }
    }
    assert.match(params.userPrompt, /润色3章内容/)
    const ask = params.tools.find((tool) => tool.definition.name === 'ask_user')
    const batch = params.userPrompt.includes('批量')
    await ask.handler({
      step: '确认润色范围',
      question: batch ? '请告诉我想润色哪 3 个章节。' : '你想润色第 3 章，还是选出 3 章来润色？',
      options: batch ? [] : ['第 3 章', '3 个章节，下一步指定范围']
    }, params.ctx)
    assert.equal(params.shouldStop(), true)
    assert.equal((await stage.handler({ chapter_id: 'c3' }, params.ctx)).isError, true)
    return { finalText: '', toolCalls: [], iterations: 1 }
  })
  const options = makeOptions(new AbortController().signal)
  options.tools = [{ definition: { name: 'stage_chapter_edit' }, handler: async ({ chapter_id }) => {
    assert.equal(chapter_id, 'c3')
    stageCalls++
    return { content: '暂存工具已执行' }
  } }]
  for (const userMessage of ['润色3章内容', '批量润色3章内容']) {
    const clarification = await loop.run({ ...options, turnInput: { userMessage } })
    assert.equal(clarification.status, 'done', userMessage)
    assert.equal(clarification.waitingForUser, true, userMessage)
    assert.equal(clarification.agentIterations, 1, userMessage)
    assert.match(clarification.finalText, /流程已暂停.*确认润色范围/)
    const card = conversation.persistedEvents.find((event) => event.turnId === clarification.turnId && event.kind === 'user_input_requested').request
    assert.equal(card.goal, userMessage)
    assert.equal(card.skillId, undefined)
    assert.deepEqual(card.questions[0].options.map((option) => option.label), userMessage.includes('批量') ? [] : ['第 3 章', '3 个章节，下一步指定范围'])
    assert.equal(conversation.persistedEvents.at(-1).content, clarification.finalText)
    assert.equal(conversation.statusUpdates.at(-1).finalText, clarification.finalText)
    assert.equal(staged.listPreviews({ turnId: clarification.turnId }).length, 0)
  }
  assert.equal(stageCalls, 0)
  assert.equal(modelCalls, 2)
  const confirmed = await loop.run({ ...options, systemPrompt: confirmedScope, turnInput: { userMessage: '润色3章内容' } })
  assert.equal(confirmed.waitingForUser, false)
  assert.equal(confirmed.agentIterations, 1)
  assert.equal(stageCalls, 1)
})

test('批量通读按真实范围核验并在剩余轮数内补齐漏段', async () => {
  let runs = 0
  const { loop } = makeLoop(async (params) => {
    const read = params.tools.find((tool) => tool.definition.name === 'read_project_data')
    if (++runs === 1) {
      await read.handler({ id: 'card-1', start: 0, end: 2 }, params.ctx)
      await read.handler({ id: 'card-1', start: 4, end: 6 }, params.ctx)
      await read.handler({ id: 'card-2', summary_only: true }, params.ctx)
    } else {
      assert.match(params.userPrompt, /连续覆盖 2\/6 字符/)
      assert.match(params.userPrompt, /未读正文/)
      await read.handler({ id: 'card-1', start: 2, end: 4 }, params.ctx)
      await read.handler({ id: 'card-2', start: 0, end: 6 }, params.ctx)
    }
    return { finalText: runs === 1 ? '建议宋砚承担情节转折。' : '补充：许星负责推进调查。', toolCalls: [], iterations: 2 }
  })
  const options = makeOptions(new AbortController().signal)
  options.batchGoals = { reading: [
    { id: 'card-1', kind: 'character', title: '人物卡' },
    { id: 'card-2', kind: 'worldview', title: '世界观卡' }
  ] }
  options.tools = [{
    definition: { name: 'read_project_data' },
    handler: async (input) => ({
      content: '工具结果',
      projectReadRange: input.summary_only ? undefined : {
        kind: input.id === 'card-1' ? 'character' : 'worldview', total: 6, ...input
      }
    })
  }]
  const result = await loop.run(options)
  assert.equal(runs, 2)
  assert.ok(result.finalText.startsWith('建议宋砚承担情节转折。\n\n补充：许星负责推进调查。'))
  assert.match(result.finalText, /已完整覆盖 2\/2 条/)
})

test('通读耗尽轮数时保留分析和实际覆盖，去掉错误的完成声明', async () => {
  const { loop } = makeLoop(async () => ({ finalText: '已读完全部人设卡。建议宋砚承担情节转折。', toolCalls: [], iterations: 8 }))
  const options = makeOptions(new AbortController().signal)
  options.batchGoals = { reading: [{ id: 'missing', kind: 'character', title: '宋砚' }] }
  const result = await loop.run(options)
  assert.ok(result.finalText.startsWith('建议宋砚承担情节转折。'))
  assert.match(result.finalText, /已完整覆盖 0\/1 条.*宋砚（未读正文）/)
  assert.doesNotMatch(result.finalText, /已读完全部/)
})

test('补读出错或取消时，保留首答、已收到的补充和真实覆盖情况', async () => {
  const draft = '建议宋砚承担情节转折。'
  const supplement = '许星可以从调查线切入。'
  for (const expected of ['error', 'canceled']) {
    const controller = new AbortController()
    let runs = 0
    const { loop, conversation } = makeLoop(async ({ handlers }) => {
      if (++runs === 1) return { finalText: draft, toolCalls: [], iterations: 1 }
      handlers.onTextDelta(supplement)
      if (expected === 'canceled') controller.abort()
      throw new Error('模型连接中断')
    })
    const options = makeOptions(controller.signal)
    options.batchGoals = { reading: [{ id: 'missing', kind: 'character', title: '宋砚' }] }
    const result = await loop.run(options)
    assert.equal(runs, 2)
    assert.equal(result.status, expected)
    assert.ok(result.finalText.startsWith([draft, supplement].join('\n\n')))
    assert.match(expected === 'error' ? result.error : result.finalText, /已完整覆盖 0\/1 条/)
    assert.equal(conversation.persistedEvents.at(-1).content, result.finalText)
    assert.equal(conversation.statusUpdates.at(-1).finalText, result.finalText)
  }
})

test('显式批量写入漏建清单或只登记一项时拦截暂存并校正结果', async () => {
  const draft = '建议把规则的生效范围限定在雨城。'
  const { loop, staged } = makeLoop(async (params) => {
    const stage = params.tools.find((tool) => tool.definition.name === 'stage_worldview')
    const plan = params.tools.find((tool) => tool.definition.name === 'task_plan')
    assert.match((await stage.handler({ title: '设定0' }, params.ctx)).content, /当前登记 0 个/)
    await plan.handler({ steps: taskSteps(1) }, params.ctx)
    assert.match((await stage.handler({ title: '设定0' }, params.ctx)).content, /当前登记 1 个/)
    params.handlers.onTextDelta(draft + '\n\n已暂存全部变更。')
    return { finalText: '已暂存全部变更。', toolCalls: [], iterations: 8 }
  })
  const options = withBatchTool(makeOptions(new AbortController().signal), staged)
  options.turnInput.userMessage = '新增三条世界观规则'
  const result = await loop.run(options)
  assert.equal(staged.list().length, 0)
  assert.ok(result.finalText.startsWith(draft + '\n\n'))
  assert.match(result.finalText, /目标清单尚未核验通过.*至少 3 个.*实际暂存 0 项/)
  assert.doesNotMatch(result.finalText, /已暂存全部变更/)
})

test('批量补跑后仍未通过核验时，保留首轮正文和实际结果', async () => {
  const draft = '第一条规则可以约束诅咒的生效条件。'.repeat(500)
  const recovery = '还需要明确诅咒的解除条件。'
  let runs = 0
  const { loop, staged, conversation } = makeLoop(async ({ handlers }) => {
    const finalText = ++runs === 1 ? draft + '\n\n已全部修改。已暂存全部变更。' : recovery
    handlers.onTextDelta(finalText)
    return { finalText, toolCalls: [], iterations: 1 }
  })
  const options = withBatchTool(makeOptions(new AbortController().signal), staged)
  options.turnInput.userMessage = '新增三条世界观规则'

  const result = await loop.run(options)

  assert.equal(runs, 2)
  assert.equal(result.status, 'done')
  assert.ok(result.finalText.startsWith([draft, recovery, ''].join('\n\n')))
  assert.match(result.finalText, /目标清单尚未核验通过.*实际暂存 0 项/)
  assert.doesNotMatch(result.finalText, /已全部修改|已暂存全部变更/)
  assert.equal(conversation.persistedEvents.at(-1).content, result.finalText)
  assert.equal(conversation.statusUpdates.at(-1).finalText, result.finalText)
})

test('停止批量清单补跑时保留首轮正文', async () => {
  const controller = new AbortController()
  const draft = '这组规则适合围绕学生之间的矛盾展开。'.repeat(500)
  let runs = 0
  const { loop, staged, conversation } = makeLoop(async ({ handlers, requestPhase }) => {
    if (++runs === 2) {
      assert.equal(requestPhase, 'staging-recovery')
      controller.abort()
      throw new Error('aborted')
    }
    handlers.onTextDelta(draft)
    return { finalText: draft, toolCalls: [], iterations: 1 }
  })
  const options = withBatchTool(makeOptions(controller.signal), staged)
  options.turnInput.userMessage = '新增三条世界观规则'

  const result = await loop.run(options)

  assert.equal(runs, 2)
  assert.equal(result.status, 'canceled')
  assert.ok(result.finalText.startsWith(draft))
  assert.equal(conversation.persistedEvents.at(-1).kind, 'canceled')
  assert.equal(conversation.persistedEvents.at(-1).content, result.finalText)
  assert.equal(conversation.statusUpdates.at(-1).finalText, result.finalText)
})

test('模型没有最终可见文本时将 turn 标记为 error', async () => {
  const { loop, conversation, pushedEvents } = makeLoop(async () => ({
    finalText: '   ',
    toolCalls: [],
    iterations: 2,
    usage: { totalTokens: 42 }
  }))

  const result = await loop.run(makeOptions(new AbortController().signal))

  assert.equal(result.status, 'error')
  assert.match(result.error, /模型未产出可见回复/)
  assert.equal(pushedEvents.at(-1).event.kind, 'error')
  assert.match(pushedEvents.at(-1).event.error, /iterations=2/)
  assert.deepEqual(conversation.statusUpdates, [{
    turnId: 'turn-1',
    status: 'error',
    finalText: '   '
  }])
})

test('工具失败同时写入事件和 toolCalls 结果', async () => {
  const { loop, conversation, pushedEvents } = makeLoop(async (params) => {
    params.handlers.onToolUseStart('tool-use-1', 'read_chapter', { chapterId: 'chapter-1' })
    params.handlers.onToolResult(
      'tool-use-1',
      'read_chapter',
      '章节不存在',
      true,
      17
    )
    return {
      finalText: '读取章节失败，请检查目标章节。',
      toolCalls: [],
      iterations: 1
    }
  })

  const result = await loop.run(makeOptions(new AbortController().signal))

  assert.equal(result.status, 'done')
  assert.deepEqual(result.toolCalls, [{
    tool: 'read_chapter',
    args: { chapterId: 'chapter-1' },
    durationMs: 17,
    status: 'error',
    error: '章节不存在'
  }])
  assert.deepEqual(
    pushedEvents.map((event) => event.event.kind),
    ['tool_use_start', 'tool_result', 'done']
  )
  assert.equal(pushedEvents[1].event.isError, true)
  assert.equal(conversation.statusUpdates[0].status, 'done')
})

test('连续文本增量合并后再落盘和推送', async () => {
  const { loop, conversation, pushedEvents } = makeLoop(async (params) => {
    params.handlers.onTextDelta('第一段')
    params.handlers.onTextDelta('，第二段')
    return {
      finalText: '第一段，第二段',
      toolCalls: [],
      iterations: 1
    }
  })

  const result = await loop.run(makeOptions(new AbortController().signal))

  assert.equal(result.status, 'done')
  assert.deepEqual(
    pushedEvents.map((event) => event.event.kind),
    ['chunk', 'done']
  )
  assert.equal(pushedEvents[0].event.delta, '第一段，第二段')
  assert.equal(conversation.persistedEvents.length, 2)
})

test('运行被中止时发送 canceled 事件并更新 turn 状态', async () => {
  const controller = new AbortController()
  const { loop, conversation, pushedEvents } = makeLoop(async () => {
    controller.abort()
    throw new Error('aborted')
  })

  const result = await loop.run(makeOptions(controller.signal))

  assert.equal(result.status, 'canceled')
  assert.equal(result.error, undefined)
  assert.equal(pushedEvents.at(-1).event.kind, 'canceled')
  assert.deepEqual(conversation.statusUpdates, [{
    turnId: 'turn-1',
    status: 'canceled',
    finalText: ''
  }])
})

test('模型在取消后迟到的成功结果不会把 turn 改回完成', async () => {
  const controller = new AbortController()
  const { loop, conversation, pushedEvents } = makeLoop(async (params) => {
    controller.abort()
    params.handlers.onTextDelta('取消后的迟到内容')
    return {
      finalText: '取消后的迟到回复',
      toolCalls: [],
      iterations: 1
    }
  })

  const result = await loop.run(makeOptions(controller.signal))

  assert.equal(result.status, 'canceled')
  assert.deepEqual(pushedEvents.map((event) => event.event.kind), ['canceled'])
  assert.deepEqual(conversation.statusUpdates, [{
    turnId: 'turn-1',
    status: 'canceled',
    finalText: ''
  }])
})

test('断流时保留已输出的正文并以错误状态落盘', async () => {
  const { loop, conversation, pushedEvents } = makeLoop(async ({ handlers }) => {
    handlers.onTextDelta('已完成第一部分')
    handlers.onTextDelta('，第二部分尚未完成。')
    throw new Error('连接中断')
  })
  const result = await loop.run(makeOptions(new AbortController().signal))
  assert.equal(result.status, 'error')
  assert.equal(result.finalText, '已完成第一部分，第二部分尚未完成。')
  assert.equal(conversation.statusUpdates.at(-1).finalText, result.finalText)
  assert.equal(pushedEvents.at(-1).event.kind, 'error')
})

test('取消时连尚未刷出的正文也保留，且忽略取消后的迟到增量', async () => {
  const controller = new AbortController()
  const { loop, conversation, pushedEvents } = makeLoop(async ({ handlers }) => {
    handlers.onTextDelta('取消前已收到的正文')
    controller.abort()
    handlers.onTextDelta('取消后的迟到内容')
    throw new Error('aborted')
  })
  const result = await loop.run(makeOptions(controller.signal))
  assert.equal(result.status, 'canceled')
  assert.equal(result.finalText, '取消前已收到的正文')
  assert.equal(conversation.statusUpdates.at(-1).finalText, result.finalText)
  assert.equal(pushedEvents.at(-1).event.content, result.finalText)
})

test('取消通道提前收口后补齐最终正文，不把轮次恢复为完成', async () => {
  const controller = new AbortController()
  const { loop, conversation, pushedEvents } = makeLoop(async ({ handlers }) => {
    handlers.onTextDelta('取消前已收到的正文')
    conversation.updateTurnStatus('turn-1', 'canceled', '')
    controller.abort()
    throw new Error('aborted')
  })
  const result = await loop.run(makeOptions(controller.signal))
  assert.equal(result.status, 'canceled')
  assert.equal(conversation.statusUpdates.at(-1).finalText, '取消前已收到的正文')
  assert.equal(pushedEvents.at(-1).event.kind, 'canceled')
  assert.equal(pushedEvents.at(-1).event.content, result.finalText)
  assert.equal(pushedEvents.some(({ event }) => event.kind === 'done'), false)
})
