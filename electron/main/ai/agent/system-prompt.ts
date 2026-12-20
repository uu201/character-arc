import type { SkillDefinition } from '../skills/types'
import type { SkillUseMode, SkillExecutionReceiptItem } from '@shared/assistant-runtime'
import { isSkillUseRequested } from '../skills/selection-priority'

/** 从同一份选择结果生成模型指令和执行回执，避免将推荐项计为已使用。 */
export function buildAgentSkillPlan(
  skills: SkillDefinition[], mode: SkillUseMode, userPrompt: string, canLoad: boolean, requiredId?: string
): { prompt: string; items: SkillExecutionReceiptItem[] } {
  if (mode === 'off') return { prompt: '本轮已关闭技能。', items: [] }
  const injected: SkillDefinition[] = []
  const candidates: SkillDefinition[] = []
  const items: SkillExecutionReceiptItem[] = []
  for (const skill of skills) {
    const inject = mode === 'only' || skill.manifest.required || skill.id === requiredId || isSkillUseRequested(skill, userPrompt)
    if (!inject && !canLoad) continue
    if (inject) injected.push(skill)
    else candidates.push(skill)
    items.push({ id: skill.id, name: skill.name, state: inject ? 'injected' : 'candidate' })
  }
  const sections: string[] = []
  if (mode === 'only') {
    sections.push(injected.length
      ? '本轮仅使用下列已注入的技能，不得混用其他技能。'
      : '指定的技能均不可用。请向用户说明情况，不要自行替换技能或声称已执行。')
  } else if (canLoad) {
    sections.push('自动模式下，候选仅为推荐。按需用 skill_list 查找已启用且兼容的技能。对未注入的技能，先用 skill_load 读取完整流程，尊重用户明确排除的技能。')
  }
  if (injected.length) {
    sections.push('## 本轮生效的技能（正文已完整注入，请遵循其流程，使用下列 skill_id）')
    for (const skill of injected) {
      const body = skill.content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim()
      sections.push(`### ${skill.name}（skill_id: ${skill.id}）\n${body}`)
    }
  }
  if (candidates.length) sections.push(buildSkillIndex(candidates))
  return { prompt: sections.join('\n\n'), items }
}

/**
 * 把候选 skills 编排成"渐进式披露"的 skill index 写进 system prompt。
 * 模型只看到 id + 简短描述；要看主体得调 skill_load 工具——这是 Claude Code 的 skill 协议。
 */
export function buildSkillIndex(skills: SkillDefinition[]): string {
  if (!skills.length) return ''

  const entries = skills.map((skill) => {
    const desc = (skill.description || '').replace(/\s+/g, ' ').trim().slice(0, 240)
    const files = skill.referenceFiles ?? []
    if (!files.length) return `- ${skill.id}：${desc}`
    const fileList = files.slice(0, 20).map((f) => `    - ${f}`).join('\n')
    const more = files.length > 20 ? `\n    - …（共 ${files.length} 个文件，调用 skill_glob 查看完整列表）` : ''
    return `- ${skill.id}：${desc}\n  references:\n${fileList}${more}`
  })

  return [
    '',
    '## 当前任务候选 SKILLS（按需加载，不要一次性全部加载）',
    '',
    '以下只是当前任务自动匹配到的候选 skill 索引，不是完整 skill 清单；用户询问现有/全部/启用 skills 时请调用 `skill_list`。',
    '自动模式下候选只是推荐。如候选不适用，可用 `skill_list` 查找其他已启用且兼容的 skill，再加载最相关的一项；尊重用户本轮明确排除的技能。不要为了使用技能而加载无关项。',
    '每个候选 skill 列出了它的 references/ 文件清单。',
    '执行某项技能前，先用 `skill_load` 读取完整 SKILL.md 流程，再按其中要求用 `skill_read_reference` 读取相关参考文件；',
    '想列其他子目录用 `skill_glob`。',
    '不相关的文件不要加载，避免浪费上下文。',
    '',
    ...entries
  ].join('\n')
}

/**
 * 在 system prompt 末尾追加 agent 行为规则——告诉模型：
 * 1) 在调用工具前先思考是否真的需要；
 * 2) 工具失败时要看 error 信息再决定下一步；
 * 3) 最终输出必须满足任务的原始格式约束（JSON / 正文等）。
 */
export function buildAgentBehaviorRules(): string {
  return [
    '',
    '## Agent 行为约束',
    '',
    '- 任务要求读取、保存或修改时，必须实际调用对应工具并检查结果。其他情况按需调用。',
    '- 工具失败（tool_result 带 error）时，先读 error 文本判断是参数错误还是环境问题，再决定是否重试或换路线。',
    '- 不要连续重复调用同一个工具+同一组参数；如果同一个 tool 已经返回过结果，直接用之前的结果。',
    '- **完成工具调用后必须输出文本回复**：即使工具返回空数据或错误，也要基于已有信息给用户一个明确的文字回复，不要只调用工具就结束。',
    '- 最终回复的格式必须严格满足任务的原始要求（如要求返回 JSON 就只输出 JSON，不要包裹 markdown fence）。'
  ].join('\n')
}
