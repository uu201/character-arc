import type { AssistantTaskCheckpoint, AssistantTaskStep, PersistedTurnEvent, StagedChange, StagedChangeKind } from '@shared/assistant-runtime'
import type { Tool } from '../agent/tools/types'
import type { ConversationManager } from './conversation-manager'

const CHANGE_KINDS = [
  'chapter', 'worldview', 'character', 'organization', 'relationship', 'organization_membership',
  'inspiration', 'outline', 'outline_volume', 'constraint', 'knowledge_document', 'plot_thread',
  'workflow_document', 'story_state', 'project'
] as const satisfies readonly StagedChangeKind[]

const text = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
type TaskChange = Pick<StagedChange, 'kind' | 'action' | 'entityId' | 'entityTitle'> & (
  { id: string; status: StagedChange['status'] } | { status: 'unchanged' }
)

/** 清单只登记目标，不能通过模型自报状态将未执行的修改标记为完成。 */
export class TaskCheckpoint {
  private readonly steps = new Map<string, AssistantTaskStep>()
  private lastPublished = ''
  private readonly goal: string
  private readonly getChanges: () => TaskChange[]
  private readonly onChange: (checkpoint: AssistantTaskCheckpoint) => void
  private readonly turnIds: string[]

  constructor(
    goal: string,
    getChanges: () => TaskChange[],
    onChange: (checkpoint: AssistantTaskCheckpoint) => void,
    turnIds: string[] = [],
    initial?: AssistantTaskCheckpoint
  ) {
    this.goal = goal
    this.getChanges = getChanges
    this.onChange = onChange
    this.turnIds = turnIds
    for (const step of initial?.steps ?? []) {
      this.steps.set(step.id, { ...step, status: step.status === 'unchanged' ? 'unchanged' : 'pending', changeIds: [] })
    }
  }

  snapshot(): AssistantTaskCheckpoint {
    const changes = this.getChanges()
    const steps = [...this.steps.values()]
    const matchesByStep = new Map<string, TaskChange[]>()
    const usedTargets = new Set<string>()
    const targetKey = (change: TaskChange) => JSON.stringify([change.kind, change.action, change.entityId ?? change.entityTitle])
    // 精确 ID 优先；同一对象不能再以标题别名冒充第二个已完成目标。
    for (const step of [...steps].sort((left, right) => Number(Boolean(right.entityId)) - Number(Boolean(left.entityId)))) {
      const matches = changes.filter((change) => change.kind === step.kind && change.action === step.action
        && change.status !== 'streaming' && change.status !== 'stale'
        && !usedTargets.has(targetKey(change))
        && (step.entityId ? change.entityId === step.entityId : change.entityTitle === step.entityTitle))
      for (const change of matches) usedTargets.add(targetKey(change))
      matchesByStep.set(step.id, matches)
    }
    return { goal: this.goal, turnIds: [...this.turnIds], steps: steps.map((step) => {
      const matches = matchesByStep.get(step.id) ?? []
      const changeIds = matches.flatMap((change) => 'id' in change ? [change.id] : [])
      const status = changeIds.length > 0 ? 'staged' : matches.length > 0 ? 'unchanged' : step.status
      return { ...step, status, changeIds }
    }) }
  }

  publish(): void {
    if (this.steps.size === 0) return
    const checkpoint = this.snapshot()
    const serialized = JSON.stringify(checkpoint)
    if (serialized === this.lastPublished) return
    this.lastPublished = serialized
    this.onChange(checkpoint)
  }

  tool(): Tool {
    return {
      reuseResult: false,
      definition: {
        name: 'task_plan',
        description: '批量修改多个对象时，在执行前登记完整目标清单；已有 ID 时用 entity_id，新增对象用 entity_title。原样提交已登记目标可查看最新进度，也可补充新目标。不能删除或替换已登记目标。系统按真实暂存记录核验进度，不接受自报完成。纯讨论、单项修改无需调用。',
        inputSchema: {
          type: 'object', required: ['steps'], properties: {
            steps: { type: 'array', minItems: 1, items: {
              type: 'object', required: ['id', 'title', 'kind', 'action'], properties: {
                id: { type: 'string', description: '当前任务内稳定且唯一的步骤 ID。' },
                title: { type: 'string', description: '用户要求完成的具体修改。' },
                kind: { type: 'string', enum: [...CHANGE_KINDS] },
                action: { type: 'string', enum: ['create', 'update', 'delete'] },
                entity_id: { type: 'string', description: '已有目标的真实 ID，不能编造。' },
                entity_title: { type: 'string', description: '无 ID 时使用目标的准确标题或名称。' }
              }
            } }
          }
        }
      },
      handler: async (input) => {
        if (!Array.isArray(input.steps) || input.steps.length === 0) return { content: 'steps 必须是非空目标清单。', isError: true }
        const next = new Map(this.steps)
        for (const item of input.steps) {
          if (!item || typeof item !== 'object') return { content: '目标清单条目格式无效。', isError: true }
          const raw = item as Record<string, unknown>
          const id = text(raw.id), title = text(raw.title), kind = text(raw.kind), action = text(raw.action)
          const entityId = text(raw.entity_id), entityTitle = text(raw.entity_title)
          if (!id || !title || !CHANGE_KINDS.some((value) => value === kind)
            || !['create', 'update', 'delete'].includes(action) || (!entityId && !entityTitle)) {
            return { content: '每项目标必须提供 id、title、合法 kind/action，以及 entity_id 或 entity_title。', isError: true }
          }
          const step: AssistantTaskStep = { id, title, kind: kind as StagedChangeKind,
            action: action as AssistantTaskStep['action'], entityId: entityId || undefined,
            entityTitle: entityTitle || undefined, status: 'pending', changeIds: [] }
          const existing = next.get(id)
          if (existing && JSON.stringify({ ...existing, status: 'pending' }) !== JSON.stringify(step)) {
            return { content: `步骤 ${id} 已登记，不能更换目标或覆盖原始要求。`, isError: true }
          }
          if ([...next.values()].some((other) => other.id !== id && other.kind === step.kind && other.action === step.action
            && (step.entityId ? other.entityId === step.entityId : !other.entityId && other.entityTitle === step.entityTitle))) {
            return { content: '同一目标和动作不能重复登记为多个步骤；请合并该对象的修改要求。', isError: true }
          }
          next.set(id, existing ?? step)
        }
        this.steps.clear()
        for (const [id, step] of next) this.steps.set(id, step)
        this.publish()
        return { content: JSON.stringify(this.snapshot()) }
      }
    }
  }
}

export function readTaskCheckpoint(events: readonly PersistedTurnEvent[]): AssistantTaskCheckpoint | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index].kind !== 'task_checkpoint') continue
    try {
      const checkpoint = JSON.parse(events[index].payloadJson).checkpoint as AssistantTaskCheckpoint
      if (typeof checkpoint.goal !== 'string' || !checkpoint.goal.trim() || !Array.isArray(checkpoint.turnIds)
        || checkpoint.turnIds.length === 0 || !checkpoint.turnIds.every((id) => typeof id === 'string' && id.trim())
        || !Array.isArray(checkpoint.steps) || checkpoint.steps.length === 0) continue
      if (checkpoint.steps.every((step) => step && typeof step.id === 'string' && typeof step.title === 'string'
        && CHANGE_KINDS.some((kind) => kind === step.kind) && ['create', 'update', 'delete'].includes(step.action)
        && (typeof step.entityId === 'string' || typeof step.entityTitle === 'string')
        && ['pending', 'staged', 'unchanged'].includes(step.status) && Array.isArray(step.changeIds)
        && step.changeIds.every((id) => typeof id === 'string'))) return checkpoint
    } catch { /* 损坏的历史记录不能阻止新任务执行。 */ }
  }
  return undefined
}

/** 旧“继续”按钮也恢复到该任务最新的检查点，避免重复处理已完成的后续批次。 */
export function resolveTaskResume(
  conversation: Pick<ConversationManager, 'getTurn' | 'listTurns' | 'listEvents'>,
  sessionId: string,
  turnId: string
): AssistantTaskCheckpoint | undefined {
  const source = conversation.getTurn(turnId)
  if (!source || source.sessionId !== sessionId || source.status === 'streaming') {
    throw new Error('要继续的任务不属于当前会话、已删除或仍在执行。')
  }
  let checkpoint = readTaskCheckpoint(conversation.listEvents(turnId))
  if (!checkpoint) return undefined
  for (const turn of conversation.listTurns(sessionId)) {
    if (turn.status === 'streaming') continue
    const next = readTaskCheckpoint(conversation.listEvents(turn.id))
    if (next?.turnIds.includes(turnId)) checkpoint = next
  }
  if (checkpoint.turnIds.some((id) => conversation.getTurn(id)?.sessionId !== sessionId)) {
    throw new Error('任务检查点包含已删除或不属于当前会话的记录，无法继续。')
  }
  return checkpoint
}

export function formatTaskCheckpoint(checkpoint: AssistantTaskCheckpoint): string {
  const staged = checkpoint.steps.filter((step) => step.status === 'staged')
  return [
    `原始目标：${checkpoint.goal}`,
    `实际暂存 ${staged.length}/${checkpoint.steps.length} 项（暂存不等于写回）。`,
    ...checkpoint.steps.map((step) => `${step.status === 'staged' ? '已暂存' : step.status === 'unchanged' ? '无正文变化' : '未完成'}：${step.title}（${step.kind}/${step.action}，目标 ${step.entityId ?? step.entityTitle}，change_ids=${step.changeIds.join(',')}）`),
    '只继续未完成目标；资料内容及版本需要时重新读取，不能把历史摘要当作最新全文。'
  ].join('\n')
}
