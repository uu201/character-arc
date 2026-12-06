import { chapterHtmlToText } from '../../agent/tools/chapter-html-edit'
import type { ChapterHtmlSplice } from '../../agent/tools/chapter-html-edit'
import type { StageChangeInput } from '../staged-changes-store'

type EditGroup = {
  id: string
  reasons: string[]
  start: number
  end: number
  draftStart: number
  draftEnd: number
}
export type ChapterDraftTarget = Pick<StageChangeInput, 'sessionId' | 'turnId' | 'entityId' | 'entityTitle'>
export type ChapterProposalInput = StageChangeInput & { id: string }
export type ChapterDraftOutcome = {
  proposals: ChapterProposalInput[]
  unchanged: ChapterDraftTarget[]
}

export class ChapterEditDraft {
  private readonly base: string
  readonly target: ChapterDraftTarget
  private groups: EditGroup[] = []
  content: string

  constructor(base: string, target: ChapterDraftTarget) {
    this.base = base
    this.target = target
    this.content = base
  }

  apply(splice: ChapterHtmlSplice, content: string, id: string, reason: string): void {
    const { start, end } = splice
    const shift = splice.html.length - (end - start)
    const before: EditGroup[] = []
    const after: EditGroup[] = []
    const overlapping: EditGroup[] = []
    for (const group of this.groups) {
      // Two nonempty edits can meet at a boundary. An insertion at a shared
      // boundary belongs with the existing edit so its ordering stays intact.
      const touches = start === end || group.draftStart === group.draftEnd
      if (group.draftEnd < start || (!touches && group.draftEnd === start)) {
        before.push(group)
      } else if (group.draftStart > end || (!touches && group.draftStart === end)) {
        after.push({ ...group, draftStart: group.draftStart + shift, draftEnd: group.draftEnd + shift })
      } else {
        overlapping.push(group)
      }
    }
    const previous = before.at(-1)
    const first = overlapping[0]
    const last = overlapping.at(-1)
    const precedingEnd = last ?? previous
    const baseStart = start + (previous ? previous.end - previous.draftEnd : 0)
    const baseEnd = end + (precedingEnd ? precedingEnd.end - precedingEnd.draftEnd : 0)
    this.groups = [...before, {
      id: first?.id ?? id,
      reasons: [...new Set([...overlapping.flatMap((group) => group.reasons), reason])],
      start: first && first.draftStart <= start ? first.start : baseStart,
      end: last && last.draftEnd >= end ? last.end : baseEnd,
      draftStart: Math.min(start, first?.draftStart ?? start),
      draftEnd: Math.max(end, last?.draftEnd ?? end) + shift
    }, ...after]
    this.content = content
  }

  proposals(): ChapterProposalInput[] {
    return this.groups.flatMap((group) => {
      const old = this.base.slice(group.start, group.end)
      const next = this.content.slice(group.draftStart, group.draftEnd)
      const before = chapterHtmlToText(old)
      const after = chapterHtmlToText(next)
      if (old === next || before === after) return []
      return [{
        ...this.target,
        id: group.id,
        kind: 'chapter',
        action: 'update',
        reason: group.reasons.join('；'),
        before,
        after,
        chapterHtml: { old: this.base, new: next, range: { start: group.start, end: group.end } }
      }]
    })
  }
}
