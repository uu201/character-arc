export interface AiModelRequestTrace {
  phase: 'initial' | 'tool-continuation' | 'staging-recovery' | 'final-synthesis'
  step: number
  durationMs: number
  status: 'ok' | 'error' | 'canceled'
  httpStatus?: number
  finishReason?: string
  inputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  outputTokens?: number
}
