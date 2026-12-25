/**
 * Assistant Runtime v2 · IPC 层
 *
 * 注册 `characterarc:assistant:*` 命名空间下的全部通道。
 * 与旧的 `characterarc:ai:*` 并存互不影响，Phase 3 迁移完毕后合并。
 *
 * Phase 1 阶段：Session / Stage 类通道全部就绪；Turn 类通道需要
 * `resolveTurnExecutionPlan` + `commitChange` 依赖，由 Phase 2 注入。
 * 未注入时相关通道返回明确错误，不静默失败。
 */

import { ipcMain } from 'electron'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  ASSISTANT_IPC_CHANNELS,
  normalizeTurnAttachments,
  type AssistantEventPush,
  type AssistantSession,
  type AssistantTurn,
  type StageAcceptRequest,
  type StageBindTargetRequest,
  type StageCommitRequest,
  type StageGetRequest,
  type StageRejectRequest,
  type SkillExecutionReceiptItem,
  type SkillUseMode,
  type SurfaceDefinition,
  type TurnEvent,
  type TurnCancelRequest,
  type TurnSendRequest,
  type TurnTruncateRequest,
  type TurnTruncateResult,
  type SessionDeleteBeforeRequest
} from '@shared/assistant-runtime'
import type { AiTaskName, AppSettings } from '../shared-types'
import type { Tool } from '../agent/tools/types'
import { buildRunMeta } from '../runtime/run-meta'
import type { ConversationManager } from './conversation-manager'
import { stagedChangesStore, type StagedChangeCommitter, type StagedChangeReference } from './staged-changes-store'
import { AgentLoop, type AgentLoopRunResult, type ToolFactory } from './agent-loop'
import type { AssistantInvocationContext } from './agent-loop-core'
import { configureRuntimeState, getSharedConversation } from './state'
import { finalizeCommitBatch } from './commit-result'
import type { EvidenceLedger } from './evidence-ledger'
import type { AssistantRuntimePlan } from './planner'
import { toStageResponse } from './stage-response'
import { resolveSkillUserInput } from './skill-interaction'
import { formatTaskCheckpoint, readTaskCheckpoint, resolveTaskResume } from './task-checkpoint'

/** Phase 2 才注入的执行计划解析器：把 Surface + user request → prompt + tools。 */
export type ResolveTurnExecutionPlan = (params: {
  session: AssistantSession
  surface: SurfaceDefinition
  request: TurnSendRequest
  signal: AbortSignal
  recentTurns: Pick<AssistantTurn, 'userMessage' | 'assistantMessage' | 'status'>[]
  resumeGoal?: string
}) => Promise<{
  systemPrompt: string
  /**
   * 工具集。可给静态数组或工厂函数——工厂会在 Turn 创建后收到 turnId 再构造，
   * 让 `stage_*` 工具能闭包捕获 turnId/sessionId。
   */
  tools: Tool[] | ToolFactory
  batchGoals?: import('./batch-goals').BatchGoals
  requireStaging?: boolean
  settings: AppSettings
  maxOutputTokens?: number
  maxSteps?: number
  runtimePlan: AssistantRuntimePlan
  evidenceLedger: EvidenceLedger
  skillPlan: { mode: SkillUseMode; items: SkillExecutionReceiptItem[] }
}>

/** 外部依赖注入。 */
export interface AssistantIpcDeps {
  /** 惰性拿到 workspace db。首次调用时会 ensure schema。 */
  ensureDb: () => Promise<DatabaseSync>
  /** Phase 2 注入。缺省时 turn 相关通道拒绝服务。 */
  resolveTurnExecutionPlan?: ResolveTurnExecutionPlan
  /** Phase 2 注入。缺省时 stage:commit 通道拒绝服务。 */
  commitChange?: StagedChangeCommitter
  /** 至少一项写回成功后同步工作区快照；同步失败不改变写库结果。 */
  afterCommit?: (changes: StagedChangeReference[]) => Promise<void> | void
  /** 可选：把 v2 turn 记录到既有 AI 运行日志。 */
  emitAiRunEvent?: (payload: { projectId: string; meta: Record<string, unknown> }) => void
}

// ============================================================================
// 模块状态
// ============================================================================

let deps: AssistantIpcDeps | null = null

/** 每个 in-flight turn 的 AbortController，用于 TURN_CANCEL。 */
interface ActiveTurn {
  controller: AbortController
  sessionId: string
  turnId?: string
}

const activeTurns = new Map<string, ActiveTurn>()

/**
 * 惰性拿到 ConversationManager 单例。委托给 runtime-v2/state.ts 的共享实例。
 * committer / provider / plan 等模块可通过 `getSharedConversation` 拿同一份。
 */
export async function getConversation(): Promise<ConversationManager> {
  return getSharedConversation()
}

/** 抛清晰错误：Phase 2 依赖未注入。 */
function requireDep<K extends keyof AssistantIpcDeps>(
  key: K
): NonNullable<AssistantIpcDeps[K]> {
  const value = deps?.[key]
  if (!value) {
    throw new Error(
      `[Assistant Runtime v2] dependency "${String(key)}" not injected yet. ` +
        `This channel becomes available after Phase 2 wiring.`
    )
  }
  return value as NonNullable<AssistantIpcDeps[K]>
}

function taskForSurface(surface: SurfaceDefinition): AiTaskName {
  return surface.id === 'chapter-panel' || surface.id === 'inline-selection'
    ? 'chapter-assistant'
    : 'global-assistant'
}

function chapterIdFromScope(scopeRef?: string): string | undefined {
  const ref = String(scopeRef ?? '').trim()
  if (!ref) return undefined
  const match = ref.match(/chapter:([^#]+)/)
  if (match?.[1]) return match[1]
  return ref.startsWith('chapter-') ? ref : undefined
}

function runStatusFromTurn(status: AgentLoopRunResult['status']): 'running' | 'success' | 'error' | 'canceled' {
  if (status === 'done') return 'success'
  if (status === 'error' || status === 'canceled') return status
  return 'running'
}

function emitTurnRunLog(params: {
  session: AssistantSession
  surface: SurfaceDefinition
  request: TurnSendRequest
  settings: AppSettings
  startedAt: string
  result: AgentLoopRunResult
}): void {
  const emit = deps?.emitAiRunEvent
  if (!emit) return
  const finishedAt = new Date().toISOString()
  const meta = buildRunMeta(
    taskForSurface(params.surface),
    params.session.projectId,
    chapterIdFromScope(params.request.scopeRef ?? params.session.scopeRef),
    params.settings,
    runStatusFromTurn(params.result.status),
    params.startedAt,
    finishedAt,
    params.result.usage,
    [],
    params.result.usedSkillIds,
    false,
    params.result.finalText || params.result.error || params.request.userMessage,
    params.result.error ?? '',
    `assistant-v2:${params.surface.id}:${params.session.id}`
  )
  emit({
    projectId: params.session.projectId,
    meta: {
      id: params.result.turnId,
      ...meta,
      toolCalls: params.result.toolCalls,
      agentIterations: params.result.agentIterations,
      modelRequests: params.result.modelRequests
    }
  })
}

function shouldOfferContinuation(
  ledger: ReturnType<EvidenceLedger['snapshot']>,
  result: AgentLoopRunResult
): boolean {
  return result.status === 'done' && !result.waitingForUser
    && (ledger.budgetExhausted || Boolean(result.taskCheckpoint?.steps.some((step) => step.status === 'pending')))
}

function persistTurnRuntimeState(params: {
  conversation: ConversationManager
  sessionId: string
  turnId: string
  runtimePlan: AssistantRuntimePlan
  ledger: ReturnType<EvidenceLedger['snapshot']>
  resumable: boolean
  waitingForUser?: boolean
  requestContext: AssistantInvocationContext[]
  scopeRef?: string
  settings: AppSettings
}): void {
  const { temperature, topP, presencePenalty, frequencyPenalty } = params.settings
  params.conversation.upsertTurnState({
    turnId: params.turnId,
    sessionId: params.sessionId,
    phase: params.waitingForUser ? 'awaiting-user-input' : params.resumable ? 'awaiting-continue' : 'done',
    planJson: JSON.stringify({
      ...params.runtimePlan,
      exportContext: {
        scopeRef: params.scopeRef,
        sampling: { temperature, topP, presencePenalty, frequencyPenalty },
        invocations: params.requestContext
      }
    }),
    ledgerJson: JSON.stringify(params.ledger),
    resumable: params.resumable,
    continuationPrompt: params.resumable ? params.runtimePlan.continuationPrompt : ''
  })
}

function appendRuntimeEvent(
  conversation: ConversationManager,
  push: (evt: AssistantEventPush) => void,
  sessionId: string,
  turnId: string,
  event: TurnEvent
): void {
  const persisted = conversation.appendEvent(turnId, event)
  push({
    sessionId,
    turnId,
    event: { ...event, seq: persisted.seq } as TurnEvent
  })
}

// ============================================================================
// 注册入口
// ============================================================================

export function registerAssistantIpcHandlers(injected: AssistantIpcDeps): void {
  deps = injected
  configureRuntimeState(injected.ensureDb)
  registerSessionHandlers()
  registerTurnHandlers()
  registerStageHandlers()
}

// ============================================================================
// Session handlers
// ============================================================================

interface SessionListRequest {
  projectId: string
  surfaceId?: string
  scopeRef?: string
  limit?: number
}
interface SessionCreateRequest {
  projectId: string
  surfaceId: string
  scopeRef?: string
  title: string
}
interface SessionDeleteRequest { sessionId: string }
interface SessionLoadRequest { sessionId: string; withReplay?: boolean; limit?: number; beforeTurnId?: string }
interface SessionRenameRequest { sessionId: string; title: string }

function registerSessionHandlers(): void {
  ipcMain.handle(
    ASSISTANT_IPC_CHANNELS.SESSION_LIST,
    async (_event, payload: SessionListRequest) => {
      const cm = await getConversation()
      return cm.listSessions({
        projectId: payload.projectId,
        surfaceId: payload.surfaceId as never,
        scopeRef: payload.scopeRef,
        limit: payload.limit
      })
    }
  )

  ipcMain.handle(
    ASSISTANT_IPC_CHANNELS.SESSION_CREATE,
    async (_event, payload: SessionCreateRequest) => {
      const cm = await getConversation()
      return cm.createSession({
        projectId: payload.projectId,
        surfaceId: payload.surfaceId as never,
        scopeRef: payload.scopeRef,
        title: payload.title
      })
    }
  )

  ipcMain.handle(
    ASSISTANT_IPC_CHANNELS.SESSION_DELETE,
    async (_event, payload: SessionDeleteRequest) => {
      const cm = await getConversation()
      cm.deleteSession(payload.sessionId)
      stagedChangesStore.clearSession(payload.sessionId)
      return { ok: true }
    }
  )

  ipcMain.handle(
    ASSISTANT_IPC_CHANNELS.SESSION_DELETE_BEFORE,
    async (_event, payload: SessionDeleteBeforeRequest) => {
      const cm = await getConversation()
      const deleted = cm.deleteSessionsBefore({
        projectId: payload.projectId,
        surfaceId: payload.surfaceId,
        scopeRef: payload.scopeRef,
        before: payload.before
      })
      stagedChangesStore.reloadFromDatabase()
      return { ok: true, deleted }
    }
  )

  ipcMain.handle(
    ASSISTANT_IPC_CHANNELS.SESSION_LOAD,
    async (_event, payload: SessionLoadRequest) => {
      const cm = await getConversation()
      const session = cm.getSession(payload.sessionId)
      if (!session) return { session: null, turns: [], events: [] }
      const turns = cm.listTurns(payload.sessionId, payload.limit, payload.beforeTurnId)
      // withReplay=true 时把每个 turn 的完整事件流也一起返回，供前端还原状态
      const events = payload.withReplay
        ? turns.flatMap((t) => cm.listEvents(t.id))
        : []
      return {
        session,
        turns,
        events,
        hasMore: payload.limit && turns[0]
          ? cm.hasTurnsBefore(payload.sessionId, turns[0].id)
          : false
      }
    }
  )

  ipcMain.handle(
    ASSISTANT_IPC_CHANNELS.SESSION_RENAME,
    async (_event, payload: SessionRenameRequest) => {
      const cm = await getConversation()
      cm.renameSession(payload.sessionId, payload.title)
      return { ok: true }
    }
  )
}

// ============================================================================
// Turn handlers（含流式事件推送）
// ============================================================================

function registerTurnHandlers(): void {
  ipcMain.handle(
    ASSISTANT_IPC_CHANNELS.TURN_SEND,
    async (event, payload: TurnSendRequest) => {
      const controller = new AbortController()
      const activeTurn: ActiveTurn = { controller, sessionId: payload.sessionId }
      if ([...activeTurns.values()].some((item) => item.sessionId === payload.sessionId)) {
        throw new Error('当前会话已有正在执行的任务，请等待完成后再提交。')
      }
      const activeKeys = new Set<string>()
      const registerActiveKey = (key?: string): void => {
        if (!key) return
        activeTurns.set(key, activeTurn)
        activeKeys.add(key)
      }
      registerActiveKey(payload.clientRequestId ?? randomUUID())

      try {
        const resolvePlan = requireDep('resolveTurnExecutionPlan')
        const cm = await getConversation()
        const session = cm.getSession(payload.sessionId)
        if (!session) throw new Error(`session not found: ${payload.sessionId}`)
        const startedAt = new Date().toISOString()
        const normalizedPayload: TurnSendRequest = {
          ...payload,
          attachments: normalizeTurnAttachments(payload.attachments)
        }
        const userInput = normalizedPayload.userInputResponse
          ? resolveSkillUserInput(cm, session.id, normalizedPayload.userInputResponse)
          : undefined
        if (userInput) {
          if (userInput.skillPolicy) normalizedPayload.skillPolicy = userInput.skillPolicy
          normalizedPayload.userMessage = Object.values(userInput.answers).join('\n\n')
          normalizedPayload.resumeOfTurnId = normalizedPayload.userInputResponse!.turnId
        }
        if (!normalizedPayload.resumeOfTurnId && /^(继续|继续处理|继续原任务|继续未完成的任务|接着处理)[。！!\s]*$/.test(normalizedPayload.userMessage.trim())) {
          const previous = cm.listTurns(session.id).at(-1)
          if (previous && readTaskCheckpoint(cm.listEvents(previous.id))?.steps.some((step) => step.status === 'pending')) {
            normalizedPayload.resumeOfTurnId = previous.id
          }
        }
        const resumeTask = normalizedPayload.resumeOfTurnId
          ? resolveTaskResume(cm, session.id, normalizedPayload.resumeOfTurnId)
          : undefined
        const originalTurnId = resumeTask?.turnIds[0] ?? normalizedPayload.userInputResponse?.turnId
        if (originalTurnId && !normalizedPayload.attachments?.some((item) => item.kind === 'image' || item.kind === 'document')) {
          const originalFiles = cm.getTurn(originalTurnId)?.attachments ?? []
          normalizedPayload.attachments = normalizeTurnAttachments([...(normalizedPayload.attachments ?? []), ...originalFiles])
        }

        // 组装执行计划（Phase 2 实现），拿到 systemPrompt + tools + settings
        const plan = await resolvePlan({
          session,
          surface: normalizedPayload.surface,
          request: normalizedPayload,
          signal: controller.signal,
          recentTurns: cm.listTurns(session.id, 3),
          resumeGoal: resumeTask?.goal ?? userInput?.request.goal
        })
        const requiredSkillId = userInput?.request.skillId
        if (requiredSkillId && !plan.skillPlan.items.some((item) => item.id === requiredSkillId)) {
          throw new Error('原技能已停用或不可用，请重新启用后再继续该流程。')
        }

        // Emitter：把 TurnEvent 通过 EVENT_STREAM 通道 push 到发起方 window
        const emitter = (evt: AssistantEventPush): void => {
          try {
            event.sender.send(ASSISTANT_IPC_CHANNELS.EVENT_STREAM, evt)
          } catch {
            // renderer 已销毁则忽略
          }
        }

        const loop = new AgentLoop(cm, stagedChangesStore, emitter)
        const requestContext: AssistantInvocationContext[] = []
        const result = await loop.run({
          session,
          surface: payload.surface,
          turnInput: {
            userMessage: normalizedPayload.userMessage,
            intentHint: normalizedPayload.intentHint,
            attachments: normalizedPayload.attachments,
            workflowGoal: userInput?.request.goal,
            workflowDecisions: userInput?.decisions,
            workflowSteps: userInput?.steps
          },
          systemPrompt: [plan.systemPrompt, userInput?.context].filter(Boolean).join('\n\n'),
          resumeTask,
          batchGoals: plan.batchGoals,
          requireStaging: plan.requireStaging,
          tools: plan.tools,
          settings: plan.settings,
          signal: controller.signal,
          maxSteps: plan.maxSteps ?? payload.surface.maxSteps,
          maxOutputTokens: plan.maxOutputTokens,
          skillPlan: plan.skillPlan,
          onInvocation: (invocation) => requestContext.push(invocation),
          onTurnCreated: (turnId) => {
            activeTurn.turnId = turnId
            registerActiveKey(turnId)
            appendRuntimeEvent(cm, emitter, session.id, turnId, {
              kind: 'skill_plan',
              seq: 0,
              mode: plan.skillPlan.mode,
              items: plan.skillPlan.items
            })
            if (userInput && normalizedPayload.userInputResponse) {
              appendRuntimeEvent(cm, emitter, session.id, normalizedPayload.userInputResponse.turnId, {
                kind: 'user_input_answered', seq: 0, requestId: userInput.request.id,
                answers: userInput.answers, responseTurnId: turnId
              })
            }
          }
        })
        const ledgerSnapshot = plan.evidenceLedger.snapshot()
        const resumable = shouldOfferContinuation(ledgerSnapshot, result)
        persistTurnRuntimeState({
          conversation: cm,
          sessionId: session.id,
          turnId: result.turnId,
          runtimePlan: plan.runtimePlan,
          ledger: ledgerSnapshot,
          resumable,
          waitingForUser: result.waitingForUser,
          requestContext,
          scopeRef: normalizedPayload.scopeRef ?? session.scopeRef,
          settings: plan.settings
        })
        if (resumable) {
          const pendingSteps = result.taskCheckpoint?.steps.filter((step) => step.status === 'pending') ?? []
          appendRuntimeEvent(cm, emitter, session.id, result.turnId, {
            kind: 'resumable',
            seq: 0,
            label: pendingSteps.length > 0 ? `继续剩余 ${pendingSteps.length} 项` : plan.runtimePlan.continuationLabel,
            prompt: result.taskCheckpoint && pendingSteps.length > 0
              ? `继续原任务，只处理未完成目标。\n${formatTaskCheckpoint(result.taskCheckpoint)}`
              : plan.runtimePlan.continuationPrompt,
            reason: pendingSteps.length > 0
              ? `目标清单还有 ${pendingSteps.length} 项未实际暂存，已完成项会沿用。`
              : ledgerSnapshot.notes.at(-1) ?? '本次已达到设置的读取或搜索次数上限，可在“助手执行上限”中调整后继续。'
          })
        }
        emitTurnRunLog({
          session,
          surface: payload.surface,
          request: payload,
          settings: plan.settings,
          startedAt,
          result
        })
        return result
      } finally {
        for (const key of activeKeys) {
          if (activeTurns.get(key)?.controller === controller) activeTurns.delete(key)
        }
      }
    }
  )

  ipcMain.handle(
    ASSISTANT_IPC_CHANNELS.TURN_CANCEL,
    async (event, payload: TurnCancelRequest) => {
      const active = activeTurns.get(payload.turnId)
      if (active) active.controller.abort()

      const cm = await getConversation()
      const persistedTurnId = active?.turnId ?? payload.turnId
      const canceledEvent = cm.cancelStreamingTurn(persistedTurnId)
      if (canceledEvent) {
        try {
          event.sender.send(ASSISTANT_IPC_CHANNELS.EVENT_STREAM, {
            sessionId: payload.sessionId,
            turnId: persistedTurnId,
            event: canceledEvent
          } satisfies AssistantEventPush)
        } catch {
          // renderer 已销毁则仅保留数据库终态
        }
      }

      if (active || canceledEvent) return { ok: true }

      // 停止操作保持幂等：任务刚结束但终态事件尚未渲染时，也视为已停止。
      const turn = cm.getTurn(payload.turnId)
      if (turn && turn.status !== 'streaming') return { ok: true }
      return { ok: false, reason: '未找到正在运行的生成任务，已刷新会话状态。' }
    }
  )

  ipcMain.handle(
    ASSISTANT_IPC_CHANNELS.TURN_TRUNCATE,
    async (_event, payload: TurnTruncateRequest): Promise<TurnTruncateResult> => {
      const hasActiveTurn = Array.from(activeTurns.values()).some(
        (active) => active.sessionId === payload.sessionId
      )
      if (hasActiveTurn) throw new Error('请先停止当前生成，再撤回或编辑历史对话。')

      const cm = await getConversation()
      const result = cm.truncateFrom(payload.sessionId, payload.fromTurnId)
      const staged = stagedChangesStore.clearTurns(result.removedTurnIds)
      return {
        ...result,
        discardedStaged: staged.discarded,
        keptCommitted: staged.keptCommitted
      }
    }
  )
}

// ============================================================================
// Stage handlers
// ============================================================================

interface StageListRequest {
  sessionId?: string
  status?: readonly string[]
  kind?: readonly string[]
  turnId?: string
}

function registerStageHandlers(): void {
  ipcMain.handle(
    ASSISTANT_IPC_CHANNELS.STAGE_LIST,
    async (_event, payload: StageListRequest) => {
      await getConversation()
      return stagedChangesStore.listPreviews(
        {
          status: payload.status as never,
          kind: payload.kind as never,
          turnId: payload.turnId
        },
        payload.sessionId
      )
    }
  )

  ipcMain.handle(
    ASSISTANT_IPC_CHANNELS.STAGE_GET,
    async (_event, payload: StageGetRequest) => {
      await getConversation()
      return toStageResponse(stagedChangesStore.get(payload.changeId), payload.detail === true)
    }
  )

  ipcMain.handle(
    ASSISTANT_IPC_CHANNELS.STAGE_ACCEPT,
    async (_event, payload: StageAcceptRequest) => {
      await getConversation()
      return stagedChangesStore.accept(payload.changeIds, payload.undo === true)
        .map((change) => toStageResponse(change))
    }
  )

  ipcMain.handle(
    ASSISTANT_IPC_CHANNELS.STAGE_REJECT,
    async (_event, payload: StageRejectRequest) => {
      await getConversation()
      return stagedChangesStore.reject(payload.changeIds, true)
    }
  )

  ipcMain.handle(
    ASSISTANT_IPC_CHANNELS.STAGE_BIND_TARGET,
    async (_event, payload: StageBindTargetRequest) => {
      await getConversation()
      const updated = stagedChangesStore.bindTarget(payload.changeId, payload.entityId)
      return toStageResponse(updated)
    }
  )

  ipcMain.handle(
    ASSISTANT_IPC_CHANNELS.STAGE_COMMIT,
    async (_event, payload: StageCommitRequest) => {
      await getConversation()
      const committer = requireDep('commitChange')
      if ((!payload.changeIds || payload.changeIds.length === 0) && !payload.sessionId) {
        throw new Error('stage commit requires sessionId when changeIds is omitted')
      }
      const results = await stagedChangesStore.commit(committer, {
        sessionId: payload.sessionId,
        changeIds: payload.changeIds
      })
      const successfulCount = results.filter((result) => result.ok).length
      const successfulChanges = results.flatMap((result) => {
        if (!result.ok) return []
        const change = stagedChangesStore.getReference(result.changeId)
        return change ? [change] : []
      })
      const changes = successfulChanges.length === successfulCount ? successfulChanges : []
      return finalizeCommitBatch(
        results,
        deps?.afterCommit ? () => deps?.afterCommit?.(changes) : undefined
      )
    }
  )
}
