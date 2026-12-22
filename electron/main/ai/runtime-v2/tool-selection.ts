import type { Tool } from '../agent/tools/types'

export function canArchiveAudit(surface: string, requested: boolean): boolean {
  return requested && (surface === 'global-page' || surface === 'global-panel')
}

const followUp = /继续|接着|上次|上述|方案|按你|按这个|工作流|skill|计划|顺便/i
const write = /写回|保存|录入|创建|新建|新增|删除|恢复|回滚|替换|更新|调整|修改|生成|整理成|补充|修复|修正|添加|改成|改为|改名|编辑|命名|同步|重写|归档|完善|优化|设为|建立|设计|构思|写入|合并|移除|清空|写一|改动|批改|暂存(?!区|记录|内容|结果|提案|变更)/
const prose = /润色|续写|扩写|改写|缩写|精简|压缩|去AI味/i
const nonProse = /设定|大纲|角色卡|人物卡|世界观|分卷|知识库|关系|灵感|简介|线索|组织|约束|状态库|创作记忆|标题|章名|章节名|摘要|元数据|章节顺序|所属卷|章节状态/
const query = /查询|查找|搜索|检索|逐处|列出|查看|看看|读[取完]|通读|统计|比较|对比|追踪|追溯|检查|分析|核对|梳理|找出|有哪些|哪里|谁是|为什么|什么时候|多少|是否|几次|几处|只读|只看|仅分析|能否查|是谁|几章|在哪|有无/
const explicitReadOnly = /只读(?!取)|仅分析|仅查询|只分析|只检查|只(?:给|提)建议|不要(?:执行)?(?:修改|改动|变更|暂存)|不做修改/
const stateWrite = /世界状态库?|角色状态|状态快照|stage_story_state/
const namedTool = /\b(?:read|search|list|stage|trace|compare|get|analyze|check)_[a-z_]+\b/g

export type ToolSelection = (name: string) => boolean
const all: ToolSelection = () => true

/** This is a relevance filter. The surface allowlist always runs independently. */
export function planTaskTools(message: string, hint?: string): ToolSelection {
  const text = message.trim()
  if (hint?.match(/:(ingest|correct|audit|continue)$/)) return all
  if (/^(你好|您好|谢谢|早上好|hello|hi)[呀啊哦！!。~～\s]*$/i.test(text)) return () => false

  const named = new Set(text.match(namedTool) ?? [])
  const action = text.replace(/(?:不要|无需|不必|禁止|不做|不作|不进行|不)(?:直接|实际|执行)?(?:修改|改动|变更|暂存|写回|保存|创建|新增|删除|调整|编辑|替换)(?:世界观卡|人物卡|角色卡)?/g, '')
  // 已经发生的剧情调整可以是点评背景，例如「我调整了开头，请点评」。
  const reviewAction = action.replace(/(?:调整|修改|更新|润色|改写|重写)(?:过|了)/g, '')
  const reviewOnly = /点评|评析/.test(text) && !write.test(reviewAction) && !prose.test(reviewAction)
    && ![...named].some((name) => name.startsWith('stage_'))
  if (!reviewOnly && followUp.test(text)) return all
  const readOnly = reviewOnly || (explicitReadOnly.test(text) && !/暂存(?!区|记录|内容|结果|提案|变更)/.test(action))
  if (readOnly) for (const name of named) if (name.startsWith('stage_')) named.delete(name)
  const state = !readOnly && stateWrite.test(action) && (write.test(action) || named.has('stage_story_state') || named.has('stage_story_state_delete'))
  const replaceText = /章|正文|选区|选中/.test(action) && /替换|改为|改成|重写|改写|修改正文/.test(action)
  const edit = !readOnly && (prose.test(action) || named.has('stage_chapter_edit') || replaceText)
  // Keep unrelated writes, compound operations and ambiguous follow-ups fully capable.
  if (state && (edit || /大纲|章节正文|人物卡|角色卡|知识文档|创作记忆|世界观卡|组织|分卷|灵感|项目资料|人物关系卡/.test(action))) return all
  if (edit && (nonProse.test(action) || /删除|保存|恢复|录入|同步|新建|新增/.test(action))) return all
  if (!state && !edit && !readOnly && (write.test(action) || !query.test(text) && !named.size && !/不要写回/.test(text))) return all
  if (!state && !edit && [...named].some(n => n.startsWith('stage_'))) return all

  const use = new Set<string>(named)
  const exactSearch = /逐处|命中|每一处|全文搜索/.test(text) && !/追踪|追溯|流转|影响|矛盾|角色|设定/.test(text)
  const statistics = /占比|字数|段落数|篇幅|长度|对白|对话|写作数据/.test(text) || (/统计/.test(text) && !exactSearch)
  const continuity = /连续|逻辑|矛盾|伏笔|漏洞|一致性|冲突|检查剧情|审计|穿帮/.test(text)
  const impact = /影响|关联|涉及|波及/.test(text)
  const trace = /追|出现|轨迹|流转|去向|首次|最后|时间线|梳理/.test(text)
  const historical = /世界状态|角色状态|快照|历史状态|已知信息|知道什么|持有|伤势|截至|当时/.test(text)
  const chapters = /章|正文|原文|全文|全书|整本|段落|上下文/.test(text)
  const lookup = /搜索|查询|检索|查找|逐处|找出|命中|原文|遗漏|别名/.test(text)
  const review = /暂存|待审阅|提案|工作稿/.test(text)
  const compare = /对比|比较|版本|差异/.test(text)
  const general = !(statistics || historical || continuity || trace || impact || lookup || review || compare || state || edit)
  if (statistics) use.add('get_writing_statistics')
  if (continuity || (edit && !replaceText)) use.add('check_continuity')
  if (impact) use.add('analyze_change_impact')
  if ((trace && !exactSearch) || continuity) use.add('trace_entity')
  if (historical || state || continuity || (edit && !replaceText) || general || (trace && !exactSearch) || nonProse.test(action)) use.add('read_story_state')
  if (lookup || trace || general || impact || continuity || edit || nonProse.test(action)) use.add('search_project')
  if (general || continuity || impact || nonProse.test(action) || (edit && !replaceText) || (!exactSearch && (trace || lookup || historical))) use.add('read_project_data')
  if ((!state && (chapters || general || lookup || edit || continuity || compare || trace || statistics)) || /正文|读取第|通读/.test(text)) {
    use.add('list_chapters')
    use.add('read_chapter')
    use.add('read_chapter_range')
  }
  if (/分卷|大纲/.test(text)) use.add('list_outline_volumes')
  if (review || edit || state) use.add('read_staged_changes')
  if (edit || compare) use.add('compare_chapters')
  if (/版本|历史|回滚/.test(text) && (compare || edit)) use.add('list_chapter_versions')
  if (edit) use.add('stage_chapter_edit')
  if (edit && /续写|扩写/.test(text)) use.add('stage_chapter_create')
  if (state) {
    use.add('stage_story_state')
    use.add('search_project')
    use.add('read_project_data')
    if (/删除|移除|清空/.test(action)) use.add('stage_story_state_delete')
  }
  return name => use.has(name) || name.startsWith('skill_')
}

export function selectTaskTools(tools: Tool[], message: string, hint?: string): Tool[] {
  const selected = planTaskTools(message, hint)
  return tools.filter(t => selected(t.definition.name))
}
