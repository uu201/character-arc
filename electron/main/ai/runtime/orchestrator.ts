import type {
  AiTaskPayload,
  AiTaskKnowledgeContext,
  AiTaskResponse,
  AiTaskResult,
  AiRunUsage,
  AppSettings,
  AiStreamHandlers,
  ChapterPostGenerationIssuesPayload,
  ChapterPostGenerationTaskPayload,
  ChapterStateWarningsPayload
} from '../shared-types'
import { normalizeSettings, validateSettings, resolveMaxTokens, applyReasoningSafeFloor, shouldOmitMaxTokens, AGENT_TASK_WHITELIST } from '../settings'
import { getTaskHandler } from '../tasks'
import { getStructuredTaskSchema } from '../tasks/object-schemas'
import { resolveTaskSkills } from '../skills'
import { addAiRunUsage, aiGenerateText, aiGenerateTextWithUsage, aiStreamObjectWithUsage, aiStreamTextWithUsage } from '../generate'
import { resolveSamplingOptions } from '../request-options'
import { buildSystemPrompt, createModel, isToolUseNotSupportedError } from '../provider'
import { buildPromptInput } from './context-builder'
import { enrichTaskContextForGeneration } from './task-context'
import { buildRunMeta, buildResponsePreview } from './run-meta'
import { logPrompt, logResponse, logSelection, logError } from './logging'
import { buildRepairPrompt } from '../prompts/repair'
import { extractJsonObject } from '../tasks/base'
import { runAgentTask } from '../agent'
import { ensureWorkspaceDb, getWorkspaceDbIfInitialized } from '../../workspace-store'
import { captureAiTaskRequests } from '../run-log-export'
import { buildStoryStateContext, formatStoryStateForPrompt, applyStateDelta, hasStateDeltaContent, normalizeStateDelta } from '../../story-state-store'
import type { StateDelta } from '../../story-state-store'
import { indexChapterSegments } from '../knowledge-retrieval'
import { runLightCheck } from '../audit/light-check'
import { formatAiErrorMessage } from '../error-message'
import { isCodexCliProvider, resolveAiProviderProtocol } from '@shared/ai-provider-catalog'
import { createHash, randomUUID } from 'node:crypto'
import { BackgroundTaskCoordinator } from './background-task-coordinator'
import { generateText } from 'ai'
import {
  beginChapterProcessing,
  finishChapterProcessing,
  type ChapterProcessingStageStatus
} from './chapter-processing-store'
import { testCodexCliConnection } from '../codex-cli'

const postGenerationTasks = new BackgroundTaskCoordinator()

type PostGenerationPipelineResult = {
  issues: ChapterPostGenerationIssuesPayload['issues']
  stateStatus: ChapterProcessingStageStatus
  indexStatus: ChapterProcessingStageStatus
}

/**
 * 部分兼容模型会把结构化 JSON 放进 reasoning 通道，result.text 因而为空。
 * 仅在 reasoning 确实可解析为 JSON 时采用，避免把普通思考文本交给任务解析器。
 */
function resolveStructuredGenerationText(
  generation: { text: string; reasoningText?: string },
  isStructured: boolean
): string {
  if (generation.text.trim() || !isStructured || !generation.reasoningText?.trim()) {
    return generation.text
  }

  try {
    return JSON.stringify(extractJsonObject(generation.reasoningText))
  } catch {
    return generation.text
  }
}

/**
 * 执行一次完整的 AI 任务调用（非流式）。
 * 流程：校验设置 → 选择技能 → 混合检索 → 构建提示词 → 调用模型 → 校验/修复结果 → 触发后处理。
 * @param task - AI 任务载荷，包含任务类型、设置和上下文
 * @param knowledgeContext - 可选的知识检索上下文
 * @param signal - 可选的中止信号
 * @returns 任务执行结果与运行元数据
 */
export async function runAiTask(
  task: AiTaskPayload,
  knowledgeContext?: AiTaskKnowledgeContext,
  signal?: AbortSignal
): Promise<AiTaskResponse> {
  signal?.throwIfAborted()
  const handler = getTaskHandler(task.task)
  // 白名单内的任务直接尝试走 agent loop，不预判 provider 能力。
  // 如果模型不支持 tool_use，运行时会抛错，在 catch 中降级或提示用户。
  const settingsForRouting = normalizeSettings(task.settings)
  // 需要产出知识文档的任务必须经过宿主工具桥，纯文本回复无法生成文档。
  const knowledgeTask = task.task === 'reference-deep-analyze' || task.task === 'style-fingerprint-extract'
  const usesAgentRoute = AGENT_TASK_WHITELIST.has(task.task)
    && (knowledgeTask || !isCodexCliProvider(settingsForRouting.provider))
  if (usesAgentRoute) {
    try {
      return await runAgentTask(task, knowledgeContext, signal)
    } catch (error) {
      signal?.throwIfAborted()
      if (isToolUseNotSupportedError(error)) {
        if (knowledgeTask) {
          throw new Error('深度拆书和风格指纹提取需要模型支持工具调用，请切换到支持工具调用的模型后重试。')
        }
        // 其余白名单任务：降级到单次调用路径
      } else {
        throw error
      }
    }
  }

  const settings = settingsForRouting
  validateSettings(settings)
  const startedAt = new Date().toISOString()
  const clientKey = task.clientKey

  const { projectId, skills, usedSkillIds } = await resolveTaskSkills(task)
  logSelection(task.task, skills, knowledgeContext?.usedKnowledge ?? [])
  if (!usesAgentRoute) {
    await enrichTaskContextForGeneration(task, settings)
  }

  const input = buildPromptInput(task, skills, knowledgeContext)
  const prompt = handler.buildPrompt(input)
  const maxTokens = shouldOmitMaxTokens(task.task)
    ? undefined
    : applyReasoningSafeFloor(handler.resolveMaxTokens?.(input) ?? resolveMaxTokens(task))
  const structuredSchema = handler.outputType === 'json' ? getStructuredTaskSchema(handler.name) : undefined

  if (handler.outputType === 'json' && !structuredSchema) {
    throw new Error(`任务 ${handler.name} 缺少结构化输出 schema。`)
  }

  logPrompt('REQUEST', settings, prompt, task.task, usedSkillIds)
  const capture = captureAiTaskRequests(getWorkspaceDbIfInitialized, settings, maxTokens)
  const initialRequest = capture.request('initial', prompt)

  const requestStartedAt = Date.now()
  let totalUsage: AiRunUsage | undefined

  try {
    let generation = await aiGenerateTextWithUsage(
      settings,
      prompt,
      maxTokens,
      signal,
      structuredSchema ? { schema: structuredSchema } : undefined
    )
    totalUsage = addAiRunUsage(totalUsage, generation.usage)
    let rawText = resolveStructuredGenerationText(generation, Boolean(structuredSchema))
    initialRequest.response = rawText
    logResponse('REQUEST', settings, task.task, rawText, Date.now() - requestStartedAt, { usedSkills: usedSkillIds })
    let result: AiTaskResult
    let normalizeFailed = false
    try {
      result = handler.normalize(rawText, task.context)
    } catch {
      result = {} as AiTaskResult
      normalizeFailed = true
    }
    let repairTriggered = false

    // JSON 修复：最多重试 2 次，每次附上具体校验失败原因
    if (handler.outputType === 'json' && (normalizeFailed || !handler.validate(result))) {
      const MAX_REPAIR_ATTEMPTS = 2
      for (let attempt = 1; attempt <= MAX_REPAIR_ATTEMPTS; attempt += 1) {
        const validationErrors = (!normalizeFailed && handler.describeValidationErrors)
          ? handler.describeValidationErrors(result)
          : ['JSON 解析失败或结构不完整']
        const repairPromptPair = buildRepairPrompt(prompt.system, prompt.user, rawText, validationErrors)
        logPrompt(`REPAIR_${attempt}`, settings, repairPromptPair, task.task, usedSkillIds)
        const repairStartedAt = Date.now()
        const repairRequest = capture.request('repair', repairPromptPair)
        generation = await aiGenerateTextWithUsage(
          settings,
          repairPromptPair,
          maxTokens,
          signal,
          structuredSchema ? { schema: structuredSchema } : undefined
        )
        totalUsage = addAiRunUsage(totalUsage, generation.usage)
        rawText = resolveStructuredGenerationText(generation, Boolean(structuredSchema))
        repairRequest.response = rawText
        logResponse(`REPAIR_${attempt}`, settings, task.task, rawText, Date.now() - repairStartedAt, { usedSkills: usedSkillIds })
        normalizeFailed = false
        try {
          result = handler.normalize(rawText, task.context)
        } catch {
          result = {} as AiTaskResult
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

    // 章节生成后：异步提取状态变更 + 建立向量索引（不阻塞返回）
    if (task.task === 'chapter-first-draft' && projectId && !normalizeFailed) {
      const finalContent = (result as { content?: string }).content ?? ''
      const chapterId = String(task.context.chapterId ?? '').trim()
      const chIdx = Number(task.context.chapterIndex ?? task.context.chapterSortOrder ?? 0)

      if (finalContent.length > 50) {
        schedulePostGenerationPipeline(settings, projectId, chIdx, chapterId, finalContent, task.context)
      }
    }

    const finishedAt = new Date().toISOString()
    return {
      result,
      meta: capture.finalize(buildRunMeta(
        task.task,
        projectId,
        String(task.context.chapterId ?? '').trim() || undefined,
        settings,
        'success',
        startedAt,
        finishedAt,
        totalUsage,
        knowledgeContext?.usedKnowledge ?? [],
        usedSkillIds,
        repairTriggered,
        buildResponsePreview(result),
        '',
        clientKey
      ))
    }
  } catch (error) {
    const finishedAt = new Date().toISOString()
    const message = formatAiErrorMessage(error, 'AI 调用失败')
    logError('REQUEST', settings, task.task, error, Date.now() - requestStartedAt, { usedSkills: usedSkillIds })
    throw Object.assign(new Error(message), {
      aiRunMeta: capture.finalize(buildRunMeta(
        task.task,
        projectId,
        String(task.context.chapterId ?? '').trim() || undefined,
        settings,
        'error',
        startedAt,
        finishedAt,
        totalUsage,
        knowledgeContext?.usedKnowledge ?? [],
        usedSkillIds,
        false,
        '',
        message,
        clientKey
      ))
    })
  }
}

/**
 * 以流式方式执行 AI 任务，通过 handlers 回调逐步返回生成内容。
 * 仅支持 chapter-assistant 和 chapter-first-draft 两种任务。
 * @param task - AI 任务载荷
 * @param handlers - 流式输出回调（onChunk / onDone）
 * @param signal - 中止信号
 * @param knowledgeContext - 可选的知识检索上下文
 * @returns 任务执行结果与运行元数据
 */
export async function streamAiTask(
  task: AiTaskPayload,
  handlers: AiStreamHandlers,
  signal: AbortSignal,
  knowledgeContext?: AiTaskKnowledgeContext
): Promise<AiTaskResponse> {
  if (
    task.task !== 'chapter-assistant'
    && task.task !== 'global-assistant'
    && task.task !== 'chapter-first-draft'
    && task.task !== 'chapter-memo'
    && task.task !== 'chapter-audit'
    && task.task !== 'chapter-repair'
    && task.task !== 'chapter-humanize'
    && task.task !== 'chapter-session-note'
  ) {
    throw new Error('当前流式输出仅支持章节创作助理、章节初稿、章节备忘、章节审计和章节修复。')
  }

  const settings = normalizeSettings(task.settings)
  validateSettings(settings)
  const startedAt = new Date().toISOString()
  const clientKey = task.clientKey

  const taskHandler = getTaskHandler(task.task)
  const { projectId, skills, usedSkillIds } = await resolveTaskSkills(task)
  logSelection(task.task, skills, knowledgeContext?.usedKnowledge ?? [])
  await enrichTaskContextForGeneration(task, settings)

  const input = buildPromptInput(task, skills, knowledgeContext)
  const prompt = taskHandler.buildPrompt(input)
  const taskMaxTokens = taskHandler.resolveMaxTokens?.(input) ?? resolveMaxTokens(task)
  const maxTokens = shouldOmitMaxTokens(task.task)
    ? undefined
    : applyReasoningSafeFloor(taskMaxTokens)
  const structuredSchema = taskHandler.outputType === 'json' ? getStructuredTaskSchema(taskHandler.name) : undefined

  if (taskHandler.outputType === 'json' && !structuredSchema) {
    throw new Error(`任务 ${taskHandler.name} 缺少结构化输出 schema。`)
  }

  logPrompt('STREAM', settings, prompt, task.task, usedSkillIds)
  const capture = captureAiTaskRequests(getWorkspaceDbIfInitialized, settings, maxTokens)
  const initialRequest = capture.request('initial', prompt)
  const requestStartedAt = Date.now()
  let totalUsage: AiRunUsage | undefined

  try {
    let generation = structuredSchema
      ? await aiStreamObjectWithUsage(settings, prompt, handlers, signal, structuredSchema, maxTokens)
      : await aiStreamTextWithUsage(settings, prompt, handlers, signal, maxTokens, {
          allowTruncated: task.task === 'chapter-first-draft'
        })
    totalUsage = addAiRunUsage(totalUsage, generation.usage)
    let rawText = resolveStructuredGenerationText(generation, Boolean(structuredSchema))
    initialRequest.response = rawText
    logResponse('STREAM', settings, task.task, rawText, Date.now() - requestStartedAt, { usedSkills: usedSkillIds })
    let result: AiTaskResult
    let normalizeFailed = false
    try {
      result = taskHandler.normalize(rawText, task.context)
      if (task.task === 'chapter-first-draft' && generation.finishReason) {
        const draftResult = result as { finishReason?: string }
        draftResult.finishReason = generation.finishReason
      }
    } catch {
      result = {} as AiTaskResult
      normalizeFailed = true
    }
    let repairTriggered = false

    if (taskHandler.outputType === 'json' && (normalizeFailed || !taskHandler.validate(result))) {
      const validationErrors = (!normalizeFailed && taskHandler.describeValidationErrors)
        ? taskHandler.describeValidationErrors(result)
        : ['JSON 解析失败或结构不完整']
      const repairPromptPair = buildRepairPrompt(prompt.system, prompt.user, rawText, validationErrors)
      logPrompt('STREAM_REPAIR', settings, repairPromptPair, task.task, usedSkillIds)
      const repairRequest = capture.request('repair', repairPromptPair)
      const repairStartedAt = Date.now()
      generation = await aiGenerateTextWithUsage(
        settings,
        repairPromptPair,
        maxTokens,
        signal,
        structuredSchema ? { schema: structuredSchema } : undefined
      )
      totalUsage = addAiRunUsage(totalUsage, generation.usage)
      rawText = resolveStructuredGenerationText(generation, Boolean(structuredSchema))
      repairRequest.response = rawText
      logResponse('STREAM_REPAIR', settings, task.task, rawText, Date.now() - repairStartedAt, { usedSkills: usedSkillIds })
      result = taskHandler.normalize(rawText, task.context)
      repairTriggered = true

      if (!taskHandler.validate(result)) {
        throw new Error('AI 返回的结构化结果不完整，请稍后重试或调整提示词。')
      }
    }
    const finishedAt = new Date().toISOString()
    const status = signal.aborted ? 'canceled' : 'success'

    // 流式生成完成后也触发异步后处理
    if (task.task === 'chapter-first-draft' && projectId && !signal.aborted) {
      const finalContent = (result as { content?: string }).content ?? ''
      const chapterId = String(task.context.chapterId ?? '').trim()
      const chIdx = Number(task.context.chapterIndex ?? task.context.chapterSortOrder ?? 0)
      if (finalContent.length > 50) {
        schedulePostGenerationPipeline(settings, projectId, chIdx, chapterId, finalContent, task.context)
      }
    }

    return {
      result,
      meta: capture.finalize(buildRunMeta(
        task.task,
        projectId,
        String(task.context.chapterId ?? '').trim() || undefined,
        settings,
        status,
        startedAt,
        finishedAt,
        totalUsage,
        knowledgeContext?.usedKnowledge ?? [],
        usedSkillIds,
        repairTriggered,
        buildResponsePreview(result),
        '',
        clientKey
      ))
    }
  } catch (error) {
    const finishedAt = new Date().toISOString()
    const status = signal.aborted ? 'canceled' : 'error'
    const message = signal.aborted ? '' : formatAiErrorMessage(error, 'AI 流式调用失败')
    if (!signal.aborted) {
      logError('STREAM', settings, task.task, error, Date.now() - requestStartedAt, { usedSkills: usedSkillIds })
    }
    throw Object.assign(new Error(message || 'AI 流式调用失败'), {
      aiRunMeta: capture.finalize(buildRunMeta(
        task.task,
        projectId,
        String(task.context.chapterId ?? '').trim() || undefined,
        settings,
        status,
        startedAt,
        finishedAt,
        totalUsage,
        knowledgeContext?.usedKnowledge ?? [],
        usedSkillIds,
        false,
        '',
        message,
        clientKey
      ))
    })
  }
}

/**
 * 测试 AI 连接是否可用，发送一条简单探测提示并验证返回
 * @param rawSettings - 原始应用设置
 * @returns 成功时返回当前 provider 和 model 名称
 */
export async function testAiConnection(rawSettings: AppSettings): Promise<{
  provider: string
  model: string
  protocol: string
}> {
  const settings = normalizeSettings(rawSettings)
  validateSettings(settings)
  if (isCodexCliProvider(settings.provider)) {
    await testCodexCliConnection(settings)
    return {
      provider: settings.provider,
      model: settings.model,
      protocol: 'codex-cli'
    }
  }
  const probePrompt = {
    system: 'You are a connectivity probe. Reply briefly to confirm the request succeeded.',
    user: 'Reply with CONNECTED.'
  }
  logPrompt('TEST', settings, probePrompt, 'test-connection')
  await generateText({
    model: createModel(settings),
    system: buildSystemPrompt(settings, probePrompt.system),
    prompt: probePrompt.user,
    ...resolveSamplingOptions(settings)
  })
  return {
    provider: settings.provider,
    model: settings.model,
    protocol: resolveAiProviderProtocol(settings.provider, settings.model, settings.apiProtocol)
  }
}

let chapterWarningsEmitter: ((payload: ChapterStateWarningsPayload) => void) | null = null
let chapterPostGenerationIssuesEmitter: ((payload: ChapterPostGenerationIssuesPayload) => void) | null = null
let chapterPostGenerationTaskEmitter: ((payload: ChapterPostGenerationTaskPayload) => void) | null = null

/**
 * IPC 层注入一个广播回调：章节轻检发现违规时，把告警推到前端。
 * 不注入时默默丢弃（只保留日志），避免测试/无 BrowserWindow 环境报错。
 */
export function setChapterWarningsEmitter(emit: (payload: ChapterStateWarningsPayload) => void): void {
  chapterWarningsEmitter = emit
}

export function setChapterPostGenerationIssuesEmitter(emit: (payload: ChapterPostGenerationIssuesPayload) => void): void {
  chapterPostGenerationIssuesEmitter = emit
}

export function setChapterPostGenerationTaskEmitter(emit: (payload: ChapterPostGenerationTaskPayload) => void): void {
  chapterPostGenerationTaskEmitter = emit
}

function buildIssueDetail(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : String(error ?? '').trim()
  return message || undefined
}

function emitPostGenerationIssues(
  projectId: string,
  chapterId: string,
  chapterIndex: number,
  generatedAt: string,
  issues: ChapterPostGenerationIssuesPayload['issues']
): void {
  if (!chapterPostGenerationIssuesEmitter || !chapterId) {
    return
  }

  chapterPostGenerationIssuesEmitter({
    projectId,
    chapterId,
    chapterIndex,
    generatedAt,
    issues
  })
}

function extractInvolvedCharacterIds(context: Record<string, unknown>): string[] {
  const ids: string[] = []
  const characters = context.characters
  if (!Array.isArray(characters)) {
    return ids
  }

  for (const char of characters) {
    if (char && typeof char === 'object' && 'id' in char) {
      ids.push(String((char as { id: string }).id))
    }
  }

  return ids
}

/** 章节初稿生成后的异步后处理管线：提取状态变更 → 轻量审计 → 写入状态库 → 建立向量索引 */
function schedulePostGenerationPipeline(
  settings: AppSettings,
  projectId: string,
  chapterIndex: number,
  chapterId: string,
  chapterContent: string,
  context: Record<string, unknown>
): void {
  const key = `${projectId}:${chapterId || chapterIndex}`
  const fingerprint = createHash('sha256').update(chapterContent).digest('hex')
  const taskKey = `chapter-post-process:${key}`
  const runId = randomUUID()
  const chapterTitle = String(context.chapterTitle ?? '').trim() || `第 ${chapterIndex + 1} 章`
  void postGenerationTasks.runLatest(
    key,
    fingerprint,
    async (signal) => {
      const startedAt = Date.now()
      if (signal.aborted) return
      if (chapterId) {
        try {
          const db = await ensureWorkspaceDb()
          if (signal.aborted) return
          beginChapterProcessing(db, {
            projectId,
            chapterId,
            chapterIndex,
            contentHash: fingerprint,
            startedAt: new Date(startedAt).toISOString()
          })
        } catch (error) {
          if (signal.aborted) return
          logError('POST_GENERATION_STATE_BEGIN', settings, 'chapter-first-draft', error, 0)
        }
      }
      if (signal.aborted) return
      chapterPostGenerationTaskEmitter?.({
        taskKey,
        runId,
        projectId,
        chapterId,
        chapterIndex,
        chapterTitle,
        stage: 'running',
        startedAt
      })
      try {
        const pipelineResult = await runPostGenerationPipeline(
          settings,
          projectId,
          chapterIndex,
          chapterId,
          chapterContent,
          context,
          signal
        )
        const failedIssue = pipelineResult.issues.find((issue) => issue.severity === 'error')
        const status = signal.aborted ? 'canceled' : failedIssue ? 'error' : 'done'
        const finishedAt = Date.now()
        if (chapterId) {
          try {
            const db = await ensureWorkspaceDb()
            finishChapterProcessing(db, {
              projectId,
              chapterId,
              contentHash: fingerprint,
              status,
              stateStatus: pipelineResult.stateStatus,
              indexStatus: pipelineResult.indexStatus,
              issues: pipelineResult.issues,
              finishedAt: new Date(finishedAt).toISOString()
            })
          } catch (error) {
            logError('POST_GENERATION_STATE_FINISH', settings, 'chapter-first-draft', error, 0)
          }
        }
        chapterPostGenerationTaskEmitter?.({
          taskKey,
          runId,
          projectId,
          chapterId,
          chapterIndex,
          chapterTitle,
          stage: status,
          startedAt,
          finishedAt,
          ...(failedIssue ? { error: failedIssue.message } : {})
        })
      } catch (error) {
        const finishedAt = Date.now()
        if (chapterId) {
          try {
            const db = await ensureWorkspaceDb()
            finishChapterProcessing(db, {
              projectId,
              chapterId,
              contentHash: fingerprint,
              status: signal.aborted ? 'canceled' : 'error',
              stateStatus: 'error',
              indexStatus: 'pending',
              issues: signal.aborted ? [] : [{
                stage: 'pipeline',
                severity: 'error',
                message: '章节后处理执行失败。',
                detail: buildIssueDetail(error)
              }],
              finishedAt: new Date(finishedAt).toISOString()
            })
          } catch (persistError) {
            logError('POST_GENERATION_STATE_FINISH', settings, 'chapter-first-draft', persistError, 0)
          }
        }
        chapterPostGenerationTaskEmitter?.({
          taskKey,
          runId,
          projectId,
          chapterId,
          chapterIndex,
          chapterTitle,
          stage: signal.aborted ? 'canceled' : 'error',
          startedAt,
          finishedAt,
          ...(signal.aborted ? {} : { error: buildIssueDetail(error) })
        })
      }
    }
  ).catch((error) => {
    logError('POST_GENERATION_SCHEDULE', settings, 'chapter-first-draft', error, 0)
  })
}

async function runPostGenerationPipeline(
  settings: AppSettings,
  projectId: string,
  chapterIndex: number,
  chapterId: string,
  chapterContent: string,
  context: Record<string, unknown>,
  signal: AbortSignal
): Promise<PostGenerationPipelineResult> {
  const generatedAt = new Date().toISOString()
  const issues: ChapterPostGenerationIssuesPayload['issues'] = []
  let stateStatus: ChapterProcessingStageStatus = 'pending'
  let indexStatus: ChapterProcessingStageStatus = chapterId ? 'pending' : 'skipped'

  try {
    const db = await ensureWorkspaceDb()
    if (context.deferStoryStateUntilFinal === true) {
      stateStatus = 'skipped'
    } else {
      const involvedCharIds = extractInvolvedCharacterIds(context)
      const preState = buildStoryStateContext(db, projectId, involvedCharIds)

      const deltaResult = await extractStateDeltaViaLLMWithDiagnostics(
        settings,
        chapterContent,
        preState,
        signal
      )
      signal.throwIfAborted()
      if (deltaResult.issue) {
        issues.push(deltaResult.issue)
        stateStatus = 'warning'
      }

      if (deltaResult.delta) {
        const checkResult = runLightCheck(chapterContent, preState, deltaResult.delta)
        if (!checkResult.passed) {
          logResponse('LIGHT_CHECK', settings, 'chapter-first-draft',
            checkResult.violations.map((v) => `[${v.severity}] ${v.message}`).join('\n'), 0, {})
          if (chapterWarningsEmitter && chapterId) {
            chapterWarningsEmitter({
              projectId,
              chapterId,
              chapterIndex,
              generatedAt,
              violations: checkResult.violations
            })
          }
        }

        try {
          applyStateDelta(db, projectId, chapterIndex, deltaResult.delta)
          if (stateStatus === 'pending') stateStatus = 'done'
        } catch (error) {
          stateStatus = 'error'
          logError('POST_GENERATION_APPLY_STATE', settings, 'chapter-first-draft', error, 0)
          issues.push({
            stage: 'pipeline',
            severity: 'error',
            message: '本章正文已生成，但世界状态写入失败，后续连续性检查可能暂时不准确。',
            detail: buildIssueDetail(error)
          })
        }
      } else if (stateStatus === 'pending') {
        stateStatus = 'skipped'
      }
    }

    if (chapterId) {
      try {
        const indexResult = await indexChapterSegments(
          settings,
          projectId,
          chapterIndex,
          chapterContent,
          chapterId,
          signal
        )
        indexStatus = indexResult === 'indexed' ? 'done' : 'skipped'
      } catch (error) {
        signal.throwIfAborted()
        indexStatus = 'warning'
        logError('POST_GENERATION_INDEX', settings, 'chapter-first-draft', error, 0)
        issues.push({
          stage: 'vector-index',
          severity: 'warning',
          message: '本章正文已生成，但语义索引更新失败，相关片段可能暂时检索不到。',
          detail: buildIssueDetail(error)
        })
      }
    }
  } catch (error) {
    if (signal.aborted) return { issues, stateStatus, indexStatus }
    if (stateStatus === 'pending') stateStatus = 'error'
    logError('POST_GENERATION_PIPELINE', settings, 'chapter-first-draft', error, 0)
    issues.push({
      stage: 'pipeline',
      severity: 'error',
      message: '本章正文已生成，但后处理流水线执行失败，世界状态和语义索引可能没有更新。',
      detail: buildIssueDetail(error)
    })
  }

  if (signal.aborted) return { issues, stateStatus, indexStatus }
  emitPostGenerationIssues(projectId, chapterId, chapterIndex, generatedAt, issues)
  return { issues, stateStatus, indexStatus }
}

/**
 * 调用 LLM 从章节正文中提取状态变更增量（角色、关系、伏笔、时间线）
 * @param settings - 应用设置
 * @param chapterContent - 章节正文内容
 * @param preState - 生成前的世界状态快照
 * @returns 提取到的状态变更增量，失败时返回 null
 */
export async function extractStateDeltaViaLLM(
  settings: AppSettings,
  chapterContent: string,
  preState: ReturnType<typeof buildStoryStateContext>
): Promise<StateDelta | null> {
  const result = await extractStateDeltaViaLLMWithDiagnostics(settings, chapterContent, preState)
  return result.delta
}

export async function extractStateDeltaViaLLMWithDiagnostics(
  settings: AppSettings,
  chapterContent: string,
  preState: ReturnType<typeof buildStoryStateContext>,
  signal?: AbortSignal
): Promise<{
  delta: StateDelta | null
  rawText?: string
  usage?: AiRunUsage
  issue?: ChapterPostGenerationIssuesPayload['issues'][number]
}> {
  const stateSnapshot = formatStoryStateForPrompt(preState)
  const prompt = {
    system: `你是状态变更提取器。根据小说章节正文和当前世界状态，提取本章发生的所有状态变更。
只输出纯JSON，不要解释。JSON结构：
{
  "characters_updated": [{"character_id":"","changes":{"location":{"from":"","to":""},"physical_state":"","mental_state":"","arc_progression":"","power_level":"","inventory_delta":{"added":[],"removed":[]},"new_knowledge":[],"goals_update":{"completed":[],"added":[]}}}],
  "relationships_delta": [{"relationship_id":"","participants":["",""],"status_change":{"from":"","to":"","pivot_event":""},"new_tension_points":[]}],
  "foreshadowing_delta": {"planted":[{"id":"","type":"","description":"","method":""}],"advanced":[{"id":"","clue":"","method":""}],"resolved":[{"id":"","method":"","impact":""}]},
  "timeline": {"story_time_elapsed":"","current_story_date":"","events":[],"world_state_changes":[]}
}
只包含实际发生变更的字段，无变更的字段省略。角色ID使用角色名称。`,
    user: `当前世界状态：
${stateSnapshot || '（空）'}

本章正文：
${chapterContent}

请提取本章的状态变更JSON：`
  }

  try {
    const generation = await aiGenerateTextWithUsage(settings, prompt, undefined, signal, { disableReasoning: true })
    const raw = generation.text
    const parsed = extractJsonObject(raw)
    const delta = normalizeStateDelta(parsed)
    return { delta: hasStateDeltaContent(delta) ? delta : null, rawText: raw, usage: generation.usage }
  } catch (error) {
    signal?.throwIfAborted()
    logError('STATE_DELTA_EXTRACT', settings, 'chapter-first-draft', error, 0)
    return {
      delta: null,
      issue: {
        stage: 'state-delta',
        severity: 'warning',
        message: '本章正文已生成，但世界状态增量提取失败，角色状态和伏笔进度可能未同步。',
        detail: buildIssueDetail(error)
      }
    }
  }
}
