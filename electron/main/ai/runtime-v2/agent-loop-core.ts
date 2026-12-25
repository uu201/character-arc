/**
 * AgentLoop · Runtime v2 单一执行入口
 *
 * 取代旧 `streamAiTask` 中按 task 分叉的 switch。这里只做三件事：
 *   1. 创建 Turn，进入 streaming 状态
 *   2. 桥接 `runAgent` 的 handlers → TurnEvent 双写（落盘 + 推流）
 *   3. 收敛终态（done / canceled / error），更新 Turn 状态
 *
 * 系统提示词与工具集**已由上层组装完毕**再传进来。AgentLoop 不再感知
 * "全局助手 / 章节助手" 之类的 task 分类——那是 Surface 的事。
 */

import type {
  AssistantSession,
  AssistantTaskCheckpoint,
  AssistantEventPush,
  SurfaceDefinition,
  TurnAttachment,
  TurnEvent,
  TurnStatus,
  SkillUserInputRequest,
  SkillExecutionReceiptItem,
  SkillUseMode,
  SkillWorkflowStep
} from '@shared/assistant-runtime'
import {
  formatTurnPromptWithDocuments,
  getTurnFileAttachments,
  getTurnImageAttachments
} from '@shared/assistant-runtime'
import type {
  AiAgentStreamHandlers,
  AiRunUsage,
  AppSettings,
  ToolCallTrace
} from '../shared-types'
import type { Tool } from '../agent/tools/types'
import type { AiModelRequestTrace } from '@shared/ai-model-request'
import type { RunAgentParams, RunAgentResult } from '../agent/run-agent'
import type { ConversationManager } from './conversation-manager'
import type { StagedChangesStore } from './staged-changes-store'
import type { ChapterDraftOutcome, ChapterDraftTarget } from './tools/chapter-edit-draft'
import { formatUnknownError } from '../error-message'
import { claimsStagedChanges, omitUnverifiedStagingClaims, STAGING_RECOVERY_INSTRUCTION } from './staging-outcome'
import { createClarificationTool, createSkillInteractionTools } from './skill-interaction'
import { filterToolsBySurface } from './permission'
import { TaskCheckpoint, formatTaskCheckpoint } from './task-checkpoint'
import { BatchReadCoverage, missingBatchPlan, omitUnverifiedReadClaims, resolveBatchGoals, type BatchGoals } from './batch-goals'

export interface AgentLoopRunOptions {
  session: AssistantSession
  surface: SurfaceDefinition
  turnInput: {
    userMessage: string
    intentHint?: string
    attachments?: TurnAttachment[]
    workflowGoal?: string
    workflowDecisions?: SkillUserInputRequest['decisions']
    workflowSteps?: SkillWorkflowStep[]
  }
  /** 已由 ContextBuilder + 规则模板拼装好的 system prompt。 */
  systemPrompt: string
  /**
   * 工具集。可以是静态数组，也可以是**工厂函数**——工厂在 Turn 创建后被调用，
   * 收到 `turnId / sessionId / projectId`，用于让 `stage_*` 工具闭包捕获这些值。
   */
  tools: Tool[] | ToolFactory
  settings: AppSettings
  /** 上层可传 AbortController.signal 用于中断本次 turn。 */
  signal: AbortSignal
  /** 覆盖 Surface 的 maxSteps；缺省用 surface.maxSteps。 */
  maxSteps?: number
  /** 输出 token 上限；无值时使用后端默认。 */
  maxOutputTokens?: number
  /**
   * Turn 创建后立即回调，把新分配的 turnId 交给上层。
   * IPC 层用它把 AbortController 注册到 activeTurns，实现 TURN_CANCEL。
   */
  onTurnCreated?: (turnId: string) => void
  onInvocation?: (invocation: AssistantInvocationContext) => void
  skillPlan?: { mode: SkillUseMode; items: SkillExecutionReceiptItem[] }
  resumeTask?: AssistantTaskCheckpoint
  batchGoals?: BatchGoals
  requireStaging?: boolean
}

export interface AgentLoopRunResult {
  turnId: string
  finalText: string
  status: TurnStatus
  usage?: AiRunUsage
  toolCalls: ToolCallTrace[]
  usedSkillIds: string[]
  agentIterations: number
  modelRequests?: AiModelRequestTrace[]
  error?: string
  waitingForUser?: boolean
  taskCheckpoint?: AssistantTaskCheckpoint
}

/** 向渲染进程推送 TurnEvent 的回调（IPC 层实现）。 */
export type EventEmitter = (evt: AssistantEventPush) => void
export type RunAgentImpl = (params: RunAgentParams) => Promise<RunAgentResult>
export type ToolUseErrorClassifier = (error: unknown) => boolean

export type AssistantInvocationContext = {
  phase: 'initial' | 'recovery'
  systemPrompt: string
  userPrompt: string
  maxSteps?: number
  maxTokens?: number
  tools?: Tool['definition'][]
}

const STREAM_EVENT_FLUSH_MS = 50

/** 工具工厂：turn 创建后被调用，闭包 turnId/sessionId 供 stage_* 工具使用。 */
export type ToolFactory = (ctx: {
  turnId: string
  sessionId: string
  projectId: string
  collectChapterDrafts: (outcome: () => ChapterDraftOutcome) => void
}) => Tool[]

/**
 * AgentLoop 类。构造时注入依赖，run 方法执行完整一次 turn。
 *
 * 依赖：
 *   - ConversationManager：Turn 生命周期 + 事件落盘
 *   - StagedChangesStore：变更暂存事件的 replay 落盘（Phase 2 起真正使用）
 *   - EventEmitter：把 TurnEvent 推给渲染进程
 */
export class AgentLoopCore {
  private readonly conversation: ConversationManager
  private readonly staged: StagedChangesStore
  private readonly emit: EventEmitter
  private readonly runAgentImpl: RunAgentImpl
  private readonly isToolUseNotSupportedError: ToolUseErrorClassifier

  constructor(
    conversation: ConversationManager,
    staged: StagedChangesStore,
    emit: EventEmitter,
    runAgentImpl: RunAgentImpl,
    isToolUseNotSupportedError: ToolUseErrorClassifier
  ) {
    this.conversation = conversation
    this.staged = staged
    this.emit = emit
    this.runAgentImpl = runAgentImpl
    this.isToolUseNotSupportedError = isToolUseNotSupportedError
  }

  /**
   * 双写：落盘到 assistant_events + 通过 IPC 推给渲染进程。
   * seq 由 ConversationManager 分配。
   */
  private dispatch(sessionId: string, turnId: string, event: TurnEvent): void {
    const persisted = this.conversation.appendEvent(turnId, event)
    // event 里的 seq 会被 appendEvent 覆盖，读回来的才是最终值
    const finalEvent: TurnEvent = {
      ...event,
      seq: persisted.seq
    } as TurnEvent
    this.emit({ sessionId, turnId, event: finalEvent })
  }

  /**
   * 构建桥接 handlers：把 runAgent 的回调 → TurnEvent。
   * onEditApplied / onEditProposed 保留空实现，供旧的 edit_chapter 工具兼容
   * （Phase 2 移除旧工具后即可删掉）。
   */
  private buildHandlers(
    sessionId: string,
    turnId: string,
    toolCalls: ToolCallTrace[],
    signal: AbortSignal
  ): { handlers: AiAgentStreamHandlers; flush: () => void; getText: () => string } {
    const toolArgs = new Map<string, Record<string, unknown>>()
    let streamedText = ''
    let pending: { kind: 'chunk' | 'reasoning'; delta: string } | null = null
    let flushTimer: ReturnType<typeof setTimeout> | null = null

    const flush = (): void => {
      if (flushTimer) {
        clearTimeout(flushTimer)
        flushTimer = null
      }
      if (!pending) return
      const event = pending
      pending = null
      if (signal.aborted) return
      this.dispatch(sessionId, turnId, { ...event, seq: 0 } as TurnEvent)
    }

    const queueDelta = (kind: 'chunk' | 'reasoning', delta: string): void => {
      if (!delta || signal.aborted) return
      if (pending?.kind === kind) {
        pending.delta += delta
      } else {
        flush()
        pending = { kind, delta }
      }
      if (!flushTimer) flushTimer = setTimeout(flush, STREAM_EVENT_FLUSH_MS)
    }

    const handlers: AiAgentStreamHandlers = {
      onTextDelta: (delta) => {
        if (!delta || signal.aborted) return
        streamedText += delta
        queueDelta('chunk', delta)
      },
      onReasoningDelta: (delta) => {
        queueDelta('reasoning', delta)
      },
      onToolUseStart: (toolUseId, toolName, args) => {
        if (signal.aborted) return
        flush()
        toolArgs.set(toolUseId, args)
        this.dispatch(sessionId, turnId, {
          kind: 'tool_use_start',
          seq: 0,
          toolUseId,
          toolName,
          args
        })
      },
      onToolResult: (toolUseId, toolName, content, isError, durationMs, outputChars) => {
        if (signal.aborted) return
        flush()
        this.dispatch(sessionId, turnId, {
          kind: 'tool_result',
          seq: 0,
          toolUseId,
          content,
          isError,
          outputChars,
          durationMs
        })
        toolCalls.push({
          tool: toolName,
          args: toolArgs.get(toolUseId) ?? {},
          durationMs,
          status: isError ? 'error' : 'ok',
          ...(isError ? { error: content.slice(0, 240) } : {})
        })
      },
      onAgentStatus: (message) => {
        if (signal.aborted) return
        flush()
        this.dispatch(sessionId, turnId, {
          kind: 'agent_status',
          seq: 0,
          message
        })
      },
      // 下面两个是旧工具的编辑通道，Runtime v2 内不使用；空实现保持兼容。
      onEditApplied: () => {},
      onEditProposed: () => {}
    }
    return { handlers, flush, getText: () => streamedText }
  }

  /** 订阅 StagedChangesStore：本轮 turn 内的变更 → staged_change 事件双写。 */
  private subscribeStaged(sessionId: string, turnId: string): () => void {
    return this.staged.subscribe((evt) => {
      // 只关心属于本次 turn 的变更
      if (evt.type === 'removed') {
        // 硬删除不通过 event 表达，UI 走另一条通道
        return
      }
      if (evt.change.sessionId !== sessionId || evt.change.turnId !== turnId) return

      if (evt.type === 'added') {
        this.dispatch(sessionId, turnId, {
          kind: 'staged_change',
          seq: 0,
          changeId: evt.change.id,
          toolUseId: evt.change.toolUseId
        })
      } else if (evt.type === 'updated') {
        this.dispatch(sessionId, turnId, {
          kind: 'staged_change_updated',
          seq: 0,
          changeId: evt.change.id,
          status: evt.change.status
        })
      }
    })
  }

  /**
   * 执行一次完整 turn。
   * 内部会：
   *   1. createTurn（数据库落一条 streaming 记录）
   *   2. 订阅 staged store（收敛本轮的变更事件）
   *   3. 调 runAgent
   *   4. 根据成功/取消/错误更新 Turn 状态、追加终态事件
   */
  async run(options: AgentLoopRunOptions): Promise<AgentLoopRunResult> {
    const fileAttachments = getTurnFileAttachments(options.turnInput.attachments)
    const imageAttachments = getTurnImageAttachments(fileAttachments)
    const turn = this.conversation.createTurn({
      sessionId: options.session.id,
      userMessage: options.turnInput.userMessage,
      attachments: fileAttachments
    })
    const turnId = turn.id
    const sessionId = options.session.id
    options.onTurnCreated?.(turnId)
    const unsubscribe = this.subscribeStaged(sessionId, turnId)

    // 工厂形态在此展开为具体 tools，让 stage_* 闭包捕获 turnId/sessionId。
    let chapterDrafts: (() => ChapterDraftOutcome) | undefined
    const availableTools: Tool[] = typeof options.tools === 'function'
      ? options.tools({
          turnId,
          sessionId,
          projectId: options.session.projectId,
          collectChapterDrafts: (outcome) => { chapterDrafts = outcome }
        })
      : options.tools

    // 补生成沿用本轮工具和权限，并携带实际工具结果，避免丢失刚读到的目标信息。
    const observations: string[] = []
    const taskTurnIds = [...new Set([...(options.resumeTask?.turnIds ?? []), turnId])]
    let unchangedChapters: ChapterDraftTarget[] = []
    const taskChanges = () => {
      const drafts = chapterDrafts?.()
      return [
        ...this.staged.listPreviews({ turnIds: taskTurnIds }, sessionId),
        ...(drafts?.proposals ?? []).map((proposal) => ({ ...proposal, status: 'pending' as const })),
        ...(drafts?.unchanged ?? unchangedChapters).map((target) => ({
          ...target, kind: 'chapter' as const, action: 'update' as const, status: 'unchanged' as const
        }))
      ]
    }
    const persistChapterProposals = (): void => {
      const outcome = chapterDrafts?.()
      chapterDrafts = undefined
      if (!outcome || !this.conversation.getTurn(turnId)) return
      unchangedChapters = outcome.unchanged
      for (const proposal of outcome.proposals) this.staged.add(proposal)
    }
    const goal = options.turnInput.workflowGoal ?? options.turnInput.userMessage
    const task = new TaskCheckpoint(
      options.resumeTask?.goal ?? goal,
      taskChanges,
      (checkpoint) => this.dispatch(sessionId, turnId, { kind: 'task_checkpoint', seq: 0, checkpoint }),
      taskTurnIds,
      options.resumeTask
    )
    const taskTools = availableTools.some((tool) => tool.definition.name.startsWith('stage_')) ? [task.tool()] : []
    const batchWrite = taskTools.length
      ? (options.batchGoals ?? resolveBatchGoals(options.resumeTask?.goal ?? options.turnInput.userMessage)).writing
      : undefined
    const readCoverage = options.batchGoals?.reading ? new BatchReadCoverage(options.batchGoals.reading) : undefined
    let pendingQuestion: SkillUserInputRequest | undefined
    const pendingReply = (prefix: string) => pendingQuestion &&
      (prefix + '流程已暂停，请在「' + pendingQuestion.step + '」中确认，提交后将继续执行。')
    const skillItems = new Map((options.skillPlan?.items ?? []).map((item) => [item.id, { ...item }]))
    const workflowSteps = new Map((options.turnInput.workflowSteps ?? []).map((step) => [`${step.skillId}:${step.id}`, step]))
    const onQuestion = (request: SkillUserInputRequest) => {
      pendingQuestion = { ...request, decisions: options.turnInput.workflowDecisions ?? [], steps: [...workflowSteps.values()] }
      this.dispatch(sessionId, turnId, { kind: 'user_input_requested', seq: 0, request: pendingQuestion })
    }
    const clarificationTools = taskTools.length
      ? [createClarificationTool({ goal, onQuestion })]
      : []
    const interactionTools = availableTools.some((tool) => tool.definition.name === 'skill_load')
      ? createSkillInteractionTools({
          goal,
          isSkillAllowed: (id) => {
            const state = skillItems.get(id)?.state
            return options.skillPlan?.mode !== 'off' && (state === 'injected' || state === 'loaded')
          },
          onQuestion,
          onStep: (step) => {
            workflowSteps.set(`${step.skillId}:${step.id}`, step)
            this.dispatch(sessionId, turnId, { kind: 'skill_workflow', seq: 0, step })
          }
        })
      : []
    const allowedInteractions = filterToolsBySurface(interactionTools, options.surface)
    const tools = [...availableTools, ...allowedInteractions, ...taskTools, ...clarificationTools].map((tool): Tool => ({
      ...tool,
      handler: async (args, ctx) => {
        ctx.signal.throwIfAborted()
        if (pendingQuestion) return { content: '流程已暂停，必须等待用户回答后才能执行后续步骤。', isError: true }
        const isStage = tool.definition.name.startsWith('stage_')
        const planGap = isStage && batchWrite ? missingBatchPlan(batchWrite, task.snapshot()) : undefined
        if (planGap) return { content: '批量修改须先通过 task_plan 登记完整目标。' + planGap, isError: true }
        const result = await tool.handler(args, ctx)
        if (isStage) task.publish()
        if (!result.isError && result.projectReadRange) readCoverage?.record(result.projectReadRange)
        if (tool.definition.name === 'skill_load' && !result.isError && result.loadedSkill && options.skillPlan?.mode !== 'off') {
          const { id, name } = result.loadedSkill
          if (skillItems.get(id)?.state !== 'loaded') {
            skillItems.set(id, { id, name, state: 'loaded' })
            this.dispatch(sessionId, turnId, { kind: 'skill_plan', seq: 0,
              mode: options.skillPlan?.mode ?? 'auto', items: [...skillItems.values()] })
          }
        }
        const observation = JSON.stringify({ tool: tool.definition.name, args, content: result.content, isError: result.isError })
        if (observation.length > 12000 || !observations.includes(observation)) observations.push(observation.slice(0, 12000))
        if (observations.length > 20) observations.shift()
        return result
      }
    }))

    let finalText = ''
    let usage: AiRunUsage | undefined
    let agentIterations = 0
    const modelRequests: AiModelRequestTrace[] = []
    const toolCalls: ToolCallTrace[] = []
    let status: TurnStatus = 'done'
    let errorMessage: string | undefined

    const stream = this.buildHandlers(sessionId, turnId, toolCalls, options.signal)
    let recoveryStreamStart: number | undefined
    const invoke = (params: RunAgentParams, phase: AssistantInvocationContext['phase']) => {
      options.onInvocation?.({
        phase,
        systemPrompt: params.systemPrompt,
        userPrompt: params.userPrompt,
        maxSteps: params.maxSteps,
        maxTokens: params.maxTokens,
        ...(phase === 'initial' ? { tools: params.tools.map((tool) => tool.definition) } : {})
      })
      return this.runAgentImpl(params)
    }

    try {
      if (options.signal.aborted) throw new Error('aborted')
      task.publish()
      const params: RunAgentParams = {
        settings: options.settings,
        systemPrompt: [options.systemPrompt, options.resumeTask ? `【恢复中的任务】\n${formatTaskCheckpoint(task.snapshot())}` : ''].filter(Boolean).join('\n\n'),
        userPrompt: formatTurnPromptWithDocuments(options.turnInput.userMessage, fileAttachments),
        imageAttachments,
        tools,
        ctx: {
          signal: options.signal,
          projectId: options.session.projectId,
          onProgress: (message) => stream.handlers.onAgentStatus(message, 0, options.maxSteps ?? options.surface.maxSteps)
        },
        handlers: stream.handlers,
        maxTokens: options.maxOutputTokens,
        onModelRequest: (trace) => { modelRequests.push(trace) },
        maxSteps: options.maxSteps ?? options.surface.maxSteps,
        shouldStop: () => Boolean(pendingQuestion)
      }
      let result = await invoke(params, 'initial')
      if (options.signal.aborted) throw new Error('aborted')
      const streamedReply = stream.getText().trim()
      finalText = pendingReply(streamedReply ? streamedReply + '\n\n' : '') ?? result.finalText
      const initialReply = streamedReply || finalText
      usage = result.usage
      agentIterations = result.iterations
      if (toolCalls.length === 0 && result.toolCalls.length > 0) {
        toolCalls.push(...result.toolCalls)
      }

      // 按真实清单和暂存记录核验，在剩余轮数内最多补齐一次。
      // 已拒绝/已写回的记录也算实际产出，避免用户处理后被自动重新创建。
      const missingStaging = taskChanges().length === 0 && (options.requireStaging ?? claimsStagedChanges(finalText))
      const hasPendingTask = task.snapshot().steps.some((step) => step.status === 'pending')
      const planGap = batchWrite ? missingBatchPlan(batchWrite, task.snapshot()) : undefined
      const readCheck = readCoverage?.summary()
      const hasUnread = readCheck?.complete === false
      const remainingSteps = Math.max(0, (params.maxSteps ?? 8) - agentIterations)
      let recoveryReply = ''
      if (!pendingQuestion && (missingStaging || hasPendingTask || planGap || hasUnread) && remainingSteps > 0) {
        if ((missingStaging || hasPendingTask || planGap) && !taskTools.length) {
          throw new Error('当前场景没有可用的暂存工具，本轮没有实际生成暂存变更。')
        }
        stream.handlers.onAgentStatus(hasUnread ? '正在补读未覆盖的设定…' : '正在核验并补齐未完成的暂存修改…', agentIterations + 1, params.maxSteps ?? 8)
        const recoveryInstruction = [
          planGap ? '【批量修改核验】' + planGap + ' 使用 task_plan 补齐清单后再执行原请求。' : '',
          hasPendingTask
            ? `【任务完成度核验】\n${formatTaskCheckpoint(task.snapshot())}\n请在剩余 ${remainingSteps} 轮内继续完成未完成目标；不要重做已暂存内容。工具失败时修正参数或如实说明阻塞原因。如果用户仅要求讨论、建议或已撤回修改要求，不要擅自写入或强行完成清单。`
            : '',
          hasUnread ? readCheck.text + ' 只读取尚未覆盖的范围。答复只补充新发现或明确修正先前结论，避免重写上一段正文。仍有缺口时如实说明。' : ''
        ].filter(Boolean).join('\n\n')
        const notice = hasPendingTask || planGap
          ? '\n\n【任务核验】目标清单仍有未完成项，正在当前请求内继续处理。\n\n'
          : '\n\n【暂存核验】目前没有对应暂存记录，正在自动补生成。\n\n'
        if (hasUnread) finalText = omitUnverifiedReadClaims(finalText || streamedReply)
        if (!hasUnread) stream.handlers.onTextDelta(notice)
        const traceCount = toolCalls.length
        recoveryStreamStart = stream.getText().length
        const recovery = await invoke({
          ...params,
          maxSteps: remainingSteps,
          requestPhase: missingStaging || hasPendingTask || planGap ? 'staging-recovery' : params.requestPhase,
          systemPrompt: missingStaging && !planGap && !hasPendingTask ? `${params.systemPrompt}\n\n${STAGING_RECOVERY_INSTRUCTION}` : params.systemPrompt,
          userPrompt: `${params.userPrompt}\n\n【上一轮答复（以实际暂存记录为准）】\n${finalText}\n\n【本轮实际工具结果（可能截断，可重新读取）】\n${observations.join('\n').slice(-24000)}\n\n${recoveryInstruction}`
        }, 'recovery')
        if (options.signal.aborted) throw new Error('aborted')
        const recoveryPrefix = hasUnread ? (finalText ? finalText + '\n\n' : '') : planGap ? '' : finalText + notice
        recoveryReply = hasUnread && recovery.finalText.trim() === finalText.trim() ? '' : recovery.finalText
        const recoveryQuestion = pendingReply(recoveryPrefix)
        finalText = recoveryQuestion ?? recoveryPrefix + recoveryReply
        recoveryStreamStart = undefined
        agentIterations += recovery.iterations
        if (toolCalls.length === traceCount) toolCalls.push(...recovery.toolCalls)
        if (recovery.usage) {
          const total = { ...usage }
          for (const key of Object.keys(recovery.usage) as Array<keyof AiRunUsage>) {
            if (recovery.usage[key] !== undefined) total[key] = (total[key] ?? 0) + recovery.usage[key]!
          }
          usage = total
        }
        result = recovery
        if (!recoveryQuestion && !recovery.finalText.trim()) throw new Error('自动补生成未返回可见回复，请检查暂存列表后重试。')
        if (!recoveryQuestion && missingStaging && !batchWrite && taskChanges().length === 0 && claimsStagedChanges(recovery.finalText)) {
          throw new Error('本轮未生成任何暂存变更。自动补生成后模型仍声称已暂存，但系统未找到实际记录，请重试；本轮没有内容可供写回。')
        }
        if (!recoveryQuestion && options.requireStaging && !batchWrite && taskChanges().length === 0) {
          throw new Error('本轮需要暂存变更，但自动补生成后仍未产生可审阅的记录。')
        }
      }
      persistChapterProposals()
      task.publish()
      const checkpoint = task.snapshot()
      let unchangedNotice = ''
      if (!pendingQuestion && unchangedChapters.length > 0 &&
        this.staged.listPreviews({ turnId }, sessionId).length === 0 && claimsStagedChanges(finalText)) {
        unchangedNotice = '本轮章节正文没有净变化，因此没有生成待审阅的章节暂存项。'
        finalText += '\n\n' + unchangedNotice
        stream.handlers.onTextDelta('\n\n' + unchangedNotice)
      }
      const pendingSteps = checkpoint.steps.filter((step) => step.status === 'pending')
      const unverifiedPlan = batchWrite ? missingBatchPlan(batchWrite, checkpoint) : undefined
      if (!pendingQuestion && (unverifiedPlan || pendingSteps.length > 0)) {
        const stagedCount = checkpoint.steps.filter((step) => step.status === 'staged').length
        const notice = unverifiedPlan
          ? '【批量修改核验】目标清单尚未核验通过。' + unverifiedPlan + ' 实际暂存 ' + taskChanges().filter((change) => 'id' in change).length + ' 项。'
          : `【任务核验】实际已暂存 ${stagedCount}/${checkpoint.steps.length} 项，尚未全部完成。未完成：${pendingSteps.map((step) => step.title).join('；')}。可继续处理剩余目标，已暂存的内容无需重新生成。`
        const replies = batchWrite ? [initialReply, recoveryReply, unchangedNotice] : [finalText]
        const verifiedReplies = batchWrite || (claimsStagedChanges(finalText) && /全部|所有|均已|都已|悉数/.test(finalText))
          ? replies.map(omitUnverifiedStagingClaims)
          : replies
        finalText = [...new Set(verifiedReplies.filter(Boolean)), notice].join('\n\n')
      } else if (!pendingQuestion && missingStaging && remainingSteps === 0) {
        throw new Error(`本次 ${params.maxSteps} 轮工具推理预算已用尽，但没有实际生成暂存变更；不能将本轮视为修改完成。请检查暂存区后继续。`)
      }
      if (!pendingQuestion && options.requireStaging === false && claimsStagedChanges(finalText) && taskChanges().length === 0) {
        finalText = [omitUnverifiedStagingClaims(finalText), '本轮没有生成待审阅的暂存项。'].filter(Boolean).join('\n\n')
      }
      if (!pendingQuestion && readCoverage) {
        const coverage = readCoverage.summary()
        const reply = coverage.complete ? finalText.trim() : omitUnverifiedReadClaims(finalText || stream.getText())
        finalText = [reply, coverage.text].filter(Boolean).join('\n\n')
      }
      // 若模型未产出任何可见文本，拒绝静默 done——转成 error 并附带诊断信息，
      // 便于定位到 provider/model 层的兼容问题（如中转站不吐流式正文、
      // 只返回工具调用但没最终答复等）。
      if (!finalText.trim()) {
        throw new Error(
          `模型未产出可见回复。iterations=${result.iterations}, ` +
          `toolCalls=${result.toolCalls.length}, ` +
          `usage=${JSON.stringify(result.usage ?? null)}. ` +
          `可能原因：模型/中转站在带 tools 时不吐流式文本；模型名或 API Key 配置有误；上下文触发 provider 内部限流。`
        )
      }
      stream.flush()
      this.dispatch(sessionId, turnId, {
        kind: 'done',
        seq: 0,
        content: finalText
      })
    } catch (e) {
      try {
        persistChapterProposals()
        task.publish()
      } catch (stagingError) {
        e = stagingError
      }
      // runAgent 抛错或被取消时没有返回值，仍需保存已接收的正文。
      finalText = recoveryStreamStart === undefined
        ? finalText || stream.getText()
        : [finalText, stream.getText().slice(recoveryStreamStart)].map((part) => part.trim()).filter(Boolean).join('\n\n')
      const readStatus = readCoverage?.summary()
      if (readStatus && !readStatus.complete) finalText = omitUnverifiedReadClaims(finalText)
      if (claimsStagedChanges(finalText) && taskChanges().length === 0) finalText = omitUnverifiedStagingClaims(finalText)
      stream.flush()
      if (options.signal.aborted) {
        status = 'canceled'
        if (readStatus) finalText = [finalText, readStatus.text].filter(Boolean).join('\n\n')
        const persistedTurn = this.conversation.getTurn(turnId)
        if (persistedTurn?.status === 'streaming'
          || (finalText && persistedTurn?.assistantMessage !== finalText)) {
          this.dispatch(sessionId, turnId, {
            kind: 'canceled',
            seq: 0,
            content: finalText
          })
        }
      } else {
        status = 'error'
        errorMessage = this.isToolUseNotSupportedError(e)
          ? '当前模型不支持工具调用（tool_use），无法驱动全局助手 v2 的读取与暂存流程。请在设置中切换到支持工具调用的模型（如 Claude / GPT 系列）后重试。'
          : formatUnknownError(e, 'AI Agent 调用失败')
        if (readStatus) errorMessage += '\n' + readStatus.text
        this.dispatch(sessionId, turnId, {
          kind: 'error',
          seq: 0,
          error: errorMessage,
          content: finalText
        })
      }
    } finally {
      stream.flush()
      unsubscribe()
      this.conversation.updateTurnStatus(turnId, status, finalText)
    }

    return {
      turnId,
      finalText,
      status,
      usage,
      toolCalls,
      usedSkillIds: [...skillItems.values()].filter((item) => item.state !== 'candidate').map((item) => item.id),
      agentIterations,
      modelRequests: modelRequests.length ? modelRequests : undefined,
      error: errorMessage,
      waitingForUser: Boolean(pendingQuestion),
      taskCheckpoint: task.snapshot().steps.length > 0 ? task.snapshot() : undefined
    }
  }
}
