import { diffArrays } from 'diff'
import type { ArrayChange, Change } from 'diff'

// Share a budget across paragraph, sentence and character comparisons. A budget
// per paragraph would still block the event loop on a chapter with many edits.
const DIFF_BUDGET_MS = 30
type DiffBudget = { deadline: number }

function tryDiff<T>(before: T[], after: T[], budget: DiffBudget): ArrayChange<T>[] | undefined {
  if (Math.abs(before.length - after.length) > 256) return undefined
  const remaining = budget.deadline - performance.now()
  if (remaining <= 0) return undefined
  return diffArrays(before, after, { timeout: Math.min(5, remaining), maxEditLength: 256 })
}

// Match equal tokens in order using a longest increasing subsequence. Pairing
// occurrences also keeps repeated paragraphs, without a quadratic LCS table.
function matchingAnchors<T>(before: T[], after: T[]): Array<{ before: number; after: number }> {
  const positions = new Map<T, number[]>()
  after.forEach((token, index) => {
    const list = positions.get(token)
    if (list) list.push(index)
    else positions.set(token, [index])
  })
  const occurrences = new Map<T, number>()
  const candidates: Array<{ before: number; after: number; previous: number }> = []
  const tails: number[] = []
  before.forEach((token, index) => {
    const occurrence = occurrences.get(token) ?? 0
    occurrences.set(token, occurrence + 1)
    const target = positions.get(token)?.[occurrence]
    if (target === undefined) return
    let low = 0
    let high = tails.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (candidates[tails[middle]].after < target) low = middle + 1
      else high = middle
    }
    const candidate = candidates.push({ before: index, after: target, previous: low ? tails[low - 1] : -1 }) - 1
    tails[low] = candidate
  })
  const anchors: Array<{ before: number; after: number }> = []
  let cursor = tails.at(-1) ?? -1
  while (cursor >= 0) {
    anchors.push(candidates[cursor])
    cursor = candidates[cursor].previous
  }
  return anchors.reverse()
}

function boundedDiff<T>(before: T[], after: T[], budget: DiffBudget): ArrayChange<T>[] {
  const exact = tryDiff(before, after, budget)
  if (exact) return exact
  let prefix = 0
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++
  let suffix = 0
  while (
    suffix < before.length - prefix && suffix < after.length - prefix &&
    before[before.length - suffix - 1] === after[after.length - suffix - 1]
  ) suffix++

  const result: ArrayChange<T>[] = []
  const append = (value: T[], added = false, removed = false): void => {
    if (value.length) result.push({ value, count: value.length, added, removed })
  }
  append(before.slice(0, prefix))
  const oldMiddle = before.slice(prefix, before.length - suffix)
  const newMiddle = after.slice(prefix, after.length - suffix)
  if (!oldMiddle.length || !newMiddle.length) {
    append(oldMiddle, false, true)
    append(newMiddle, true)
  } else {
    let oldOffset = 0
    let newOffset = 0
    for (const anchor of matchingAnchors(oldMiddle, newMiddle)) {
      append(oldMiddle.slice(oldOffset, anchor.before), false, true)
      append(newMiddle.slice(newOffset, anchor.after), true)
      append([oldMiddle[anchor.before]])
      oldOffset = anchor.before + 1
      newOffset = anchor.after + 1
    }
    append(oldMiddle.slice(oldOffset), false, true)
    append(newMiddle.slice(newOffset), true)
  }
  append(before.slice(before.length - suffix))
  return result
}

function refineChanges(
  changes: ArrayChange<string>[],
  refine: (before: string, after: string) => ArrayChange<string>[]
): ArrayChange<string>[] {
  const result: ArrayChange<string>[] = []
  let before: string[] = []
  let after: string[] = []
  const flush = (): void => {
    if (before.length || after.length) {
      for (const change of refine(before.join(''), after.join(''))) result.push(change)
    }
    before = []
    after = []
  }
  for (const change of changes) {
    if (change.removed) {
      for (const value of change.value) before.push(value)
    } else if (change.added) {
      for (const value of change.value) after.push(value)
    } else {
      flush()
      result.push(change)
    }
  }
  flush()
  return result
}

export function diffText(before: string, after: string): Change[] {
  const budget = { deadline: performance.now() + DIFF_BUDGET_MS }
  // U+E000 is the block separator used by the HTML text index. Keep separators
  // in the tokens so that all offsets still refer to the exact original text.
  const paragraphs = (text: string): string[] => text.match(/[^\n\uE000]*[\n\uE000]|[^\n\uE000]+$/gu) ?? []
  const sentences = (text: string): string[] => text.match(/[^。！？.!?\n\uE000]*[。！？.!?\n\uE000]|[^。！？.!?\n\uE000]+$/gu) ?? []
  const paragraphChanges = boundedDiff(paragraphs(before), paragraphs(after), budget)
  const sentenceChanges = refineChanges(paragraphChanges, (oldText, newText) =>
    boundedDiff(sentences(oldText), sentences(newText), budget)
  )
  const characterChanges = refineChanges(sentenceChanges, (oldText, newText) =>
    boundedDiff(Array.from(oldText), Array.from(newText), budget)
  )
  const result: Change[] = []
  for (const change of characterChanges) {
    const value = change.value.join('')
    const count = Array.from(value).length
    const previous = result.at(-1)
    if (previous && previous.added === change.added && previous.removed === change.removed) {
      previous.value += value
      previous.count += count
    } else {
      result.push({ value, count, added: change.added, removed: change.removed })
    }
  }
  return result
}

export type TextDiffRow = { type: 'del' | 'add' | 'context'; line: string }

export function diffRows(before: string, after: string): TextDiffRow[] {
  const splitLines = (text: string): string[] => text.split(/\n+/).map((line) => line.trim()).filter(Boolean)
  const budget = { deadline: performance.now() + DIFF_BUDGET_MS }
  return boundedDiff(splitLines(before), splitLines(after), budget).flatMap((change) =>
    change.value.map((line) => ({
      type: change.added ? 'add' : change.removed ? 'del' : 'context',
      line
    }))
  )
}
