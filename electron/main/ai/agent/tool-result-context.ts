import type { ModelMessage } from 'ai'

const PROJECT_EVIDENCE_BUDGET = 18000
const RECENT_TOOL_BATCHES = 2
const EXCERPT_NOTICE = '【较早的搜索结果已缩短，以下保留条目来源和命中原文。需要更多上下文时可按条目 ID 精读。】'

/** Rewrite only the provider payload. The original results remain available for rereads. */
export function compactProjectToolResults(messages: ModelMessage[], excerpts: ReadonlyMap<string, string>): ModelMessage[] {
  if (!excerpts.size) return messages

  const evidenceText = (part: Extract<ModelMessage, { role: 'tool' }>['content'][number]): string => {
    if (part.type !== 'tool-result') return ''
    if (part.toolName !== 'search_project') return ''
    const output = part.output
    return (output.type === 'text' || output.type === 'json') && typeof output.value === 'string' ? output.value : ''
  }

  const batches: number[] = []
  let retainedChars = 0
  for (const [index, message] of messages.entries()) {
    if (message.role !== 'tool') continue
    batches.push(index)
    for (const part of message.content) retainedChars += evidenceText(part).length
  }
  const firstRecentBatch = batches.at(-RECENT_TOOL_BATCHES) ?? 0
  if (batches.length <= RECENT_TOOL_BATCHES || retainedChars <= PROJECT_EVIDENCE_BUDGET) return messages

  return messages.map((message, index) => {
    if (message.role !== 'tool' || index >= firstRecentBatch || retainedChars <= PROJECT_EVIDENCE_BUDGET) return message
    const content = message.content.map((part) => {
      const text = evidenceText(part)
      if (part.type !== 'tool-result' || !text || retainedChars <= PROJECT_EVIDENCE_BUDGET) return part
      const source = excerpts.get(part.toolCallId)
      if (!source) return part
      const excerpt = EXCERPT_NOTICE + '\n\n' + source
      if (excerpt.length >= text.length) return part
      retainedChars -= text.length - excerpt.length
      return { ...part, output: { type: 'text' as const, value: excerpt } }
    })
    return { ...message, content }
  })
}
