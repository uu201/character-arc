import { diffArrays } from 'diff'
import type { StagedChange } from '@shared/assistant-runtime'

const HTML_TAG = /<!--[\s\S]*?-->|<(\/?)([a-z][\w:-]*)(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi
const VOID_TAGS = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '))
const NESTED_BLOCK = /<(?:p|div|h[1-6]|li|pre|blockquote|td|th)\b/i
const GENERATED_PARAGRAPH = /^<p><mark\b[^>]*\bdata-arc-revision-source="ai"[^>]*>[^<]*<\/mark><\/p>$/

type HtmlBlock = { start: number; html: string; opening: string }

/** Keep top-level editor blocks together, including their inline formatting. */
function chapterBlocks(html: string): HtmlBlock[] | null {
  const blocks: HtmlBlock[] = []
  const stack: string[] = []
  let offset = 0
  let opening = ''
  for (const match of html.matchAll(HTML_TAG)) {
    const [tag, closing, name] = match
    const start = match.index
    const end = start + tag.length
    if (stack.length === 0 && !closing) {
      if (html.slice(offset, start).trim()) blocks.push({ start: offset, html: html.slice(offset, start), opening: '' })
      offset = start
      opening = tag
    }
    if (name) {
      const element = name.toLowerCase()
      if (closing) {
        if (stack.pop() !== element) return null
      } else if (!VOID_TAGS.has(element) && !tag.endsWith('/>')) {
        stack.push(element)
      }
    }
    if (!stack.length) {
      blocks.push({ start: offset, html: html.slice(offset, end), opening })
      offset = end
    }
  }
  if (stack.length) return null
  if (html.slice(offset).trim()) blocks.push({ start: offset, html: html.slice(offset), opening: '' })
  return blocks
}

function htmlTokens(html: string): string[] {
  return html.match(/<!--[^]*?-->|<(?:[^"'<>]|"[^"]*"|'[^']*')*>|&(?:#\d+|#x[\da-f]+|[a-z]\w*);|[\s\S]/giu) ?? []
}

/** Locate changes within the corresponding block, with a bounded inline diff. */
function relocateWithinBlock(base: string, current: string, start: number, end: number): number | null {
  if (base === current) return start
  const oldTokens = htmlTokens(base)
  const newTokens = htmlTokens(current)
  const locate = (context: string, oldOffset: number, newOffset: number): number | null => {
    const oldEnd = oldOffset + context.length
    if (!context || start < oldOffset || end > oldEnd) return null
    if (start === end && (start === oldOffset || end === oldEnd)) return null
    if (base.indexOf(context) !== oldOffset || base.lastIndexOf(context) !== oldOffset ||
      current.indexOf(context) !== newOffset || current.lastIndexOf(context) !== newOffset) return null
    return newOffset + start - oldOffset
  }
  let head = 0
  while (head < oldTokens.length && oldTokens[head] === newTokens[head]) head++
  const prefix = locate(oldTokens.slice(0, head).join(''), 0, 0)
  if (prefix !== null) return prefix
  let tail = 0
  while (tail < oldTokens.length - head && tail < newTokens.length - head &&
    oldTokens[oldTokens.length - tail - 1] === newTokens[newTokens.length - tail - 1]) tail++
  if (tail) {
    const suffix = oldTokens.slice(-tail).join('')
    const offset = locate(suffix, base.length - suffix.length, current.length - suffix.length)
    if (offset !== null) return offset
  }
  let oldOffset = 0
  let newOffset = 0
  for (const part of diffArrays(oldTokens, newTokens, { timeout: 20, maxEditLength: 512 }) ?? []) {
    const context = part.value.join('')
    if (!part.added && !part.removed && oldOffset < start && end < oldOffset + context.length &&
      /[^<>\s]/u.test(base.slice(oldOffset, start)) && /[^<>\s]/u.test(base.slice(end, oldOffset + context.length))) {
      const offset = locate(context, oldOffset, newOffset)
      if (offset !== null) return offset
    }
    if (!part.added) oldOffset += context.length
    if (!part.removed) newOffset += context.length
  }
  return null
}

function correspondingBlock(original: HtmlBlock[], current: HtmlBlock[], index: number): HtmlBlock | undefined {
  const target = original[index]
  if (original.length === current.length) {
    const candidate = current[index]
    if (candidate.html === target.html || !current.some((block) => block.html === target.html)) return candidate
    return undefined
  }

  // Align a shifted block only inside an unchanged run connected to a chapter edge.
  // If the same block occurs twice, its identity cannot be recovered from its text.
  const currentCounts = new Map<string, number>()
  for (const block of current) currentCounts.set(block.html, (currentCounts.get(block.html) ?? 0) + 1)
  if (original.filter((block) => block.html === target.html).length !== 1 ||
      currentCounts.get(target.html) !== 1) return undefined
  const shift = current.length - original.length
  if (shift > 0 && current[index]?.html === target.html &&
    current.slice(original.length).every((block) => GENERATED_PARAGRAPH.test(block.html))) return current[index]
  if (shift > 0 && current[index + shift]?.html === target.html &&
    current.slice(0, shift).every((block) => GENERATED_PARAGRAPH.test(block.html))) return current[index + shift]

  const hasNeighbor = (blocks: HtmlBlock[]) => blocks.some((block) =>
    block.html !== target.html && currentCounts.get(block.html) === 1)
  const prefix = original.slice(0, index + 1)
  if (hasNeighbor(prefix) && prefix.every((block, position) => block.html === current[position]?.html)) {
    return current[index]
  }
  const suffix = original.slice(index)
  if (hasNeighbor(suffix) && suffix.every((block, position) => block.html === current[index + shift + position]?.html)) {
    return current[index + shift]
  }
  return undefined
}

/** Apply only the reviewed fragment. An altered or ambiguous target is a conflict. */
export function applyChapterProposal(current: string, proposal: NonNullable<StagedChange['chapterHtml']>): string | null {
  const { old: base, new: replacement, range } = proposal
  if (!range) return current === base ? replacement : null
  const { start, end } = range
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > base.length) {
    return null
  }
  const replace = (offset: number): string =>
    current.slice(0, offset) + replacement + current.slice(offset + end - start)
  if (current === base) return replace(start)
  if (start === end && start === 0 && base.length > 0) return replace(0)
  if (start === end && end === base.length && base.length > 0) return replace(current.length)

  const original = chapterBlocks(base)
  const updated = chapterBlocks(current)
  if (!original || !updated) return null
  const index = original.findIndex((block) =>
    block.start <= start && start < block.start + block.html.length && end <= block.start + block.html.length)
  if (index < 0) return null
  const block = original[index]
  const candidate = correspondingBlock(original, updated, index)
  if (!candidate || block.opening !== candidate.opening) return null
  if (block.html !== candidate.html && (
    NESTED_BLOCK.test(block.html.slice(block.opening.length)) ||
    NESTED_BLOCK.test(candidate.html.slice(candidate.opening.length))
  )) return null
  const offset = relocateWithinBlock(block.html, candidate.html, start - block.start, end - block.start)
  return offset === null ? null : replace(candidate.start + offset)
}
