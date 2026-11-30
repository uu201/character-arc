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

      const nextArgs = coerceLightweightArgs(tool.definition.name, args, plan)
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
  if (name === 'search_project') return 'search'
  if (name.startsWith('stage_')) return 'stage'
  if (name.startsWith('read_') || name.startsWith('list_')) return 'read'
  return 'other'
}

function coerceLightweightArgs(
  toolName: string,
  args: Record<string, unknown>,
  plan: AssistantRuntimePlan
): Record<string, unknown> {
  const next = { ...args }
  if (toolName === 'search_project') {
    const max = typeof next.max_results === 'number' ? next.max_results : plan.defaultReadLimit
    next.max_results = Number.isFinite(max) ? Math.max(1, Math.floor(max)) : plan.defaultReadLimit
  }
  if (toolName === 'read_project_data') {
    const hasPreciseTarget = Boolean(String(next.entity_id ?? '').trim() || String(next.doc_key ?? '').trim())
    const entityType = String(next.entity_type ?? '').trim()
    const isTargetedChapterRead = hasPreciseTarget && entityType === 'chapters'
    if (!isTargetedChapterRead && (!hasPreciseTarget || !plan.allowFullProjectModuleRead)) {
      if (next.summary_only !== false || !hasPreciseTarget) next.summary_only = true
      if (typeof next.limit !== 'number' && entityType !== 'outline') next.limit = plan.defaultReadLimit
    }
  }
  if (toolName === 'read_chapter') {
    if (!plan.allowFullChapterRead && next.include_content !== true) {
      next.include_content = false
    }
  }
  return next
}

function stopForBudget(ledger: EvidenceLedger, note: string): ToolHandlerResult {
  ledger.markBudgetExhausted(note)
  return { content: note }
}

function normalizePreview(content: string): string {
  const flat = String(content ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > 320 ? `${flat.slice(0, 317)}...` : flat
}
