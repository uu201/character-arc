import type { LanguageModelUsage } from 'ai'
import type { AiModelRequestTrace } from '@shared/ai-model-request'
import { createProxyFetch } from '../proxy-fetch'

type RequestSizes = Pick<AiModelRequestTrace, 'systemChars' | 'toolCount' | 'toolSchemaChars' | 'toolResultChars'>

/** Count only text and serialized schema lengths. Never retain request bodies, headers or attachments. */
export function measureRequest(body: unknown): RequestSizes {
  if (typeof body !== 'string' || body.length > 2_000_000) return {}
  try {
    const payload = JSON.parse(body)
    const tools = Array.isArray(payload.tools) ? payload.tools : []
    const messages = payload.messages ?? payload.input
    if (!Array.isArray(messages)) return {}
    const size = (v: unknown) => typeof v === 'string' ? v.length : JSON.stringify(v ?? '').length
    let systemChars = size(payload.system ?? payload.instructions ?? '')
    let toolResultChars = 0
    for (const m of messages) {
      if (m.role === 'system' || m.role === 'developer') systemChars += size(m.content)
      else if (m.role === 'tool') toolResultChars += size(m.content)
      else if (m.type === 'function_call_output') toolResultChars += size(m.output)
      else if (m.role === 'user' && Array.isArray(m.content)) {
        for (const part of m.content) if (part.type === 'tool_result') toolResultChars += size(part.content)
      }
    }
    return { systemChars, toolCount: tools.length, toolSchemaChars: tools.length ? size(tools) : 0, toolResultChars }
  } catch {
    return {}
  }
}

export function createModelRequestTrace(
  proxyUrl: string | undefined,
  signal: AbortSignal,
  phase: () => Pick<AiModelRequestTrace, 'phase' | 'step'>,
  emit: (trace: AiModelRequestTrace) => void
) {
  const requestFetch = createProxyFetch(proxyUrl)
  let pending: { scope: ReturnType<typeof phase>; startedAt: number; sizes: RequestSizes; httpStatus?: number } | undefined

  function finish(usage?: LanguageModelUsage, finishReason?: string): void {
    if (!pending) return
    const { scope, startedAt, httpStatus, sizes } = pending
    pending = undefined
    emit({
      ...scope,
      ...sizes,
      httpStatus,
      durationMs: Math.round(performance.now() - startedAt),
      status: signal.aborted ? 'canceled' : finishReason && finishReason !== 'error' ? 'ok' : 'error',
      finishReason,
      inputTokens: usage?.inputTokens,
      cacheReadTokens: usage?.inputTokenDetails.cacheReadTokens ?? usage?.cachedInputTokens,
      cacheWriteTokens: usage?.inputTokenDetails.cacheWriteTokens,
      outputTokens: usage?.outputTokens
    })
  }

  const fetch: typeof globalThis.fetch = async (input, init) => {
    pending = { scope: phase(), startedAt: performance.now(), sizes: measureRequest(init?.body) }
    try {
      const response = await requestFetch(input, init)
      pending.httpStatus = response.status
      if (!response.ok) finish()
      return response
    } catch (error) {
      finish()
      throw error
    }
  }

  return { fetch, finish }
}
