/**
 * Runtime v2 · 启动装配入口
 *
 * 把 Phase 2 的所有零件 wire 在一起：
 *   - registerAssistantIpcHandlers（IPC 通道 + configureRuntimeState）
 *   - registerBuiltinProviders（ContextBuilder 数据源）
 *   - createExecutionPlanner（Turn 执行计划）
 *   - createCommitter（Staged Change 写库分发）
 *
 * main entry 只需要调 `bootstrapAssistantRuntime({ ensureDb, getSnapshot })`。
 */

import type { DatabaseSync } from 'node:sqlite'
import type { WorkspacePayload } from '../../workspace-types'
import { contextBuilder } from './context-builder'
import { registerAssistantIpcHandlers } from './ipc'
import { createExecutionPlanner } from './execution-plan'
import { createCommitter } from './committer'
import { registerBuiltinProviders } from './providers'
import { getSharedConversation, peekSharedConversation } from './state'
import type { StagedChangeReference } from './staged-changes-store'

export interface BootstrapAssistantRuntimeDeps {
  /** 首次调用时 ensure schema，返回 DatabaseSync 实例。 */
  ensureDb: () => Promise<DatabaseSync>
  /** 拿 latest workspace snapshot（AppSettings 与项目数据）。 */
  getSnapshot: () => WorkspacePayload | null
  /** 复用 v1 AI 运行日志通道，把 v2 turn 写入项目运行记录。 */
  emitAiRunEvent?: (payload: { projectId: string; meta: Record<string, unknown> }) => void
  /** 写库成功后刷新主进程快照并通知渲染进程。 */
  refreshSnapshot?: () => Promise<void>
  /** 暂存变更写库成功后的定向同步。 */
  afterCommit?: (changes: CommittedStageChange[]) => Promise<void>
}

export interface CommittedStageChange {
  change: StagedChangeReference
  projectId: string
}

export function bootstrapAssistantRuntime(deps: BootstrapAssistantRuntimeDeps): void {
  const snapshotAccessor = {
    getSnapshot: deps.getSnapshot
  }
  const resolveProjectId = (sessionId: string): string | null => {
    const cm = peekSharedConversation()
    if (!cm) return null
    return cm.getSession(sessionId)?.projectId ?? null
  }

  // 1. 注册 Context Provider
  registerBuiltinProviders({
    contextBuilder,
    snapshot: snapshotAccessor,
    getConversation: () => getSharedConversation()
  })

  // 2. 构造 execution planner
  const resolveTurnExecutionPlan = createExecutionPlanner({
    snapshot: snapshotAccessor,
    onKnowledgeSaved: deps.refreshSnapshot
  })

  // 3. 构造 committer。resolveProjectId 走同步 peek——
  //    committer 只在有变更被 accept 后触发，那时 conversation 单例必然已 ready。
  const commitChange = createCommitter({
    resolveProjectId
  })

  // 4. 注册 IPC（内部会 configureRuntimeState）
  registerAssistantIpcHandlers({
    ensureDb: deps.ensureDb,
    resolveTurnExecutionPlan,
    commitChange,
    afterCommit: deps.afterCommit
      ? async (changes) => {
          const committed = changes.flatMap((change) => {
            const projectId = resolveProjectId(change.sessionId)
            return projectId ? [{ change, projectId }] : []
          })
          if (committed.length !== changes.length) {
            await deps.refreshSnapshot?.()
            return
          }
          await deps.afterCommit?.(committed)
        }
      : deps.refreshSnapshot
        ? async () => deps.refreshSnapshot?.()
        : undefined,
    emitAiRunEvent: deps.emitAiRunEvent
  })
}
