import type { ModelMessage } from 'ai'

const PROJECT_EVIDENCE_BUDGET = 18000
const RECENT_TOOL_BATCHES = 2
const EXCERPT_NOTICE = '【较早的搜索结果已缩短，以下保留条目来源和命中原文。需要更多上下文时可按条目 ID 精读。】'
type ToolPart = Extract<ModelMessage, { role: 'tool' }>['content'][number]

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']'
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + stableStringify(record[key])).join(',') + '}'
}

function body(part: ToolPart): string {
  if (part.type !== 'tool-result') return ''
  const out = part.output
  return (out.type === 'text' || out.type === 'json') && typeof out.value === 'string' ? out.value : ''
}

// Compare actual output, never infer equivalence from arguments. This keeps working drafts observable.
export function makeResultReferences() {
  const seen = new Map<string, string>()
  return (name: string, text: string, id: string): string => {
    if (text.length < 256) return text
    const key = name + '\n' + text
    const original = seen.get(key)
    if (original) return '结果与 ' + original + ' 完全相同。'
    seen.set(key, id)
    return text
  }
}

/** Project only the outgoing payload. Never mutate stored results or remove a call/result pair. */
export function compactProjectToolResults(messages: ModelMessage[], excerpts: ReadonlyMap<string, string>): ModelMessage[] {
  const batches: number[] = []
  let retainedChars = 0
  for (const [index, message] of messages.entries()) {
    if (message.role !== 'tool') continue
    batches.push(index)
    for (const part of message.content) {
      if (part.type === 'tool-result' && part.toolName === 'search_project') retainedChars += body(part).length
    }
  }
  if (!batches.length) return messages
  const firstRecentBatch = batches.at(-RECENT_TOOL_BATCHES) ?? 0
  const reference = makeResultReferences()
  return messages.map((message, index) => {
    if (message.role !== 'tool') return message
    const content = message.content.map(part => {
      const text = body(part)
      if (part.type !== 'tool-result' || !text) return part
      let projected = text
      if (part.toolName === 'search_project' && index < firstRecentBatch && retainedChars > PROJECT_EVIDENCE_BUDGET) {
        const source = excerpts.get(part.toolCallId)
        const excerpt = source && EXCERPT_NOTICE + '\n\n' + source
        if (excerpt && excerpt.length < text.length) projected = excerpt
      }
      projected = reference(part.toolName, projected, part.toolCallId)
      if (projected === text) return part
      if (part.toolName === 'search_project') retainedChars -= text.length - projected.length
      return { ...part, output: { type: 'text' as const, value: projected } }
    })
    return { ...message, content }
  })
}
