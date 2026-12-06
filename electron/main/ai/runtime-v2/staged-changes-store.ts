/**
 * StagedChangesStore
 *
 * 统一变更暂存区。所有 `stage_*` 工具产出的变更进入此 store，
 * AgentLoop 通过事件订阅推送到 IPC，用户处理后批量 commit 到业务库。
 *
 * 暂存区本体落盘到 `assistant_staged_changes`；`assistant_events`
 * 只保存对话流中的引用事件，刷新/replay 时可还原消息与卡片关系。
 *
 * 不与业务库耦合：commit 时由调用方传入 committer 回调按 kind 分发写库。
 */

import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite'
import type {
  StagedChange,
  StagedChangeAction,
  StagedChangeCandidate,
  StagedChangeCommitResult,
  StagedChangeKind,
  StagedChangeStatus
} from '@shared/assistant-runtime'
import { STAGE_PREVIEW_LENGTH, toStageResponse } from './stage-response'

/** add 时的入参，不含状态/时间戳；id 缺省时自动生成。 */
export interface StageChangeInput {
  id?: string
  sessionId: string
  turnId: string
  toolUseId?: string
  kind: StagedChangeKind
  action: StagedChangeAction
  entityId?: string
  entityTitle: string
  reason: string
  before: string
  after: string
  chapterHtml?: { old: string; new: string }
  entityPayload?: Record<string, unknown>
  candidates?: StagedChangeCandidate[]
  /** 是否处于 streaming 中；工具 finalize 时改为 pending。默认 false（直接 pending）。 */
  streaming?: boolean
}

/** commit 阶段由外部注入的写库回调。 */
export type StagedChangeCommitter = (
  change: StagedChange
) => Promise<StagedChangeCommitResult>

/** 事件订阅 handler。listener 里 push 到 IPC。 */
export type StagedChangesListener = (evt: StagedChangesEvent) => void

/** Store 对外发布的事件。 */
export type StagedChangesEvent =
  | { type: 'added'; change: StagedChange }
  | { type: 'updated'; change: StagedChange }
  | { type: 'removed'; changeId: string; sessionId: string }

/** 列表查询过滤器。 */
export interface StagedChangesFilter {
  status?: readonly StagedChangeStatus[]
  kind?: readonly StagedChangeKind[]
  turnId?: string
  turnIds?: readonly string[]
}

interface StagedChangeRow {
  id: string
  session_id: string
  turn_id: string
  tool_use_id: string
  kind: string
  action: string
  entity_id: string
  entity_title: string
  reason: string
  before_text: string
  after_text: string
  chapter_html_json: string
  entity_payload_json: string
  candidates_json: string
  status: string
  created_at: string
  updated_at: string
}

interface StagedChangeStatements {
  listIndex: StatementSync
  get: StatementSync
  getChapterHtml: StatementSync
  getReference: StatementSync
  updateState: StatementSync
  upsert: StatementSync
  delete: StatementSync
  deleteBySession: StatementSync
}

type StagedChangeIndex = Pick<StagedChange, 'id' | 'sessionId' | 'turnId' | 'toolUseId' | 'entityId' | 'status'>
export type StagedChangeReference = Pick<StagedChange, 'sessionId' | 'entityId' | 'kind' | 'action'>

type ChapterDependencies = {
  revision: number
  previous: Map<string, string>
  next: Map<string, string[]>
}

const PREVIEW_COLUMNS = `
  id, session_id, turn_id, tool_use_id, kind, action, entity_id, entity_title, reason,
  substr(before_text, 1, ${STAGE_PREVIEW_LENGTH + 1}) AS before_text,
  substr(after_text, 1, ${STAGE_PREVIEW_LENGTH + 1}) AS after_text,
  '' AS chapter_html_json, '' AS entity_payload_json, candidates_json, status, created_at, updated_at
`

function parseJson<T>(text: string | undefined, fallback: T): T {
  if (!text) return fallback
  try {
    return JSON.parse(text) as T
  } catch {
    return fallback
  }
}

function rowToChange(row: StagedChangeRow): StagedChange {
  return {
    id: row.id,
    sessionId: row.session_id,
    turnId: row.turn_id,
    toolUseId: row.tool_use_id || undefined,
    kind: row.kind as StagedChangeKind,
    action: row.action as StagedChangeAction,
    entityId: row.entity_id || undefined,
    entityTitle: row.entity_title,
    reason: row.reason,
    before: row.before_text,
    after: row.after_text,
    chapterHtml: parseJson(row.chapter_html_json, undefined as StagedChange['chapterHtml']),
    entityPayload: parseJson(row.entity_payload_json, undefined as StagedChange['entityPayload']),
    candidates: parseJson(row.candidates_json, undefined as StagedChange['candidates']),
    status: row.status as StagedChangeStatus,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

/**
 * 单例 store。按 changeId 索引，附带 sessionId / toolUseId 反向索引。
 * API 保持同步；配置 db 后每次状态变更会同步写入 SQLite。
 */
export class StagedChangesStore {
  private readonly items = new Map<string, StagedChangeIndex | StagedChange>()
  private readonly bySession = new Map<string, Set<string>>()
  private readonly byToolUse = new Map<string, string>() // toolUseId → changeId
  private readonly listeners = new Set<StagedChangesListener>()
  private readonly commitsInFlight = new Map<string, Promise<StagedChangeCommitResult>>()
  private dependencyRevision = 0
  private db: DatabaseSync | null = null
  private stmts: StagedChangeStatements | null = null

  /** 注入 workspace db 后，从持久化表恢复暂存区。未配置时保持纯内存模式。 */
  configure(db: DatabaseSync): void {
    if (this.db === db && this.stmts) return
    this.db = db
    this.stmts = {
      listIndex: db.prepare(`
        SELECT id, session_id, turn_id, tool_use_id, entity_id, status FROM assistant_staged_changes
        ORDER BY created_at ASC, rowid ASC
      `),
      get: db.prepare('SELECT * FROM assistant_staged_changes WHERE id = ?'),
      getChapterHtml: db.prepare('SELECT chapter_html_json FROM assistant_staged_changes WHERE id = ?'),
      getReference: db.prepare(`
        SELECT session_id AS sessionId, entity_id AS entityId, kind, action FROM assistant_staged_changes WHERE id = ?
      `),
      updateState: db.prepare('UPDATE assistant_staged_changes SET status = ?, entity_id = ?, updated_at = ? WHERE id = ?'),
      upsert: db.prepare(`
        INSERT INTO assistant_staged_changes (
          id, session_id, turn_id, tool_use_id, kind, action, entity_id,
          entity_title, reason, before_text, after_text, chapter_html_json,
          entity_payload_json, candidates_json, status, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          session_id = excluded.session_id,
          turn_id = excluded.turn_id,
          tool_use_id = excluded.tool_use_id,
          kind = excluded.kind,
          action = excluded.action,
          entity_id = excluded.entity_id,
          entity_title = excluded.entity_title,
          reason = excluded.reason,
          before_text = excluded.before_text,
          after_text = excluded.after_text,
          chapter_html_json = excluded.chapter_html_json,
          entity_payload_json = excluded.entity_payload_json,
          candidates_json = excluded.candidates_json,
          status = excluded.status,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at
      `),
      delete: db.prepare(`DELETE FROM assistant_staged_changes WHERE id = ?`),
      deleteBySession: db.prepare(`DELETE FROM assistant_staged_changes WHERE session_id = ?`)
    }
    this.reloadFromDatabase()
  }

  /** 数据库连接即将关闭时丢弃旧 statement；下次 configure 会从新连接重建。 */
  resetDatabase(): void {
    this.dependencyRevision++
    this.db = null
    this.stmts = null
    this.items.clear()
    this.bySession.clear()
    this.byToolUse.clear()
  }

  /** 外部直接写入暂存表后，可调用 reload 同步内存索引。 */
  reloadFromDatabase(): void {
    if (!this.stmts) return
    this.dependencyRevision++
    this.items.clear()
    this.bySession.clear()
    this.byToolUse.clear()
    for (const row of this.stmts.listIndex.iterate()) {
      const change: StagedChangeIndex = {
        id: String(row.id),
        sessionId: String(row.session_id),
        turnId: String(row.turn_id),
        toolUseId: String(row.tool_use_id) || undefined,
        entityId: String(row.entity_id) || undefined,
        status: row.status as StagedChangeStatus
      }
      this.items.set(change.id, change)
      this.indexAdd(change)
    }
  }

  /** 订阅事件。返回取消函数。 */
  subscribe(listener: StagedChangesListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(evt: StagedChangesEvent): void {
    for (const l of this.listeners) {
      try {
        l(evt)
      } catch (e) {
        // 单个 listener 抛错不影响其余；打印到主进程即可。
        console.error('[StagedChangesStore] listener error', e)
      }
    }
  }

  private persist(change: StagedChange): void {
    this.stmts?.upsert.run(
      change.id,
      change.sessionId,
      change.turnId,
      change.toolUseId ?? '',
      change.kind,
      change.action,
      change.entityId ?? '',
      change.entityTitle,
      change.reason,
      change.before,
      change.after,
      change.chapterHtml ? JSON.stringify(change.chapterHtml) : '',
      change.entityPayload ? JSON.stringify(change.entityPayload) : '',
      JSON.stringify(change.candidates ?? []),
      change.status,
      change.createdAt,
      change.updatedAt
    )
  }

  /** 新增一条变更。streaming=true 时状态为 streaming，稍后 finalize。 */
  add(input: StageChangeInput): StagedChange {
    const now = new Date().toISOString()
    const change: StagedChange = {
      id: input.id ?? randomUUID(),
      sessionId: input.sessionId,
      turnId: input.turnId,
      toolUseId: input.toolUseId,
      kind: input.kind,
      action: input.action,
      entityId: input.entityId,
      entityTitle: input.entityTitle,
      reason: input.reason,
      before: input.before,
      after: input.after,
      chapterHtml: input.chapterHtml,
      entityPayload: input.entityPayload,
      candidates: input.candidates,
      status: input.streaming ? 'streaming' : 'pending',
      createdAt: now,
      updatedAt: now
    }
    this.persist(change)
    const { id, sessionId, turnId, toolUseId, entityId, status } = change
    this.items.set(id, this.stmts ? { id, sessionId, turnId, toolUseId, entityId, status } : change)
    this.indexAdd(change)
    this.emit({ type: 'added', change })
    return change
  }

  private indexAdd(change: StagedChangeIndex): void {
    this.dependencyRevision++
    let set = this.bySession.get(change.sessionId)
    if (!set) {
      set = new Set()
      this.bySession.set(change.sessionId, set)
    }
    set.add(change.id)
    if (change.toolUseId) this.byToolUse.set(change.toolUseId, change.id)
  }

  private indexRemove(change: StagedChangeIndex): void {
    this.dependencyRevision++
    this.bySession.get(change.sessionId)?.delete(change.id)
    if (change.toolUseId && this.byToolUse.get(change.toolUseId) === change.id) {
      this.byToolUse.delete(change.toolUseId)
    }
  }

  /** 内部状态迁移 + 发事件 + 更新 updatedAt。mut 返回 false 时视为无变化。 */
  private transition(id: string, mut: (c: StagedChange) => boolean): StagedChange | null {
    const change = this.get(id)
    if (!change) return null
    const previousEntityId = change.entityId
    const changed = mut(change)
    if (!changed) return null
    change.updatedAt = new Date().toISOString()
    this.stmts?.updateState.run(change.status, change.entityId ?? '', change.updatedAt, id)
    if (previousEntityId !== change.entityId) this.dependencyRevision++
    const indexed = this.items.get(id)
    if (indexed) {
      indexed.status = change.status
      indexed.entityId = change.entityId
    }
    this.emit({ type: 'updated', change })
    return change
  }

  /** streaming → pending。工具 finalize 时调用。 */
  finalize(id: string): StagedChange | null {
    return this.transition(id, (c) => {
      if (c.status !== 'streaming') return false
      c.status = 'pending'
      return true
    })
  }

  /** 更新 pending 变更的目标绑定（用户在 UI 中手动指定 entityId）。 */
  bindTarget(id: string, entityId: string): StagedChange | null {
    return this.transition(id, (c) => {
      if (c.status === 'committed') return false
      if (c.entityId === entityId) return false
      c.entityId = entityId
      return true
    })
  }

  /** 每次操作按会话和章节复用依赖关系。正文逐条读取，仅在本次扫描中保留摘要。 */
  private chapterDependencies(
    change: Pick<StagedChange, 'sessionId' | 'entityId'>,
    cache: Map<string, ChapterDependencies>
  ): ChapterDependencies {
    const key = JSON.stringify([change.sessionId, change.entityId])
    const cached = cache.get(key)
    if (cached?.revision === this.dependencyRevision) return cached
    const dependencies: ChapterDependencies = { revision: this.dependencyRevision, previous: new Map(), next: new Map() }
    cache.set(key, dependencies)
    if (!change.entityId) return dependencies

    const latestByResult = new Map<string, string>()
    const fingerprint = (html: string) => createHash('sha256').update(html, 'utf16le').digest('hex')
    for (const id of this.bySession.get(change.sessionId) ?? []) {
      if (this.items.get(id)?.entityId !== change.entityId) continue
      const html = this.stmts
        ? parseJson<StagedChange['chapterHtml']>(String(this.stmts.getChapterHtml.get(id)?.chapter_html_json ?? ''), undefined)
        : this.get(id)?.chapterHtml
      if (typeof html?.old !== 'string' || typeof html.new !== 'string') continue
      const previous = latestByResult.get(fingerprint(html.old))
      if (previous) {
        dependencies.previous.set(id, previous)
        const dependents = dependencies.next.get(previous) ?? []
        dependents.push(id)
        dependencies.next.set(previous, dependents)
      }
      latestByResult.set(fingerprint(html.new), id)
    }
    return dependencies
  }

  /** 仅确认、恢复或取消确认指定的暂存项。 */
  accept(ids: readonly string[], undo = false): StagedChange[] {
    const changed: StagedChange[] = []
    for (const id of ids) {
      const c = this.transition(id, (c) => {
        if (undo) {
          if (c.status !== 'accepted' || this.commitsInFlight.has(id)) return false
          c.status = 'pending'
        } else {
          if (c.status !== 'pending' && c.status !== 'rejected') return false
          c.status = 'accepted'
        }
        return true
      })
      if (c) changed.push(c)
    }
    return changed
  }

  /** 批量拒绝。忽略前序章节修改时同步忽略依赖它的后续修改。 */
  reject(ids: readonly string[], preview = false): StagedChange[] {
    const changed: StagedChange[] = []
    const visited = new Set<string>()
    const cache = new Map<string, ChapterDependencies>()
    for (const rootId of ids) {
      const root = this.items.get(rootId) ?? this.get(rootId)
      if (!root) continue
      const { next } = this.chapterDependencies(root, cache)
      const stack = [{ id: rootId, expanded: false }]
      while (stack.length > 0) {
        const { id, expanded } = stack.pop()!
        if (expanded) {
          const change = this.transition(id, (c) => {
            if (c.status !== 'pending' && c.status !== 'accepted') return false
            c.status = 'rejected'
            return true
          })
          if (change) changed.push(preview ? toStageResponse(change) : change)
        } else if (!visited.has(id)) {
          visited.add(id)
          stack.push({ id, expanded: true })
          const dependents = next.get(id) ?? []
          for (let index = dependents.length - 1; index >= 0; index--) {
            stack.push({ id: dependents[index], expanded: false })
          }
        }
      }
    }
    return changed
  }

  /**
   * 批量 commit。仅 accepted 状态才会送入 committer。
   * 若 changeIds 缺省，则 commit 传入 sessionId 下所有 accepted。
   * committer 内部完成写库，返回 CommitResult；失败的变更保持 accepted 供重试。
   */
  async commit(
    committer: StagedChangeCommitter,
    opts: { sessionId?: string; changeIds?: readonly string[] } = {}
  ): Promise<StagedChangeCommitResult[]> {
    const cache = new Map<string, ChapterDependencies>()
    const targets = this.collectAcceptedTargets(opts, cache)
    const results: StagedChangeCommitResult[] = []

    for (const id of targets) {
      let task = this.commitsInFlight.get(id)
      if (!task) {
        const change = this.get(id)
        if (change?.status !== 'accepted') continue
        task = this.commitOne(change, committer, cache)
        this.commitsInFlight.set(change.id, task)
      }
      const result = await task
      results.push(result)
    }
    return results
  }

  private async commitOne(
    change: StagedChange,
    committer: StagedChangeCommitter,
    cache: Map<string, ChapterDependencies>
  ): Promise<StagedChangeCommitResult> {
    try {
      let result: StagedChangeCommitResult
      try {
        result = await committer(change)
      } catch (e) {
        result = {
          changeId: change.id,
          ok: false,
          error: e instanceof Error ? e.message : String(e)
        }
      }
      if (result.ok) {
        this.transition(change.id, (c) => {
          c.status = 'committed'
          if (result.entityId) c.entityId = result.entityId
          return true
        })
      } else if (
        change.chapterHtml &&
        (result.errorCode === 'STALE_DATA' || result.error?.includes('暂存后已发生变化'))
      ) {
        const dependencyId = this.chapterDependencies(change, cache).previous.get(change.id)
        const dependency = dependencyId ? this.items.get(dependencyId) : undefined
        if (dependency && dependency.status !== 'committed') {
          return {
            ...result,
            errorCode: 'STALE_DATA',
            message: '这项修改基于尚未写回的前序修改。',
            suggestion: dependency.status === 'rejected'
              ? '请先从「已删除」恢复并写回前序修改，再重试这项。'
              : '请先确认并写回前序修改，再重试这项。',
            retryable: true
          }
        }
      }
      return result
    } finally {
      this.commitsInFlight.delete(change.id)
    }
  }

  private collectAcceptedTargets(
    opts: { sessionId?: string; changeIds?: readonly string[] },
    cache: Map<string, ChapterDependencies>
  ): string[] {
    if (opts.changeIds && opts.changeIds.length > 0) {
      const ordered = new Set<string>()
      for (const id of opts.changeIds) {
        if (ordered.has(id)) continue
        const change = this.items.get(id) ?? this.get(id)
        if (!change) continue
        const { previous } = this.chapterDependencies(change, cache)
        const pending = change.status === 'accepted' ? [id] : []
        let dependencyId = previous.get(id)
        while (dependencyId && !ordered.has(dependencyId) && this.items.get(dependencyId)?.status === 'accepted') {
          pending.push(dependencyId)
          dependencyId = previous.get(dependencyId)
        }
        for (const target of pending.reverse()) ordered.add(target)
      }
      return [...ordered]
    }
    if (!this.db) return this.list({ status: ['accepted'] }, opts.sessionId).map((change) => change.id)
    const sessionFilter = opts.sessionId ? 'AND session_id = ?' : ''
    const rows = this.db.prepare(`
      SELECT id FROM assistant_staged_changes WHERE status = 'accepted' ${sessionFilter}
      ORDER BY created_at ASC, rowid ASC
    `).iterate(...(opts.sessionId ? [opts.sessionId] : []))
    return Array.from(rows, (row) => String(row.id))
  }

  /** 单条读取。 */
  get(id: string): StagedChange | null {
    if (this.stmts) {
      const row = this.stmts.get.get(id) as unknown as StagedChangeRow | undefined
      return row ? rowToChange(row) : null
    }
    const change = this.items.get(id)
    return change && 'before' in change ? change : null
  }

  /** 写回后的定向同步只需要实体引用。 */
  getReference(id: string): StagedChangeReference | null {
    const change = this.stmts
      ? this.stmts.getReference.get(id) as StagedChangeReference | undefined
      : this.get(id)
    if (!change) return null
    const { sessionId, entityId, kind, action } = change
    return { sessionId, entityId: entityId || undefined, kind, action }
  }

  /** 通过 toolUseId 反查（工具日志 ↔ 变更卡片跳转）。 */
  findByToolUseId(toolUseId: string): StagedChange | null {
    const id = this.byToolUse.get(toolUseId)
    return id ? this.get(id) : null
  }

  /** 首屏只读取列表预览，完整正文与实体数据由单条详情读取。 */
  listPreviews(filter: StagedChangesFilter, sessionId?: string): StagedChange[] {
    return this.listRows(filter, sessionId, true).map((change) => toStageResponse(change))
  }

  /** 列表查询。缺省 sessionId 时查全库；带 sessionId 时只查该会话。 */
  list(filter: StagedChangesFilter = {}, sessionId?: string): StagedChange[] {
    return this.listRows(filter, sessionId, false)
  }

  private listRows(filter: StagedChangesFilter, sessionId: string | undefined, preview: boolean): StagedChange[] {
    if (this.db) {
      if (filter.status?.length === 0 || filter.kind?.length === 0 || filter.turnIds?.length === 0) return []
      const conditions: string[] = []
      const params: SQLInputValue[] = []
      if (sessionId) {
        conditions.push('session_id = ?')
        params.push(sessionId)
      }
      if (filter.turnId) {
        conditions.push('turn_id = ?')
        params.push(filter.turnId)
      }
      if (filter.turnIds) {
        conditions.push(`turn_id IN (${filter.turnIds.map(() => '?').join(', ')})`)
        params.push(...filter.turnIds)
      }
      if (filter.status) {
        conditions.push(`status IN (${filter.status.map(() => '?').join(', ')})`)
        params.push(...filter.status)
      }
      if (filter.kind) {
        conditions.push(`kind IN (${filter.kind.map(() => '?').join(', ')})`)
        params.push(...filter.kind)
      }
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
      const rows = this.db.prepare(`
        SELECT ${preview ? PREVIEW_COLUMNS : '*'} FROM assistant_staged_changes
        ${where} ORDER BY created_at ASC, rowid ASC
      `).iterate(...params)
      return Array.from(rows, (row) => rowToChange(row as unknown as StagedChangeRow))
    }

    const ids = sessionId
      ? Array.from(this.bySession.get(sessionId) ?? [])
      : Array.from(this.items.keys())
    const out: StagedChange[] = []
    for (const id of ids) {
      const c = this.get(id)
      if (!c) continue
      if (filter.status && !filter.status.includes(c.status)) continue
      if (filter.kind && !filter.kind.includes(c.kind)) continue
      if (filter.turnId && c.turnId !== filter.turnId) continue
      if (filter.turnIds && !filter.turnIds.includes(c.turnId)) continue
      out.push(c)
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  }

  /** 硬删除（一般不用；仅测试清理或用户 clear all）。 */
  remove(id: string): void {
    const c = this.items.get(id)
    if (!c) return
    this.stmts?.delete.run(id)
    this.items.delete(id)
    this.indexRemove(c)
    this.emit({ type: 'removed', changeId: id, sessionId: c.sessionId })
  }

  /** 清空某个 session 的全部变更。会话删除时调用。 */
  clearSession(sessionId: string): void {
    const set = this.bySession.get(sessionId)
    if (!set) {
      this.stmts?.deleteBySession.run(sessionId)
      return
    }
    for (const id of Array.from(set)) this.remove(id)
    this.bySession.delete(sessionId)
  }

  /** 同步清理由 ConversationManager 级联删除的轮次索引，并返回影响统计。 */
  clearTurns(turnIds: readonly string[]): { discarded: number; keptCommitted: number } {
    const targets = new Set(turnIds)
    let discarded = 0
    let keptCommitted = 0

    for (const change of Array.from(this.items.values())) {
      if (!targets.has(change.turnId)) continue
      if (change.status === 'committed') keptCommitted += 1
      else discarded += 1
      this.items.delete(change.id)
      this.indexRemove(change)
      this.emit({ type: 'removed', changeId: change.id, sessionId: change.sessionId })
    }

    return { discarded, keptCommitted }
  }
}

/** 单例，供整个 Runtime 共享。 */
export const stagedChangesStore = new StagedChangesStore()
