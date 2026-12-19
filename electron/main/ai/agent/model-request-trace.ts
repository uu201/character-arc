import type { LanguageModelUsage } from 'ai'
import type { AiModelRequestTrace } from '@shared/ai-model-request'
import { createProxyFetch } from '../proxy-fetch'

export function createModelRequestTrace(
  proxyUrl: string | undefined,
  signal: AbortSignal,
  phase: () => Pick<AiModelRequestTrace, 'phase' | 'step'>,
  emit: (trace: AiModelRequestTrace) => void
) {
  const requestFetch = createProxyFetch(proxyUrl)
  let pending: { scope: ReturnType<typeof phase>; startedAt: number; httpStatus?: number } | undefined

  function finish(usage?: LanguageModelUsage, finishReason?: string): void {
    if (!pending) return
    const { scope, startedAt, httpStatus } = pending
    pending = undefined
    emit({
      ...scope,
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
    pending = { scope: phase(), startedAt: performance.now() }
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
