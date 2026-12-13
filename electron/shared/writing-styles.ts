// 写作风格预设类型定义：
// - id: 预设唯一标识
// - label: 显示名称
// - description: 风格描述说明
// - prompt: 注入到 AI 提示词中的风格指令
export type WritingStylePreset = {
  id: string
  label: string
  description: string
  prompt: string
}

export const NO_WRITING_STYLE = 'none'
export const CUSTOM_WRITING_STYLE = 'custom'
const LEGACY_DEFAULT_PRESET = 'cinematic-cool'
const PRESET_GUIDANCE = '风格预设只指导本轮需要创作的文本。以用户本轮要求和项目补充风格要求为先，沿用已确立的叙事视角、人物口吻和故事事实。根据场景需要选用下列写法，并灵活安排句长和节奏。'

// 六种内置写作风格预设，覆盖科幻、抒情、悬疑、网文、校园、现实等常见题材需求
// 每种风格包含详细的 prompt 指令，用于指导 AI 的写作风格输出
export const writingStylePresets: WritingStylePreset[] = [
  {
    id: 'cinematic-cool',
    label: '冷峻电影感',
    description: '用动作和精准的场景细节表现紧张感，留出情绪余地。',
    prompt:
      '从视角人物能看见、听见和触及的细节组织画面。动作和反应写清楚，用停顿、距离或手上正在做的事传达没说出口的情绪。只选与当前动作或判断有关的感官细节，保持小说叙述的连贯。'
  },
  {
    id: 'lyrical-poetic',
    label: '诗性抒情',
    description: '让人物的感官经验和联想随情绪变化，适合细腻的内心场景。',
    prompt:
      '从人物当下的感官经验或记忆中选取贴切的意象，让他对同一事物的感受随情绪变化。给有分量的动作或转念留出一点余韵，保留事件发生的顺序和因果。比喻用在直叙难以表达的地方，密度随段落起伏。'
  },
  {
    id: 'suspense-pressure',
    label: '悬疑压迫感',
    description: '用可察觉的异常和逐步揭示的线索推进紧张感。',
    prompt:
      '在需要制造悬念时，先让人物察觉一个具体的异常，再通过已有线索改变他的判断或下一步行动。按当前视角控制信息揭示的时机，让读者有依据形成自己的猜测。人物已经掌握的关键信息应清楚交代。'
  },
  {
    id: 'fast-paced-webnovel',
    label: '爽文推进',
    description: '让目标、选择和后果清晰可见，适合反击、竞争和成长情节。',
    prompt:
      '尽早让读者看清人物此刻想达成什么、眼前有什么阻力。用人物的决定、行动和实际后果推动情节，关键反击或突破应兑现前文铺垫。结果落地后，交代它改变了什么，并保留情节原有的代价。'
  },
  {
    id: 'youthful-light',
    label: '轻快少年感',
    description: '用有来有回的对话和动作写出年轻角色之间的关系。',
    prompt:
      '让角色根据彼此的关系、熟悉程度和当下心情接话，保留他们各自的用词和节奏。说笑可以来自误会、抢话或熟人之间的默契，分量随场景变化。遇到认真或难堪的时刻，给角色留出停顿和真实反应。'
  },
  {
    id: 'realist-restraint',
    label: '克制现实向',
    description: '从日常选择、现实限制和细微反应写人物处境。',
    prompt:
      '用平实、准确的语言写人物如何在时间、金钱、工作或人情等切身限制下做选择。选取与人物处境有关的日常细节，用行动、话说到一半的停顿或改变主意表现心理变化。对需要说清的念头，保持人物自己的判断和措辞。'
  }
]

export function normalizeWritingStylePresetId(value?: string | null): string {
  const presetId = typeof value === 'string' ? value.trim() : ''
  if (presetId === NO_WRITING_STYLE || presetId === CUSTOM_WRITING_STYLE) return presetId
  return writingStylePresets.find((preset) => preset.id === presetId)?.id ?? LEGACY_DEFAULT_PRESET
}

export function buildProjectWritingStyleContext(project?: {
  writingStylePresetId?: string
  writingStylePrompt?: string
} | null): { label: string; prompt: string } {
  if (!project) return { label: '', prompt: '' }

  const presetId = normalizeWritingStylePresetId(project.writingStylePresetId)
  if (presetId === NO_WRITING_STYLE) return { label: '', prompt: '' }

  const customPrompt = project.writingStylePrompt?.trim() || ''
  if (presetId === CUSTOM_WRITING_STYLE) {
    return { label: customPrompt ? '自定义' : '', prompt: customPrompt }
  }

  const preset = writingStylePresets.find((item) => item.id === presetId)
  if (!preset) return { label: '', prompt: customPrompt }

  return {
    label: preset.label,
    prompt: [PRESET_GUIDANCE, preset.prompt, customPrompt && '项目补充风格要求\n' + customPrompt]
      .filter(Boolean)
      .join('\n')
  }
}
