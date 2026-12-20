export type ToolInputSchema = {
  type: 'object'
  properties: Record<string, unknown>
  required?: string[]
}

export type ToolDefinition = {
  name: string
  description: string
  inputSchema: ToolInputSchema
}

export type ToolContext = {
  signal: AbortSignal
  projectId: string
  onProgress?: (message: string) => void
}

export type ProjectReadRange = {
  kind: 'character' | 'worldview'
  id: string
  start: number
  end: number
  total: number
}

export type ToolHandlerResult = {
  content: string
  projectReadRange?: ProjectReadRange
  /** Source-linked excerpt from this result that can replace it in later model requests. */
  contextExcerpt?: string
  isError?: boolean
  /** 仅技能加载工具返回，用于记录规范 ID、补选回执与后续流程授权。 */
  loadedSkill?: { id: string; name: string }
}

export type ToolHandler = (
  input: Record<string, unknown>,
  ctx: ToolContext
) => Promise<ToolHandlerResult>

export type Tool = {
  definition: ToolDefinition
  handler: ToolHandler
  /** Set to false when the same input must observe or update current state. */
  reuseResult?: false
}
