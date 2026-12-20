import type { SkillWorkflowStep } from '@shared/assistant-runtime'

export function workflowStepDisplay(
  step: SkillWorkflowStep['status'],
  turn: 'streaming' | 'done' | 'canceled' | 'error',
  waitingForChoice: boolean
): { state: string; label: string } {
  if (step === 'completed') return { state: 'completed', label: '已完成' }
  if (turn === 'canceled') return { state: 'ended', label: '已停止' }
  if (turn === 'error') return { state: 'ended', label: '已中断' }
  if (waitingForChoice) return { state: 'waiting', label: '等待选择' }
  if (turn === 'streaming') return { state: 'running', label: '进行中' }
  return { state: 'ended', label: '已结束' }
}
