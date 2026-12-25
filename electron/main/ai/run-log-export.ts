import type { DatabaseSync } from 'node:sqlite'
import type { WorkspaceAiRunRecord } from '../workspace-types'
import { randomUUID } from 'node:crypto'
import type { AiRunMeta, AppSettings, PromptPair } from './shared-types'

type TurnRow = {
  id: string
  sessionId: string
  surfaceId: string
  scopeRef: string
  userMessage: string
  assistantMessage: string
  attachmentsJson: string
  createdAt: string
  status: string
  planJson: string | null
  ledgerJson: string | null
}

function parseStored<T>(value: unknown, fallback: T): T {
  try {
    return typeof value === 'string' ? (JSON.parse(value) ?? fallback) as T : fallback
  } catch {
    return fallback
  }
}

function hasTable(db: DatabaseSync, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))
}

function filenameLabel(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return ''
  const cleaned = value.replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').trim().replace(/\s+/g, '-')
  return Array.from(cleaned).slice(0, maxLength).join('').replace(/^[.-]+|[.-]+$/g, '')
}

export function getAiRunExportFilename(
  run: Pick<WorkspaceAiRunRecord, 'startedAt' | 'finishedAt' | 'task' | 'id'>,
  labels: { projectTitle?: string; taskLabel?: string } = {}
): string {
  const date = [run.startedAt, run.finishedAt]
    .filter(Boolean).map((value) => new Date(value!)).find((value) => Number.isFinite(value.getTime()))
  const pad = (value: number) => String(value).padStart(2, '0')
  const timestamp = date && [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-') + '_' +
    [pad(date.getHours()), pad(date.getMinutes()), pad(date.getSeconds())].join('-')
  const project = filenameLabel(labels.projectTitle, 32)
  const task = filenameLabel(labels.taskLabel, 16) || filenameLabel(run.task, 16)
  const shortId = run.id.replace(/[^a-zA-Z0-9]/g, '').slice(-6)
  return ['AI日志', timestamp, project, task, shortId].filter(Boolean).join('_') + '.json'
}

export function captureAiTaskRequests(getDb: () => DatabaseSync | null, settings: AppSettings, maxTokens?: number) {
  const requests: Array<{ phase: string; systemPrompt: string; userPrompt: string; response?: string }> = []
  return {
    request(phase: string, prompt: PromptPair) {
      const request = { phase, systemPrompt: prompt.system, userPrompt: prompt.user, response: undefined as string | undefined }
      requests.push(request)
      return request
    },
    finalize(meta: AiRunMeta): AiRunMeta {
      const db = getDb()
      if (!db) return meta
      const id = randomUUID()
      const { temperature, topP, presencePenalty, frequencyPenalty } = settings
      const context = { requests, maxTokens, sampling: { temperature, topP, presencePenalty, frequencyPenalty } }
      try {
        db.prepare('INSERT INTO ai_run_export_contexts (run_id, project_id, context_json) VALUES (?, ?, ?)')
          .run(id, meta.projectId ?? '', JSON.stringify(context))
        db.exec('DELETE FROM ai_run_export_contexts WHERE rowid IN (SELECT rowid FROM ai_run_export_contexts ORDER BY rowid DESC LIMIT -1 OFFSET 200)')
        return { ...meta, id }
      } catch {
        return meta
      }
    }
  }
}

export function buildAiRunExport(db: DatabaseSync, run: WorkspaceAiRunRecord) {
  const log = {
    id: run.id, projectId: run.projectId, chapterId: run.chapterId, task: run.task,
    provider: run.provider, model: run.model, status: run.status, startedAt: run.startedAt,
    finishedAt: run.finishedAt, durationMs: run.durationMs, usage: run.usage,
    modelRequests: run.modelRequests, toolCalls: run.toolCalls, usedKnowledge: run.usedKnowledge,
    repairTriggered: run.repairTriggered, error: run.error, responsePreview: run.responsePreview
  }
  const summary = {
    schemaVersion: 1,
    log,
    availability: 'summary-only' as 'summary-only' | 'saved-conversation' | 'saved-requests',
    notes: ['此日志未保存可关联的对话或请求上下文。']
  }
  if (hasTable(db, 'ai_run_export_contexts')) {
    const row = db.prepare('SELECT context_json FROM ai_run_export_contexts WHERE run_id = ? AND project_id = ?')
      .get(run.id, run.projectId)
    const context = parseStored(row?.context_json, null)
    if (context) return { ...summary, availability: 'saved-requests' as const, notes: [], context }
  }
  if (!hasTable(db, 'assistant_turns')) return summary

  const query =
    'SELECT t.id, t.session_id AS sessionId, t.user_message AS userMessage, t.assistant_message AS assistantMessage, ' +
    't.attachments_json AS attachmentsJson, t.status, t.created_at AS createdAt, ' +
    's.surface_id AS surfaceId, s.scope_ref AS scopeRef, st.plan_json AS planJson, st.ledger_json AS ledgerJson ' +
    'FROM assistant_turns t JOIN assistant_sessions_v2 s ON s.id = t.session_id ' +
    'LEFT JOIN assistant_turn_states st ON st.turn_id = t.id WHERE s.project_id = ?'
  let turn = db.prepare(query + ' AND t.id = ?').get(run.projectId, run.id) as TurnRow | undefined

  // Older logs used a random ID. Match only an unambiguous, completed turn in the same window.
  if (!turn && run.status === 'success' && run.responsePreview && run.finishedAt &&
    (run.task === 'global-assistant' || run.task === 'chapter-assistant')) {
    const chapterSurface = "s.surface_id IN ('chapter-panel', 'inline-selection')"
    const candidates = db.prepare(query + ' AND t.status = \'done\' AND t.created_at BETWEEN ? AND ? AND ' +
      (run.task === 'chapter-assistant' ? chapterSurface : "s.surface_id IN ('global-page', 'global-panel')") +
      " AND EXISTS (SELECT 1 FROM assistant_events e WHERE e.turn_id = t.id AND e.kind = 'done' AND e.created_at BETWEEN ? AND ?)")
      .all(run.projectId, run.startedAt, run.finishedAt, run.startedAt, run.finishedAt) as unknown as TurnRow[]
    const matches = candidates.filter((candidate) => candidate.assistantMessage.trim().slice(0, 240) === run.responsePreview)
    if (matches.length === 1) turn = matches[0]
  }
  if (!turn) return summary

  const { exportContext, ...plan } = parseStored<{ exportContext?: { invocations?: unknown[] } }>(turn.planJson, {})
  const events = db.prepare("SELECT seq, kind, payload_json AS payload, created_at AS createdAt FROM assistant_events WHERE turn_id = ? AND kind <> 'reasoning' ORDER BY seq")
    .all(turn.id).map(({ seq, kind, payload, createdAt }) => ({ seq, kind, createdAt, data: parseStored(payload, null) }))
  const hasRequests = Boolean(exportContext?.invocations?.length)
  return {
    ...summary,
    availability: hasRequests ? 'saved-requests' as const : 'saved-conversation' as const,
    notes: hasRequests ? [] : ['此日志未保存发送时的完整提示词，只能导出已关联的对话和事件。'],
    conversation: {
      turnId: turn.id, sessionId: turn.sessionId, surfaceId: turn.surfaceId, scopeRef: turn.scopeRef,
      createdAt: turn.createdAt, status: turn.status, userMessage: turn.userMessage,
      assistantMessage: turn.assistantMessage, attachments: parseStored(turn.attachmentsJson, [])
    },
    context: { request: exportContext, plan, evidence: parseStored(turn.ledgerJson, {}) },
    events
  }
}
