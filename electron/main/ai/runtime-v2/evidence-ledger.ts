import type { Tool, ToolHandlerResult } from '../agent/tools/types'
import type { AssistantRuntimePlan } from './planner'

export interface EvidenceSource {
  tool: string
  args: Record<string, unknown>
  preview: string
  ok: boolean
}

export interface EvidenceLedgerSnapshot {
  sources: EvidenceSource[]
  readCalls: number
  searchCalls: number
  stageCalls: number
  budgetExhausted: boolean
  notes: string[]
}

export class EvidenceLedger {
  private readonly sources: EvidenceSource[] = []
  private readonly notes: string[] = []
  readCalls = 0
  searchCalls = 0
  stageCalls = 0
  budgetExhausted = false

  recordToolResult(
    tool: string,
    args: Record<string, unknown>,
    result: ToolHandlerResult
  ): void {
    this.sources.push({
      tool,
      args,
      preview: normalizePreview(result.content),
      ok: result.isError !== true
    })
  }

  markBudgetExhausted(note: string): void {
    this.budgetExhausted = true
    this.notes.push(note)
  }

  snapshot(): EvidenceLedgerSnapshot {
    return {
      sources: this.sources.slice(-20),
      readCalls: this.readCalls,
      searchCalls: this.searchCalls,
      stageCalls: this.stageCalls,
      budgetExhausted: this.budgetExhausted,
      notes: this.notes.slice(-10)
    }
  }
}

export function createEvidenceLedger(): EvidenceLedger {
  return new EvidenceLedger()
}

export function wrapToolsWithRuntimeBudget(
  tools: Tool[],
  plan: AssistantRuntimePlan,
  ledger: EvidenceLedger
): Tool[] {
  return tools.map((tool) => ({
    ...tool,
    handler: async (input, ctx) => {
      const args = normalizeArgs(input)
      const kind = classifyTool(tool.definition.name)
      if (kind === 'read') {
        if (plan.maxReadToolCalls > 0 && ledger.readCalls >= plan.maxReadToolCalls) {
          return stopForBudget(ledger, `本次发送的读取次数已达上限（${plan.maxReadToolCalls} 次）。这是用户在“助手执行上限”中设置的资料读取预算，可在设置中调高或设为 0（不单独限次），下一次发送生效。请基于已有证据回答，并如实列出未完成内容；此读取上限不影响搜索或暂存，但仍需遵守搜索和推理轮数设置。`)
        }
        ledger.readCalls += 1
      } else if (kind === 'search') {
        if (plan.maxSearchToolCalls > 0 && ledger.searchCalls >= plan.maxSearchToolCalls) {
          return stopForBudget(ledger, `本次发送的搜索次数已达上限（${plan.maxSearchToolCalls} 次）。这是用户在“助手执行上限”中设置的搜索预算，可在设置中调高或设为 0（不单独限次），下一次发送生效。请基于已有证据回答，并如实列出未完成内容；此搜索上限不影响读取或暂存，但仍需遵守读取和推理轮数设置。`)
        }
        ledger.searchCalls += 1
      } else if (kind === 'stage') {
        ledger.stageCalls += 1
      }

      const nextArgs = coerceLightweightArgs(tool.definition.name, args, plan, ledger)
      const result = await tool.handler(nextArgs, ctx)
      ledger.recordToolResult(tool.definition.name, nextArgs, result)
      return result
    }
  }))
}

function normalizeArgs(input: Record<string, unknown>): Record<string, unknown> {
  return input && typeof input === 'object' ? { ...input } : {}
}

function classifyTool(name: string): 'read' | 'search' | 'stage' | 'other' {
  if (['search_project', 'trace_entity', 'analyze_change_impact'].includes(name)) return 'search'
  if (name.startsWith('stage_')) return 'stage'
  if (name.startsWith('read_') || name.startsWith('list_') || ['check_continuity','get_writing_statistics','compare_chapters'].includes(name)) return 'read'
  return 'other'
}

function coerceLightweightArgs(
  toolName: string,
  args: Record<string, unknown>,
  plan: AssistantRuntimePlan,
  ledger: EvidenceLedger
): Record<string, unknown> {
  const next = { ...args }
  if (toolName === 'read_project_data') {
    const entityType = String(next.entity_type ?? '').trim()
    const isSettingModule = entityType === 'characters' || entityType === 'worldview'
    const hasId = typeof next.entity_id === 'string' && Boolean(next.entity_id.trim())
    const hasSettingTitle = isSettingModule && typeof next.entity_title === 'string' && Boolean(next.entity_title.trim())
    const hasDocumentKey = entityType === 'workflow_documents' && typeof next.doc_key === 'string' && Boolean(next.doc_key.trim())
    const hasTarget = Boolean(entityType) && (hasId || hasSettingTitle || hasDocumentKey)
    if (!hasTarget) {
      next.summary_only = true
      if (typeof next.limit !== 'number' && entityType !== 'outline') next.limit = plan.defaultReadLimit
    }
  }
  if (toolName === 'read_chapter') {
    if (!plan.allowFullChapterRead && next.include_content !== true && !next.version && next.content_offset == null && ledger.stageCalls === 0) {
      next.include_content = false
    }
  }
  return next
}

function stopForBudget(ledger: EvidenceLedger, note: string): ToolHandlerResult {
  ledger.markBudgetExhausted(note)
  return { content: note, isError: true }
}

function normalizePreview(content: string): string {
  const flat = String(content ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > 320 ? `${flat.slice(0, 317)}...` : flat
}
