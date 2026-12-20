import assert from 'node:assert/strict'
import test from 'node:test'
import { workflowStepDisplay } from './workflowStepDisplay.ts'

test('技能步骤只有在本轮仍在生成时显示进行中', () => {
  assert.equal(workflowStepDisplay('running', 'streaming', false).label, '进行中')
  assert.deepEqual(workflowStepDisplay('running', 'done', false), { state: 'ended', label: '已结束' })
  assert.equal(workflowStepDisplay('running', 'done', true).label, '等待选择')
  assert.equal(workflowStepDisplay('running', 'canceled', false).label, '已停止')
  assert.equal(workflowStepDisplay('running', 'error', false).label, '已中断')
  assert.equal(workflowStepDisplay('completed', 'done', false).label, '已完成')
})
