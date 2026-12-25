import type { AssistantTaskCheckpoint, StagedChangeKind } from '@shared/assistant-runtime'
import type { ProjectReadRange } from '../agent/tools/types'
import type { ProjectWorkspaceSnapshot } from './providers/shared'
import type { AssistantIntent } from './intent-routing'

const COLLECTIONS = [
  { kind: 'character', words: '人物卡|人设卡|角色卡|人物设定|角色设定|人设|人物|角色', key: 'characters', label: '人设卡' },
  { kind: 'worldview', words: '世界观卡|世界观条目|世界观设定|世界观', key: 'worldviewEntries', label: '世界观卡' },
  { kind: 'organization', words: '组织设定|势力设定|组织|势力', key: 'organizations', label: '组织' },
  { kind: 'chapter', words: '已写章节|章节正文|章节', key: 'chapters', label: '章节' },
  { kind: 'outline', words: '大纲节点|章节大纲', key: 'outlineItems', label: '大纲节点' },
  { kind: 'inspiration', words: '灵感卡|灵感条目', key: 'inspirationEntries', label: '灵感' },
  { kind: 'plot_thread', words: '剧情线索|伏笔', key: 'plotThreads', label: '剧情线索' }
] as const

type Target = { kind: StagedChangeKind; id: string; title: string }
export type BatchGoals = {
  reading?: Target[]
  writing?: { minimum: number; targets: Target[]; kind?: StagedChangeKind }
}

function collectionTargets(collection: typeof COLLECTIONS[number], workspace?: ProjectWorkspaceSnapshot): Target[] {
  return (workspace?.[collection.key] ?? []).map((row) => ({
    kind: collection.kind, id: row.id, title: collection.label + '【' + ('name' in row ? row.name : row.title) + '】'
  }))
}

const READABLE_COLLECTIONS = [COLLECTIONS[0], COLLECTIONS[1]] as const

/** Coverage checks should reflect the author's requested scope, not a model's guess. */
export function resolveRequestedBatchReading(message: string): Array<ProjectReadRange['kind']> {
  const clauses = message.replace(/「[^」]*」|『[^』]*』|“[^”]*”|"[^"]*"/g, '')
    .split(/[。！？，；,.!?;\r\n]+/)
    .map((clause) => clause.replace(/\s+/g, ''))
  const read = /通读|读完|完整(?:读取|读)|逐[一张条个](?:读取|读|阅读)|(?:读|过)一遍/
  const scope = /所有|全部|每一?[张条]|两类|都(?:读完|通读)|逐[一张条个]/
  const cover = clauses.filter((clause) => read.test(clause) &&
    (scope.test(clause) || /(?:通读|读完)(?:人设卡|人物卡|角色卡|世界观卡)(?:和|与|及|、|$)/.test(clause)) &&
    !/(?:无需|不用|不必|不需要|不要求|不要|(?:^|请|先)别|是否需要|已经|有没有|能否先只)/.test(clause))
  return READABLE_COLLECTIONS.filter(({ words }) => cover.some((clause) => new RegExp(words).test(clause)))
    .map(({ kind }) => kind)
}

function resolveReadTargets(kinds: Array<ProjectReadRange['kind']>, workspace?: ProjectWorkspaceSnapshot): Target[] | undefined {
  const targets = READABLE_COLLECTIONS.filter(({ kind }) => kinds.includes(kind))
    .flatMap((collection) => collectionTargets(collection, workspace))
  return targets.length ? targets : undefined
}

export function resolveRoutedBatchGoals(route: AssistantIntent, workspace?: ProjectWorkspaceSnapshot): BatchGoals {
  if (route.access === 'answer') return {}
  const reading = resolveReadTargets(route.readAll, workspace)
  const batch = route.access === 'chapter-write' || route.access === 'project-write' ? route.writeBatch : null
  if (!batch) return { reading }
  const permitted = COLLECTIONS.filter(({ kind }) => route.access === 'project-write' || kind === 'chapter')
  const targets = permitted.filter(({ kind }) => batch.all.includes(kind)).flatMap((collection) => collectionTargets(collection, workspace))
  const kind = permitted.find(({ kind }) => kind === batch.kind)?.kind
  const minimum = Math.max(batch.minimum ?? (batch.all.length ? 0 : 2), targets.length)
  return {
    reading,
    writing: minimum >= 2 ? { minimum, targets, kind } : undefined
  }
}

function countFromText(value: string): number {
  if (/^\d+$/.test(value)) return Number(value)
  const digits = '零一二三四五六七八九'
  if (/^[一二两三四五六七八九]$/.test(value)) return value === '两' ? 2 : digits.indexOf(value)
  const [tens, units] = value.split('十')
  return units === undefined ? 0 : 10 * (tens ? digits.indexOf(tens) : 1) + (units ? digits.indexOf(units) : 0)
}

export function resolveBatchGoals(message: string, workspace?: ProjectWorkspaceSnapshot): BatchGoals {
  const goal = message.replace(/\s+/g, '')
  const targetsFor = (collection: typeof COLLECTIONS[number]) => collectionTargets(collection, workspace)

  const action = /新增|创建|生成|录入|补充|补上|补齐|统一|调整|修改|更新|润色|改写|重写|替换|删除|移除/
  // 数量和批量标记应属于写入指令，不能从点评、要求篇幅或讲述背景的分句借用。
  const discussion = /点评|评析|评价|评论|看法|期待|读后感/
  const chapterRef = /第[零一二两三四五六七八九十百\d]+章/
  const chapterList = new RegExp('^(?:请)?(?:把|将)?' + chapterRef.source + '(?:(?:和|与|及|、)' + chapterRef.source + ')*$')
  const clauses = message.split(/[。，！？；,.!?;\r\n]+/).map((clause) => clause.replace(/\s+/g, ''))
  const writeClauses = clauses.map((clause) => {
    const edit = action.exec(clause)
    if (!edit || /^(?:过|了)/.test(clause.slice(edit.index + edit[0].length))) return false
    const review = discussion.exec(clause)
    return !review || (edit.index < review.index && !/^(?:生成|补充|补上)$/.test(edit[0]))
  })
  const writeGoal = clauses.filter((clause, index) => writeClauses[index] ||
    (chapterList.test(clause) && (writeClauses[index - 1] || writeClauses[index + 1]))).join('，')
  const all = (words: string) => {
    const match = new RegExp('(?:所有|全部|每一?[张条个章位])(?:的)?(?:' + words + ')').exec(writeGoal)
    return match !== null && !/^(?:中|里)/.test(writeGoal.slice(match.index + match[0].length))
  }
  const countMatches = writeGoal.matchAll(new RegExp(
    '(批量)?(' + action.source + ')(?:一下|为我)?(共计|总共|共|最近|前|后)?' +
    '(\\d+|[一二两三四五六七八九]?十[一二三四五六七八九]?|[一二两三四五六七八九])([张条个篇位章])', 'g'
  ))
  // 「479章」也可用于定位章节。编辑已有章节时，只有带数量提示才按阿拉伯数字计数。
  const countMatch = Array.from(countMatches).find(([, batch, verb, prefix, count, unit]) =>
    unit !== '章' || batch || prefix || !/^\d+$/.test(count) || /^(?:新增|创建|生成|录入)$/.test(verb)
  )
  const explicitCount = countMatch ? countFromText(countMatch[4]) : 0
  const countedObject = countMatch ? writeGoal.slice(countMatch.index + countMatch[0].length) : ''
  const countedKind = countMatch ? COLLECTIONS.find(({ words }) => new RegExp('^(?:' + words + ')').test(countedObject))?.kind : undefined
  const writes = writeGoal.length > 0 && !/只(?:给|要|讨论)|仅(?:讨论|给出建议)|不要(?:修改|暂存|写入)|(?:修改|调整|改写)建议/.test(goal)
  const wholeCollections = writes && !/新增|创建|生成|录入/.test(writeGoal) && !/根据|参照|参考|按.*(?:分析|检查)/.test(writeGoal)
    ? COLLECTIONS.filter(({ words }) => all(words)) : []
  const targets = wholeCollections.flatMap(targetsFor)
  const chapterRefs = new Set(writeGoal.match(new RegExp(chapterRef.source, 'g')))
  const batch = writes && (wholeCollections.length > 0 || explicitCount >= 2 || chapterRefs.size >= 2 || /批量|分别|逐[一条个张章]/.test(writeGoal))
  return {
    reading: resolveReadTargets(resolveRequestedBatchReading(message), workspace),
    writing: batch ? { targets, kind: countedKind, minimum: Math.max(explicitCount, chapterRefs.size, targets.length || 2) } : undefined
  }
}

export function missingBatchPlan(goal: BatchGoals['writing'], checkpoint: AssistantTaskCheckpoint): string | undefined {
  if (!goal) return undefined
  const missing = goal.targets.filter((target) => !checkpoint.steps.some((step) => step.kind === target.kind && step.entityId === target.id))
  if (missing.length) return '清单缺少 ' + missing.length + ' 个目标，请按真实 ID 登记：' + missing.slice(0, 12).map((target) => target.title + '（' + target.id + '）').join('、')
  const eligibleSteps = checkpoint.steps.filter((step) => !goal.kind || step.kind === goal.kind)
  const distinct = new Set(eligibleSteps.map((step) => JSON.stringify([step.kind, step.entityId ?? step.entityTitle])))
  if (distinct.size < goal.minimum) return '应先登记至少 ' + goal.minimum + ' 个不同目标，当前登记 ' + distinct.size + ' 个。'
  return undefined
}

export function omitUnverifiedReadClaims(text: string): string {
  const complete = /^\s*(?:[-*>#]+\s*)?(?:【通读核验】|(?:我|本轮)?已(?:经)?(?:(?:全部|完整)(?:通读|读完|读全|读取)|(?:通读|读完|读取)(?:了)?(?:全部|所有)|完整覆盖)|(?:全部|所有)(?:人物卡|人设卡|角色卡|世界观卡)?(?:均|都)?已(?:经)?(?:读完|通读))/
  return text.split(/(?<=[。！？!?])|(?=\n)|(?<=\n)/)
    .filter((sentence) => !complete.test(sentence))
    .join('').trim()
}

export class BatchReadCoverage {
  private readonly reads = new Map<string, { total: number; spans: Array<[number, number]> }>()
  private readonly targets: Target[]

  constructor(targets: Target[]) {
    this.targets = targets
  }

  record(range: ProjectReadRange): void {
    const key = range.kind + ':' + range.id
    const previous = this.reads.get(key)
    const spans = previous?.total === range.total ? previous.spans : []
    this.reads.set(key, { total: range.total, spans: [...spans, [range.start, range.end]] })
  }

  private unread(target: Target): string | undefined {
    const read = this.reads.get(target.kind + ':' + target.id)
    if (!read) return target.title + '（未读正文）'
    let end = 0
    for (const [start, nextEnd] of [...read.spans].sort((a, b) => a[0] - b[0])) {
      if (start > end) break
      end = Math.max(end, nextEnd)
    }
    if (end < read.total) return target.title + '（连续覆盖 ' + end + '/' + read.total + ' 字符）'
    return undefined
  }

  summary(): { complete: boolean; text: string } {
    const missing = this.targets.map((target) => this.unread(target)).filter(Boolean)
    const complete = missing.length === 0
    const details = missing.slice(0, 15).join('、') + (missing.length > 15 ? '等 ' + missing.length + ' 条' : '')
    return { complete, text: '【通读核验】已完整覆盖 ' + (this.targets.length - missing.length) + '/' + this.targets.length + ' 条。'
      + (complete ? '' : '仍有未读正文或缺段：' + details + '。') }
  }
}
