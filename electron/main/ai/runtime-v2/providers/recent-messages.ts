/**
 * recent-messages · 最近的 turn 对话（用户输入 + 助手回复）。
 *
 * 让 AI 感知本会话的历史上下文；不是无限历史，只取最近 N 条。
 * 依赖 ConversationManager 而非 workspace snapshot。
 */

import type {
  ContextBuildRequest,
  ContextSlice
} from '@shared/assistant-runtime'
import type { ContextProvider } from '../context-builder'
import type { ConversationManager } from '../conversation-manager'
import { makeSlice } from './shared'
import { formatTaskCheckpoint, readTaskCheckpoint } from '../task-checkpoint'

const MAX_TURNS = 24
const HISTORY_CHARS = 18000
const MSG_LIMIT = 1600

function trim(text: string, limit: number): string {
  if (text.length <= limit) return text
  const head = Math.floor(limit / 2)
  return `${text.slice(0, head)}\n…（中间已省略）…\n${text.slice(-head)}`
}

export function makeRecentMessagesProvider(
  getConversation: () => Promise<ConversationManager>
): ContextProvider {
  return {
    id: 'recent-messages',
    priority: 80,
    truncationHint: '最近对话历史因预算受限省略。',
    async build(request: ContextBuildRequest): Promise<ContextSlice | null> {
      const cm = await getConversation()
      const turns = cm.listTurns(request.sessionId)
      // 失败/取消轮次同样保留，但明确标为中断，不能把部分答复当成成功结果。
      const history = turns
        .filter((t) => t.status !== 'streaming')
        .slice(-MAX_TURNS)
      if (history.length === 0) return null

      const lines: string[] = []
      let remaining = HISTORY_CHARS
      let kept = 0
      for (const turn of history.slice().reverse()) {
        if (remaining < 400) break
        const limit = Math.min(kept < 2 ? 6000 : MSG_LIMIT, Math.floor(remaining / 2))
        const pair: string[] = []
        pair.push(`**用户**（turn_id=${turn.id}）：${trim(turn.userMessage, limit)}`)
        if (turn.status !== 'done') pair.push(`【此轮${turn.status === 'canceled' ? '已取消/中断' : '执行失败'}；以下内容可能不完整，不能视为任务已完成。】`)
        if (turn.assistantMessage) {
          pair.push(`**助理**：${trim(turn.assistantMessage, limit)}`)
        }
        pair.push('')
        remaining -= pair.join('\n').length
        lines.unshift(...pair)
        kept++
      }
      if (kept < history.length) lines.unshift('（较早对话已省略）')
      // 检查点独立于长回复保留；续问不再依靠模型从截断正文中猜测目标和进度。
      let checkpoint
      for (let index = history.length - 1; index >= 0; index -= 1) {
        checkpoint = readTaskCheckpoint(cm.listEvents(history[index].id))
        if (checkpoint) break
      }
      if (checkpoint) lines.unshift(`【最近任务检查点（历史进度；资料内容需按最新版本核对）】\n${formatTaskCheckpoint(checkpoint)}\n`)

      return makeSlice(
        'recent-messages',
        80,
        `最近对话（共 ${kept} 轮）`,
        lines.join('\n').trim()
      )
    }
  }
}
