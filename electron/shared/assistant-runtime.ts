/**
 * Assistant Runtime v2 契约
 *
 * 定义主进程 Runtime 与渲染进程 useAssistant 之间的所有共享类型。
 * 覆盖：Surface、Session/Turn/Event、StagedChange、ContextProvider、
 *       工具权限矩阵、IPC 通道枚举、流式事件类型。
 *
 * 与旧的 AI 模块类型（`electron/main/ai/shared-types.ts`）**并行存在**，
 * 待 Phase 3 迁移完毕后再统一。此文件只放共享契约，不含实现。
 */

// ============================================================================
// Surface 定义
// ============================================================================

/** 助手挂载的位置。每个入口是一个 Surface，Runtime 按 Surface 决定行为。 */
export type SurfaceId =
  | 'global-page'
  | 'global-panel'
  | 'chapter-panel'
  | 'inline-selection'

/** Surface 上下文的绑定范围。 */
export type SurfaceScope = 'project' | 'chapter' | 'selection'

/** Skill 的使用策略。only 表示严格只允许所列 Skill，off 表示本轮完全禁用。 */
export type SkillUseMode = 'auto' | 'only' | 'off'

export interface SkillUsePolicy {
  mode: SkillUseMode
  skillIds: string[]
}

export interface SkillExecutionReceiptItem {
  id: string
  name: string
  state: 'candidate' | 'injected' | 'loaded'
}

export const DEFAULT_SKILL_USE_POLICY: SkillUsePolicy = {
  mode: 'auto',
  skillIds: []
}

/** 兼容旧项目与不可信 IPC 输入，统一收敛为稳定的 Skill 策略。 */
export function normalizeSkillUsePolicy(value: unknown): SkillUsePolicy {
  if (!value || typeof value !== 'object') return { ...DEFAULT_SKILL_USE_POLICY }
  const raw = value as { mode?: unknown; skillIds?: unknown }
  const mode: SkillUseMode = raw.mode === 'only' || raw.mode === 'off' ? raw.mode : 'auto'
  const skillIds = Array.isArray(raw.skillIds)
    ? [...new Set(raw.skillIds.map((id) => String(id ?? '').trim()).filter(Boolean))]
    : []
  return { mode, skillIds }
}

/**
 * Surface 声明：由前端组件在挂载时提供，Runtime 据此配置 tools/context/auto-commit。
 * 这里只声明"能力诉求"，不放具体运行时数据。
 */
export interface SurfaceDefinition {
  id: SurfaceId
  scope: SurfaceScope
  /** 工具白名单（支持通配符：'stage_*' / 'read_*'）。缺省 = 全部允许。 */
  allowedTools?: readonly string[]
  /** 声明需要哪些 ContextProvider（按 id）。缺省 = 由 Runtime 决定默认集合。 */
  contextProviders?: readonly ContextProviderId[]
  /** 章节内联预览这类"生成即写入编辑器 buffer"的 Surface 打开这个开关。 */
  autoCommit: boolean
  /** Agent loop 最大步数。 */
  maxSteps: number
}

// ============================================================================
// 会话 / Turn / Event
// ============================================================================

/** 会话元数据。持久化到 assistant_sessions 表。 */
export interface AssistantSession {
  id: string
  projectId: string
  surfaceId: SurfaceId
  /** 上下文锚点，如 'chapter:cha_042' / 'selection:cha_042#§6-7'。project 级留空。 */
  scopeRef?: string
  title: string
  createdAt: string
  updatedAt: string
}

/** 一次用户输入 → 一次完整 agent loop 的最终产物。持久化到 assistant_turns 表。 */
export interface AssistantTurn {
  id: string
  sessionId: string
  /** 用户消息（原始纯文本，含 @引用未展开）。 */
  userMessage: string
  /** 随消息持久化的文件附件，用于历史消息预览与再次发送。 */
  attachments?: TurnFileAttachment[]
  /** Agent 最终回复。streaming 中为空。 */
  assistantMessage: string
  status: TurnStatus
  createdAt: string
}

export type TurnStatus =
  | 'streaming'
  | 'done'
  | 'canceled'
  | 'error'

/** 批量修改的目标清单；由暂存结果核验。 */
export interface AssistantTaskStep {
  id: string
  title: string
  kind: StagedChangeKind
  action: StagedChangeAction
  entityId?: string
  entityTitle?: string
  status: 'pending' | 'staged' | 'unchanged'
  changeIds: string[]
}

export interface AssistantTaskCheckpoint {
  goal: string
  turnIds: string[]
  steps: AssistantTaskStep[]
}

/**
 * Turn 内的流式事件。所有事件以追加方式持久化到 assistant_events 表，
 * 保证刷新/重连后可 replay 恢复完整对话。
 */
export type TurnEvent =
  | { kind: 'reasoning'; seq: number; delta: string }
  | { kind: 'chunk'; seq: number; delta: string }
  | { kind: 'tool_use_start'; seq: number; toolUseId: string; toolName: string; args: Record<string, unknown> }
  | { kind: 'tool_result'; seq: number; toolUseId: string; content: string; isError: boolean; durationMs: number; outputChars?: number }
  | { kind: 'staged_change'; seq: number; changeId: string; toolUseId?: string }
  | { kind: 'staged_change_updated'; seq: number; changeId: string; status: StagedChangeStatus }
  | { kind: 'agent_status'; seq: number; message: string }
  | { kind: 'task_checkpoint'; seq: number; checkpoint: AssistantTaskCheckpoint }
  | { kind: 'skill_plan'; seq: number; mode: SkillUseMode; items: SkillExecutionReceiptItem[] }
  | { kind: 'user_input_requested'; seq: number; request: SkillUserInputRequest }
  | { kind: 'user_input_answered'; seq: number; requestId: string; answers: Record<string, string>; responseTurnId: string }
  | { kind: 'skill_workflow'; seq: number; step: SkillWorkflowStep }
  | { kind: 'resumable'; seq: number; label: string; prompt: string; reason?: string }
  | { kind: 'done'; seq: number; content: string }
  | { kind: 'canceled'; seq: number; content?: string }
  | { kind: 'error'; seq: number; error: string; content?: string }

/** 事件在 SQLite 表中的持久化形态。 */
export interface PersistedTurnEvent {
  id: string
  turnId: string
  seq: number
  kind: TurnEvent['kind']
  payloadJson: string
  createdAt: string
}

// ============================================================================
// Staged Changes
// ============================================================================

/** 变更种类，与项目实体一一对应。 */
export type StagedChangeKind =
  | 'chapter'
  | 'worldview'
  | 'character'
  | 'organization'
  | 'relationship'
  | 'organization_membership'
  | 'inspiration'
  | 'outline'
  | 'outline_volume'
  | 'constraint'
  | 'knowledge_document'
  | 'plot_thread'
  | 'workflow_document'
  | 'story_state'
  | 'project'

/** create = 新增实体；update = 修改已有实体（entityId 必填）；delete = 删除已有实体（entityId 必填）。 */
export type StagedChangeAction = 'create' | 'update' | 'delete'

/** 变更生命周期状态。 */
export type StagedChangeStatus =
  | 'streaming'   // 工具执行中，尚未 finalize
  | 'pending'    // 已就绪，等用户处理
  | 'accepted'   // 用户已确认，等待批量 commit
  | 'committed'  // 已写入数据库
  | 'rejected'   // 用户忽略
  | 'stale'     // 目标实体已被外部改动，需要重新解析

/**
 * 统一变更条目。取代旧的 ChapterEditProposal + GlobalAssistantProposal 两套模型。
 * 无论章节正文还是设定条目都走这一张表：staged_changes。
 */
export interface StagedChange {
  id: string
  sessionId: string
  turnId: string
  /** 触发此变更的 tool_use_id，用于对话/工具日志与变更卡片双向跳转。 */
  toolUseId?: string
  kind: StagedChangeKind
  action: StagedChangeAction
  /** update 时的目标实体 id；create 或未解析出目标时为空。 */
  entityId?: string
  /** 展示用标题（章节名/条目名/人物名）。 */
  entityTitle: string
  /** 生成理由（写给用户看的一句话）。 */
  reason: string
  /** diff 用的纯文本（HTML/Markdown 已 strip）。before 为空表示 create。 */
  before: string
  after: string
  /** 有 range 时，new 是替换片段，range 是在 old 全章中的 UTF-16 偏移。其他变更保存整章前后态。 */
  chapterHtml?: { old: string; new: string; range?: { start: number; end: number } }
  /** 结构化实体载荷。设定类变更 commit 时用，UI 只需要展示 before/after。 */
  entityPayload?: Record<string, unknown>
  /** update 目标未匹配时的候选实体列表，供用户手动绑定。 */
  candidates?: StagedChangeCandidate[]
  status: StagedChangeStatus
  createdAt: string
  updatedAt: string
  /** false 表示列表摘要；展开审阅前需通过 stage:get 加载完整差异。 */
  detailLoaded?: boolean
}

export interface StagedChangeCandidate {
  entityId: string
  label: string
  hint?: string
}

/** commit 结果，返回给渲染进程。 */
export interface StagedChangeCommitResult {
  changeId: string
  ok: boolean
  /** commit 成功后，实体在业务库中的最终 id（create 时新分配）。 */
  entityId?: string
  /** 供 UI 区分冲突、数据缺失和临时故障。 */
  errorCode?: StagedChangeCommitErrorCode
  /** 面向用户的失败原因，不包含内部堆栈。 */
  message?: string
  error?: string
  /** 用户可执行的下一步处理建议。 */
  suggestion?: string
  /** true 表示不修改提案即可直接重试。 */
  retryable?: boolean
  /** 业务数据已写入，但界面同步未完成。 */
  warning?: string
}

export type StagedChangeCommitErrorCode =
  | 'WORKSPACE_SAVE_FAILED'
  | 'STALE_DATA'
  | 'DUPLICATE'
  | 'TARGET_NOT_FOUND'
  | 'INVALID_CHANGE'
  | 'DATABASE_BUSY'
  | 'SESSION_NOT_FOUND'
  | 'UNKNOWN'

// ============================================================================
// Context Providers
// ============================================================================

/** 内置 ContextProvider id。第三方扩展可绕过此联合类型。 */
export type ContextProviderId =
  | 'project-brief'
  | 'current-chapter'
  | 'selection'
  | 'recent-messages'
  | 'worldview'
  | 'characters'
  | 'organizations'
  | 'character-relationships'
  | 'outline'
  | 'plot-threads'
  | 'constraints'
  | 'inspiration'
  | 'knowledge'
  | 'workflow-documents'
  | 'skill-index'

/**
 * 上下文切片：由 ContextProvider 产出，参与最终 system prompt 拼装。
 * priority 越大越重要，token budget 紧张时先保留高优先级 slice。
 */
export interface ContextSlice {
  providerId: ContextProviderId | string
  priority: number
  /** 拼装到 prompt 时用的段落标题。 */
  heading: string
  /** 段落主体。已经是格式化好的 markdown/文本。 */
  body: string
  /** 估算 token 数，用于预算裁剪。 */
  estimatedTokens: number
  /** 是否是被裁剪掉的"占位说明"（如"因超预算已省略，可用 search_project 查询"）。 */
  truncated?: boolean
}

/** ContextProvider 构建 slice 的入参。 */
export interface ContextBuildRequest {
  surface: SurfaceDefinition
  sessionId: string
  projectId: string
  /** Surface 的 scopeRef，例如 chapter id 或 selection ref。 */
  scopeRef?: string
  /** 剩余 token 预算（由 ContextBuilder 分配）。 */
  budgetTokens: number
}

// ============================================================================
// 工具权限矩阵
// ============================================================================

/** 支持通配符的工具名匹配。 */
export type ToolMatcher = string  // 例如 'stage_*' / 'read_chapter' / '*'

/** Surface → 允许的工具集。Runtime 组装 registry 时按此过滤。 */
export type PermissionMatrix = Readonly<Record<SurfaceId, readonly ToolMatcher[]>>

/**
 * 默认权限矩阵。Runtime 内部用；渲染进程只读，用于 UI 展示。
 * 用 `*` 通配简化维护；后续新增工具时按前缀自动生效。
 */
export const DEFAULT_PERMISSION_MATRIX: PermissionMatrix = {
  'global-page': ['read_*', 'search_*', 'list_*', 'trace_entity', 'compare_chapters', 'get_writing_statistics', 'check_continuity', 'analyze_change_impact', 'stage_*', 'skill_*', 'knowledge_*'],
  'global-panel': ['read_*', 'search_*', 'list_*', 'trace_entity', 'compare_chapters', 'get_writing_statistics', 'check_continuity', 'analyze_change_impact', 'stage_*', 'skill_*', 'knowledge_*'],
  // 章节助手默认仍只写当前正文，但允许用户明确要求时暂存世界观设定变更。
  // `stage_worldview` 内部仍要求用户确认后才提交，且不影响章节正文的写作边界。
  'chapter-panel': ['read_*', 'search_*', 'list_*', 'trace_entity', 'compare_chapters', 'get_writing_statistics', 'check_continuity', 'analyze_change_impact', 'stage_chapter_edit', 'stage_worldview', 'skill_*'],
  'inline-selection': ['read_chapter', 'stage_chapter_edit']
} as const

// ============================================================================
// IPC 通道
// ============================================================================

/**
 * 新命名空间：`characterarc:assistant:*`。与旧的 `characterarc:ai:*` 并存，
 * Phase 3 迁移完毕后合并。
 */
export const ASSISTANT_IPC_CHANNELS = {
  // 会话
  SESSION_LIST: 'characterarc:assistant:session:list',
  SESSION_CREATE: 'characterarc:assistant:session:create',
  SESSION_DELETE: 'characterarc:assistant:session:delete',
  SESSION_DELETE_BEFORE: 'characterarc:assistant:session:delete-before',
  SESSION_LOAD: 'characterarc:assistant:session:load',
  SESSION_RENAME: 'characterarc:assistant:session:rename',
  // Turn（用户发起一次输入）
  TURN_SEND: 'characterarc:assistant:turn:send',
  TURN_CANCEL: 'characterarc:assistant:turn:cancel',
  TURN_TRUNCATE: 'characterarc:assistant:turn:truncate',
  // 流式事件订阅（主 → 渲染 push）
  EVENT_STREAM: 'characterarc:assistant:event:stream',
  // Staged Changes
  STAGE_LIST: 'characterarc:assistant:stage:list',
  STAGE_GET: 'characterarc:assistant:stage:get',
  STAGE_ACCEPT: 'characterarc:assistant:stage:accept',
  STAGE_REJECT: 'characterarc:assistant:stage:reject',
  STAGE_COMMIT: 'characterarc:assistant:stage:commit',
  STAGE_BIND_TARGET: 'characterarc:assistant:stage:bind-target'
} as const

export type AssistantIpcChannel =
  typeof ASSISTANT_IPC_CHANNELS[keyof typeof ASSISTANT_IPC_CHANNELS]

// ============================================================================
// IPC 请求 / 响应 payload
// ============================================================================

export interface TurnSendRequest {
  sessionId: string
  /**
   * 渲染进程在真实 turnId 创建前生成的请求 ID。
   * 让用户可以在上下文规划阶段就取消本次请求。
   */
  clientRequestId?: string
  surface: SurfaceDefinition
  /** 本次发送时的实时上下文锚点。缺省时回落到 session.scopeRef。 */
  scopeRef?: string
  /** 用户消息原始文本。 */
  userMessage: string
  /**
   * @引用附件（如 @selection / @chapter），Runtime 会展开为 context input。
   * 前端只负责收集用户意图，具体展开由 ContextBuilder 做。
   */
  attachments?: TurnAttachment[]
  /** 若命中已知快捷指令（如 /polish），前端可以显式传，减少模型推断。 */
  intentHint?: string
  /** 继续某个未完成批次时传入原 turnId，便于后端后续关联 phase state。 */
  resumeOfTurnId?: string
  /** 当前对话/本轮覆盖后的 Skill 使用策略。缺省时采用项目默认值。 */
  skillPolicy?: SkillUsePolicy
  /** 回答选择卡片里的问题，后端验证所属会话并从原步骤继续。 */
  userInputResponse?: SkillUserInputResponse
}

export interface SkillUserInputQuestion {
  id: string
  question: string
  options: Array<{ label: string; description: string }>
}

export interface SkillUserInputRequest {
  id: string
  /** 普通任务的澄清问题不绑定技能。 */
  skillId?: string
  step: string
  goal: string
  questions: SkillUserInputQuestion[]
  /** 后续阶段保留此前已确认的决定与步骤，不依赖模型重新猜测。 */
  decisions?: Array<{ question: string; answer: string }>
  steps?: SkillWorkflowStep[]
}

export interface SkillUserInputResponse {
  turnId: string
  requestId: string
  answers: Record<string, string>
}

export interface SkillWorkflowStep {
  skillId: string
  id: string
  title: string
  status: 'running' | 'completed'
  summary?: string
}

export const ASSISTANT_IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif'
] as const

export type AssistantImageMimeType = typeof ASSISTANT_IMAGE_MIME_TYPES[number]

export const ASSISTANT_IMAGE_LIMITS = {
  maxCount: 4,
  maxBytesPerImage: 5 * 1024 * 1024,
  maxTotalBytes: 12 * 1024 * 1024
} as const

export const ASSISTANT_DOCUMENT_MIME_TYPES = [
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json'
] as const

export type AssistantDocumentMimeType = typeof ASSISTANT_DOCUMENT_MIME_TYPES[number]

export const ASSISTANT_DOCUMENT_LIMITS = {
  maxCount: 4,
  maxBytesPerDocument: 256 * 1024,
  maxTotalBytes: 512 * 1024
} as const

export type TurnReferenceAttachment = {
  kind: 'chapter' | 'selection' | 'entity' | 'skill'
  ref: string        // 例如 'chapter:cha_042' / 'skill:polish-v2'
  label?: string
}

export type TurnImageAttachment = {
  kind: 'image'
  /** 前端生成的稳定标识，只用于删除、预览和去重。 */
  ref: string
  label: string
  mimeType: AssistantImageMimeType
  size: number
  /** 图片 data URL；经大小限制校验后随 turn 持久化。 */
  dataUrl: string
}

export type TurnDocumentAttachment = {
  kind: 'document'
  ref: string
  label: string
  mimeType: AssistantDocumentMimeType
  size: number
  /** UTF-8 文本内容；只支持可直接读取的纯文本类文件。 */
  content: string
}

export type TurnFileAttachment = TurnImageAttachment | TurnDocumentAttachment
export type TurnAttachment = TurnReferenceAttachment | TurnFileAttachment

function estimateBase64Bytes(base64: string): number {
  const normalized = base64.replace(/\s+/g, '')
  if (!normalized) return 0
  const padding = normalized.endsWith('==') ? 2 : normalized.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor(normalized.length * 3 / 4) - padding)
}

/** 收敛不可信 IPC 输入，阻止超大或伪造文件进入模型请求。 */
export function normalizeTurnAttachments(value: unknown): TurnAttachment[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new Error('AI 助理附件格式无效。')

  const result: TurnAttachment[] = []
  let imageCount = 0
  let totalImageBytes = 0
  let documentCount = 0
  let totalDocumentBytes = 0

  for (const item of value) {
    if (!item || typeof item !== 'object') throw new Error('AI 助理附件格式无效。')
    const raw = item as Record<string, unknown>
    const kind = String(raw.kind ?? '')
    const ref = String(raw.ref ?? '').trim()
    if (!ref) throw new Error('AI 助理附件缺少有效标识。')

    if (['chapter', 'selection', 'entity', 'skill'].includes(kind)) {
      result.push({
        kind: kind as TurnReferenceAttachment['kind'],
        ref,
        ...(typeof raw.label === 'string' && raw.label.trim()
          ? { label: raw.label.trim().slice(0, 160) }
          : {})
      })
      continue
    }

    if (kind === 'image') {
      imageCount += 1
      if (imageCount > ASSISTANT_IMAGE_LIMITS.maxCount) {
        throw new Error(`每次最多上传 ${ASSISTANT_IMAGE_LIMITS.maxCount} 张图片。`)
      }
      const mimeType = String(raw.mimeType ?? '') as AssistantImageMimeType
      if (!ASSISTANT_IMAGE_MIME_TYPES.includes(mimeType)) {
        throw new Error('仅支持 PNG、JPEG、WebP 和 GIF 图片。')
      }
      const dataUrl = String(raw.dataUrl ?? '')
      const prefix = `data:${mimeType};base64,`
      if (!dataUrl.startsWith(prefix)) throw new Error('图片数据格式无效。')
      const actualBytes = estimateBase64Bytes(dataUrl.slice(prefix.length))
      if (actualBytes <= 0 || actualBytes > ASSISTANT_IMAGE_LIMITS.maxBytesPerImage) {
        throw new Error('单张图片不能超过 5 MB。')
      }
      totalImageBytes += actualBytes
      if (totalImageBytes > ASSISTANT_IMAGE_LIMITS.maxTotalBytes) {
        throw new Error('本次上传图片总大小不能超过 12 MB。')
      }
      result.push({
        kind: 'image',
        ref,
        label: String(raw.label ?? '图片').trim().slice(0, 160) || '图片',
        mimeType,
        size: actualBytes,
        dataUrl
      })
      continue
    }

    if (kind === 'document') {
      documentCount += 1
      if (documentCount > ASSISTANT_DOCUMENT_LIMITS.maxCount) {
        throw new Error(`每次最多上传 ${ASSISTANT_DOCUMENT_LIMITS.maxCount} 个文本文件。`)
      }
      const mimeType = String(raw.mimeType ?? '') as AssistantDocumentMimeType
      if (!ASSISTANT_DOCUMENT_MIME_TYPES.includes(mimeType)) {
        throw new Error('仅支持 TXT、Markdown、CSV、JSON 和 LOG 文本文件。')
      }
      const content = String(raw.content ?? '')
      const actualBytes = new TextEncoder().encode(content).byteLength
      if (actualBytes <= 0 || actualBytes > ASSISTANT_DOCUMENT_LIMITS.maxBytesPerDocument) {
        throw new Error('单个文本文件不能超过 256 KB，且内容不能为空。')
      }
      totalDocumentBytes += actualBytes
      if (totalDocumentBytes > ASSISTANT_DOCUMENT_LIMITS.maxTotalBytes) {
        throw new Error('本次上传文本文件总大小不能超过 512 KB。')
      }
      result.push({
        kind: 'document',
        ref,
        label: String(raw.label ?? '文本文件').trim().slice(0, 160) || '文本文件',
        mimeType,
        size: actualBytes,
        content
      })
      continue
    }

    throw new Error(`不支持的 AI 助理附件类型：${kind || 'unknown'}`)
  }

  return result
}

export function getTurnImageAttachments(attachments?: TurnAttachment[]): TurnImageAttachment[] {
  return (attachments ?? []).filter((item): item is TurnImageAttachment => item.kind === 'image')
}

export function getTurnDocumentAttachments(attachments?: TurnAttachment[]): TurnDocumentAttachment[] {
  return (attachments ?? []).filter((item): item is TurnDocumentAttachment => item.kind === 'document')
}

export function getTurnFileAttachments(attachments?: TurnAttachment[]): TurnFileAttachment[] {
  return (attachments ?? []).filter((item): item is TurnFileAttachment => (
    item.kind === 'image' || item.kind === 'document'
  ))
}

/** 把文本附件正文附加到仅供模型读取的用户提示中。 */
export function formatTurnPromptWithDocuments(userMessage: string, attachments?: TurnAttachment[]): string {
  const documents = getTurnDocumentAttachments(attachments)
  if (documents.length === 0) return userMessage
  const documentText = documents.map((document, index) => (
    `--- 文本附件 ${index + 1}：${document.label} ---\n${document.content}\n--- 附件结束 ---`
  )).join('\n\n')
  return `${userMessage.trim()}\n\n以下文本文件由用户随本轮消息提供，请结合其内容完成请求：\n\n${documentText}`
}

/** 兼容旧调用：把图片名称附加到纯文本消息。新 turn 应直接持久化 attachments。 */
export function formatTurnUserMessage(userMessage: string, attachments?: TurnAttachment[]): string {
  const images = getTurnImageAttachments(attachments)
  if (images.length === 0) return userMessage
  const summary = `【图片附件】${images.map((item) => item.label).join('、')}`
  return userMessage.trim() ? `${userMessage.trim()}\n\n${summary}` : summary
}

export interface TurnCancelRequest {
  sessionId: string
  turnId: string
}

export interface TurnTruncateRequest {
  sessionId: string
  /** 从该轮开始（含）删除后续对话。 */
  fromTurnId: string
}

export interface SessionDeleteBeforeRequest {
  projectId: string
  surfaceId?: SurfaceId
  scopeRef?: string
  before: string
}

export interface TurnTruncateResult {
  removedTurnIds: string[]
  /** 被删除首轮的原始用户输入，用于撤回后回填。 */
  restoredUserMessage: string
  /** 随对话删除、尚未写回业务数据的暂存变更数。 */
  discardedStaged: number
  /** 已写回业务数据的变更数；业务数据本身不会回滚。 */
  keptCommitted: number
}

export interface StageAcceptRequest {
  changeIds: string[]
  undo?: boolean
}

export interface StageGetRequest {
  changeId: string
  detail?: boolean
}

export interface StageRejectRequest {
  changeIds: string[]
}

export interface StageCommitRequest {
  /**
   * 批量提交当前会话的 accepted 变更。changeIds 缺省时必填，避免跨会话提交。
   */
  sessionId?: string
  /** 只 commit 已 accepted 的变更；缺省时 commit 所有 accepted。 */
  changeIds?: string[]
}

export interface StageBindTargetRequest {
  changeId: string
  entityId: string
}

// ============================================================================
// 事件推流 payload
// ============================================================================

/**
 * 主进程通过 EVENT_STREAM 频道推送的事件。
 * 一条消息 = 一个 TurnEvent + 会话/turn 标识 + seq 号（用于断线续传去重）。
 */
export interface AssistantEventPush {
  sessionId: string
  turnId: string
  event: TurnEvent
}

/** 补齐终态携带的未刷出正文；重复终态不会重复追加或覆盖已有回复。 */
export function getAssistantTerminalDelta(streamedText: string, terminalText?: string): string {
  return terminalText?.startsWith(streamedText) ? terminalText.slice(streamedText.length) : ''
}
