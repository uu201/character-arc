import type {
  AiAgentStreamHandlers,
  AiKnowledgeDocumentDraft,
  AiRunUsage,
  AiTaskKnowledgeContext,
  AiTaskPayload,
  AiTaskResponse
} from '../shared-types'
import { normalizeSettings, validateSettings, resolveMaxTokens, shouldOmitMaxTokens } from '../settings'
import { getTaskHandler } from '../tasks'
import { getAllSkills, getSkillById, isSkillAllowedByPolicy, resolveSkillEnabledOverrides, resolveTaskSkills } from '../skills'
import { addAiRunUsage, aiGenerateTextWithUsage } from '../generate'
import { buildPromptInput } from '../runtime/context-builder'
import { enrichTaskContextForGeneration } from '../runtime/task-context'
import { buildRunMeta, buildResponsePreview } from '../runtime/run-meta'
import { logPrompt, logResponse, logSelection, logError } from '../runtime/logging'
import { buildRepairPrompt } from '../prompts/repair'
import { runAgent, type RunAgentResult } from './run-agent'
import { createSkillTools } from './tools/skill-tools'
import { createKnowledgeTools } from './tools/knowledge-tools'
import { createChapterTools } from './tools/chapter-tools'
import { createProjectDataTools } from './tools/project-data-tools'
import { buildAgentBehaviorRules, buildAgentSkillPlan } from './system-prompt'
import { formatAiErrorMessage } from '../error-message'

/**
 * 非流式 agent 各任务的工具循环步数上限。
 * 默认 8 步对深度任务太紧：reference-deep-analyze 要多轮读参考文件 + 项目数据，
 * outline-batch 需读大纲/角色再成稿，撞上限会被静默掐断导致结果残缺。
 */
function resolveAgentMaxSteps(taskName: AiTaskPayload['task']): number {
  switch (taskName) {
    case 'reference-deep-analyze':
      return 16
    case 'global-assistant':
      return 12
    case 'outline-batch':
      return 10
    case 'style-fingerprint-extract':
    default:
      return 8
  }
}

const NOOP_AGENT_HANDLERS: AiAgentStreamHandlers = {
  onTextDelta: () => {},
  onToolUseStart: () => {},
  onToolResult: () => {},
  onAgentStatus: () => {},
  onEditApplied: () => {},
  onEditProposed: () => {}
}

export async function runAgentTask(
  task: AiTaskPayload,
  knowledgeContext?: AiTaskKnowledgeContext,
  signal?: AbortSignal
): Promise<AiTaskResponse> {
  signal?.throwIfAborted()
  const settings = normalizeSettings(task.settings)
  validateSettings(settings)
  const startedAt = new Date().toISOString()
  const chapterId = String(task.context.chapterId ?? '').trim() || undefined

  const handler = getTaskHandler(task.task)
  const { projectId, skills: candidateSkills, policy } = await resolveTaskSkills(task)
  const mode = handler.useSkills === false ? 'off' : policy.mode
  signal?.throwIfAborted()
  logSelection(task.task, candidateSkills, knowledgeContext?.usedKnowledge ?? [])
  await enrichTaskContextForGeneration(task, settings)
  signal?.throwIfAborted()

  const candidateSkillDefs = candidateSkills
    .map((sel) => getSkillById(sel.id, projectId || undefined))
    .filter((s): s is NonNullable<typeof s> => Boolean(s))

  const userPrompt = String(task.context.userPrompt ?? '')
  const enabledOverrides = resolveSkillEnabledOverrides(task, projectId)
  const preferredId = task.task === 'reference-deep-analyze' ? 'story-long-analyze'
    : task.task === 'style-fingerprint-extract' ? 'style-fingerprint' : undefined
  const preferred = mode === 'auto' && preferredId ? getSkillById(preferredId, projectId) : undefined
  const mandatory = preferred && (enabledOverrides?.get(preferred.id) ?? preferred.enabled)
    && isSkillAllowedByPolicy(preferred, policy, userPrompt) ? preferred : undefined
  if (mandatory && !candidateSkillDefs.some((skill) => skill.id === mandatory.id)) candidateSkillDefs.unshift(mandatory)
  const skillPlan = buildAgentSkillPlan(candidateSkillDefs, mode, userPrompt, mode !== 'off', mandatory?.id)
  const usedSkillIds = skillPlan.items.filter((item) => item.state === 'injected').map((item) => item.id)

  // Agent 统一在系统提示中挂载技能，避免任务模板把候选正文也当作已启用技能。
  const input = buildPromptInput(task, [], knowledgeContext)
  const prompt = handler.buildPrompt({ ...input, injectedSkillIds: usedSkillIds })
  const baseMaxTokens = handler.resolveMaxTokens?.(input) ?? resolveMaxTokens(task) ?? 4096
  const maxTokens = shouldOmitMaxTokens(task.task) ? undefined : Math.max(baseMaxTokens, 16000)

  const globalAssistantRules = task.task === 'global-assistant' || task.task === 'global-assistant-proposal'
    ? [
        '',
        '## Global Assistant Agent Rules',
        '',
        '- Decide which project modules to inspect before answering. Do not rely only on short summaries when the request depends on concrete project facts.',
        '- Prefer `read_project_data` without `entity_type` to get a quick index, then read only the modules that matter.',
        '- Use narrow reads whenever possible: `summary_only=true` for reconnaissance, `limit` to avoid over-reading, `entity_id` for exact entities, and `doc_key` for creative memory.',
        '- Use `search_project` first when the user mentions a specific concept, role, event, clue, workflow artifact, or rule and you are not sure where it lives.',
        '- Treat `project_constraints` as hard boundaries and `workflow_documents` as creative memory. If they may affect the answer, inspect them before concluding.',
        '- Prefer targeted reads over loading every module. Read just enough context to answer well.',
        '- After using tools, produce a direct answer for the user instead of stopping at notes or partial findings.'
      ].join('\n')
    : ''

  const systemPrompt = [prompt.system, skillPlan.prompt, buildAgentBehaviorRules(), globalAssistantRules].filter(Boolean).join('\n\n')

  const skillTools = mode === 'off' ? [] : createSkillTools({
    resolveSkill: (id) => getSkillById(id, projectId || undefined),
    listSkills: () => getAllSkills(projectId || undefined),
    resolveSkillEnabled: (skill) => enabledOverrides?.get(skill.id) ?? skill.enabled,
    allowSkillUse: (skill) => isSkillAllowedByPolicy(skill, policy, userPrompt),
    onSkillLoaded: (skill) => {
      if (!usedSkillIds.includes(skill.id)) usedSkillIds.push(skill.id)
    },
    maxReferenceChars: 15000,
    allowScriptExecution: (skill) => skill.scope === 'builtin'
  })

  const producedKnowledgeDocuments: AiKnowledgeDocumentDraft[] = []
  const referenceTitle = String(task.context.referenceTitle ?? task.context.sourceTitle ?? '').trim()
  const knowledgeTools = createKnowledgeTools({
    collectDocument: (doc) => {
      producedKnowledgeDocuments.push(doc)
    },
    defaultSourceLabel: referenceTitle || 'agent'
  })

  const chapterTools = createChapterTools({
    currentChapterId: chapterId || '',
    originalUserPrompt: String(task.context.originalUserPrompt ?? task.context.userPrompt ?? ''),
    blockVagueChapterEdit: task.task === 'global-assistant',
    onEditApplied: NOOP_AGENT_HANDLERS.onEditApplied
  })

  const projectDataTools = createProjectDataTools()

  const knowledgeTask = task.task === 'reference-deep-analyze' || task.task === 'style-fingerprint-extract'
  const tools = knowledgeTask
    ? [...skillTools, ...knowledgeTools]
    : [...skillTools, ...knowledgeTools, ...chapterTools, ...projectDataTools]
  const taskSignal = signal ?? new AbortController().signal

  logPrompt('AGENT_REQUEST', settings, { system: systemPrompt, user: prompt.user }, task.task, usedSkillIds)
  const requestStartedAt = Date.now()
  let totalUsage: AiRunUsage | undefined
  let loopResult: RunAgentResult | undefined

  try {
    loopResult = await runAgent({
      settings,
      systemPrompt,
      userPrompt: prompt.user,
      tools,
      ctx: { signal: taskSignal, projectId },
      handlers: NOOP_AGENT_HANDLERS,
      maxTokens,
      maxSteps: resolveAgentMaxSteps(task.task)
    })
    taskSignal.throwIfAborted()
    totalUsage = addAiRunUsage(totalUsage, loopResult.usage)
    logResponse('AGENT_REQUEST', settings, task.task, loopResult.finalText, Date.now() - requestStartedAt, { usedSkills: usedSkillIds })

    const hasSummary = producedKnowledgeDocuments.some((doc) => doc.sourceType === 'reference-summary')
    const chunks = producedKnowledgeDocuments.filter((doc) => doc.sourceType === 'reference-chunk').length
    if (knowledgeTask && (!hasSummary || (task.task === 'reference-deep-analyze' && chunks < 3))) {
      const failure = [...loopResult.toolCalls].reverse().find((call) => call.tool === 'knowledge_save_document' && call.status === 'error')
      const expected = task.task === 'reference-deep-analyze' ? '拆书总纲和至少 3 份分项文档' : '风格指纹摘要文档'
      throw new Error(`本次分析未生成完整的${expected}，未保存到知识中心。` + (failure?.error ?? '请确认模型支持并实际调用 knowledge_save_document。'))
    }

    let rawText = loopResult.finalText
    let result: ReturnType<typeof handler.normalize>
    let normalizeFailed = false
    try {
      result = handler.normalize(rawText, task.context)
    } catch {
      result = {} as ReturnType<typeof handler.normalize>
      normalizeFailed = true
    }
    let repairTriggered = false

    if (handler.outputType === 'json' && (normalizeFailed || !handler.validate(result))) {
      const MAX_REPAIR_ATTEMPTS = 2
      for (let attempt = 1; attempt <= MAX_REPAIR_ATTEMPTS; attempt += 1) {
        taskSignal.throwIfAborted()
        const validationErrors = (!normalizeFailed && handler.describeValidationErrors)
          ? handler.describeValidationErrors(result)
          : ['JSON 解析失败或结构不完整']
        const repairPromptPair = buildRepairPrompt(prompt.system, prompt.user, rawText, validationErrors)
        logPrompt(`AGENT_REPAIR_${attempt}`, settings, repairPromptPair, task.task, usedSkillIds)
        const repairStartedAt = Date.now()
        const repairResult = await aiGenerateTextWithUsage(settings, repairPromptPair, maxTokens, taskSignal)
        taskSignal.throwIfAborted()
        totalUsage = addAiRunUsage(totalUsage, repairResult.usage)
        rawText = repairResult.text
        logResponse(`AGENT_REPAIR_${attempt}`, settings, task.task, rawText, Date.now() - repairStartedAt, { usedSkills: usedSkillIds })
        normalizeFailed = false
        try {
          result = handler.normalize(rawText, task.context)
        } catch {
          result = {} as ReturnType<typeof handler.normalize>
          normalizeFailed = true
        }
        repairTriggered = true

        if (!normalizeFailed && handler.validate(result)) {
          break
        }

        if (attempt === MAX_REPAIR_ATTEMPTS) {
          throw new Error('AI 返回的结构化结果经过 2 次修复仍不完整，请稍后重试或调整提示词。')
        }
      }
    }

    const finishedAt = new Date().toISOString()
    const meta = buildRunMeta(
      task.task, projectId, chapterId, settings, 'success',
      startedAt, finishedAt,
      totalUsage,
      knowledgeContext?.usedKnowledge ?? [], usedSkillIds,
      repairTriggered, buildResponsePreview(result), ''
    )
    meta.toolCalls = loopResult.toolCalls
    meta.agentIterations = loopResult.iterations
    if (producedKnowledgeDocuments.length > 0) {
      meta.producedKnowledgeDocuments = producedKnowledgeDocuments
    }

    return { result, meta }
  } catch (error) {
    const finishedAt = new Date().toISOString()
    const message = formatAiErrorMessage(error, 'AI 调用失败')
    logError('AGENT_REQUEST', settings, task.task, error, Date.now() - requestStartedAt, { usedSkills: usedSkillIds })
    const meta = buildRunMeta(
      task.task, projectId, chapterId, settings, taskSignal.aborted ? 'canceled' : 'error',
      startedAt, finishedAt,
      totalUsage,
      knowledgeContext?.usedKnowledge ?? [], usedSkillIds,
      false, '', message
    )
    if (loopResult) {
      meta.toolCalls = loopResult.toolCalls
      meta.agentIterations = loopResult.iterations
    }
    throw Object.assign(new Error(message, { cause: error }), { aiRunMeta: meta })
  }
}
