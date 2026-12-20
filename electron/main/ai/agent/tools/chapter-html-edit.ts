import { diffText } from '../../../../shared/text-diff'

export type ChapterRevisionMetadata = {
  id: string
  source: 'ai' | 'manual'
  color: string
  turnId?: string
  reason?: string
  createdAt: string
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function wrapChapterRevisionHtml(html: string, revision?: ChapterRevisionMetadata): string {
  if (!revision || !html) return html
  const attrs = [
    `data-arc-revision-id="${escapeAttribute(revision.id)}"`,
    `data-arc-revision-source="${revision.source}"`,
    `data-arc-revision-color="${escapeAttribute(revision.color)}"`,
    `data-arc-revision-created-at="${escapeAttribute(revision.createdAt)}"`
  ]
  if (revision.turnId) attrs.push(`data-arc-revision-turn-id="${escapeAttribute(revision.turnId)}"`)
  if (revision.reason) attrs.push(`data-arc-revision-reason="${escapeAttribute(revision.reason)}"`)
  return `<mark ${attrs.join(' ')} style="background-color: ${escapeAttribute(revision.color)}">${html}</mark>`
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

const BLOCK_SEPARATOR = '\uE000'
const BLOCK_TAGS = new Set([
  'p', 'div', 'li', 'blockquote', 'pre', 'section', 'article',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'tr'
])

type HtmlTextIndex = {
  value: string
  htmlStarts: number[]
  htmlEnds: number[]
}

function decodeHtmlEntity(entity: string): string | null {
  const named: Record<string, string> = {
    '&nbsp;': ' ',
    '&amp;': '&',
    '&lt;': '<',
    '&gt;': '>',
    '&quot;': '"',
    '&#39;': "'"
  }
  if (named[entity]) return named[entity]
  const decimal = entity.match(/^&#(\d+);$/)
  const hexadecimal = entity.match(/^&#x([0-9a-f]+);$/i)
  const codePoint = decimal
    ? Number.parseInt(decimal[1], 10)
    : hexadecimal ? Number.parseInt(hexadecimal[1], 16) : Number.NaN
  if (!Number.isFinite(codePoint)) return null
  try {
    return String.fromCodePoint(codePoint)
  } catch {
    return null
  }
}

function buildHtmlTextIndex(html: string, trackOffsets = true): HtmlTextIndex {
  let value = ''
  const htmlStarts: number[] = []
  const htmlEnds: number[] = []
  const append = (text: string, start: number, end: number): void => {
    value += text
    if (!trackOffsets) return
    for (let offset = 0; offset < text.length; offset += 1) {
      htmlStarts.push(start)
      htmlEnds.push(end)
    }
  }

  let i = 0
  while (i < html.length) {
    if (html[i] === '<') {
      const close = html.indexOf('>', i)
      if (close === -1) {
        append(html[i], i, i + 1)
        i += 1
        continue
      }
      const tag = html.slice(i + 1, close).trim()
      const tagName = tag.replace(/^\//, '').split(/[\s/>]/, 1)[0]?.toLowerCase() ?? ''
      if (tagName === 'br') {
        append('\n', i, close + 1)
      } else if (tag.startsWith('/') && BLOCK_TAGS.has(tagName) && value && !value.endsWith(BLOCK_SEPARATOR)) {
        append(BLOCK_SEPARATOR, i, close + 1)
      }
      i = close + 1
      continue
    }

    if (html[i] === '&') {
      const semi = html.indexOf(';', i)
      if (semi !== -1 && semi - i < 12) {
        const decoded = decodeHtmlEntity(html.slice(i, semi + 1))
        if (decoded !== null) {
          append(decoded, i, semi + 1)
          i = semi + 1
          continue
        }
      }
    }

    append(html[i], i, i + 1)
    i += 1
  }

  return { value, htmlStarts, htmlEnds }
}

/** Preserve paragraph boundaries in review text, using the same entity decoding as edits. */
export function chapterHtmlToText(html: string): string {
  return buildHtmlTextIndex(html, false).value.replaceAll(BLOCK_SEPARATOR, '\n').trim()
}

/** 按实际文字差异标记新内容；标签和段落边界不能放进 mark 内。 */
function markChapterTextChanges(html: string, originalText: string, revision?: ChapterRevisionMetadata): string {
  if (!revision) return html
  const index = buildHtmlTextIndex(html)
  const ranges: Array<{ start: number; end: number }> = []
  let offset = 0
  for (const change of diffText(originalText, index.value)) {
    if (change.removed) continue
    if (change.added) {
      for (let i = offset; i < offset + change.value.length; i += 1) {
        const start = index.htmlStarts[i]
        const end = index.htmlEnds[i]
        if (html[start] === '<') continue
        const previous = ranges[ranges.length - 1]
        if (previous && previous.end >= start) {
          previous.end = Math.max(previous.end, end)
        } else {
          ranges.push({ start, end })
        }
      }
    }
    offset += change.value.length
  }
  let result = ''
  let cursor = 0
  for (const range of ranges) {
    result += html.slice(cursor, range.start) + wrapChapterRevisionHtml(html.slice(range.start, range.end), revision)
    cursor = range.end
  }
  return result + html.slice(cursor)
}

export function stripHtmlTags(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .trim()
}

export function textToHtmlParagraphs(text: string, revision?: ChapterRevisionMetadata): string {
  return text
    .split(/\n{2,}|\n/)
    .filter(Boolean)
    .map((paragraph) => `<p>${wrapChapterRevisionHtml(escapeHtml(paragraph.trim()), revision)}</p>`)
    .join('')
}

function textToInlineHtml(text: string, revision?: ChapterRevisionMetadata): string {
  const html = text
    .trim()
    .split(/\n+/)
    .map((line) => escapeHtml(line.trim()))
    .join('<br>')
  return wrapChapterRevisionHtml(html, revision)
}

function buildWhitespaceInsensitiveIndex(text: string): { value: string; indexMap: number[] } {
  let value = ''
  const indexMap: number[] = []
  for (let i = 0; i < text.length; i += 1) {
    if (/\s/.test(text[i])) continue
    value += text[i]
    indexMap.push(i)
  }
  return { value, indexMap }
}

type PlainTextRangeResult = { start: number; end: number } | 'ambiguous' | null

export type ChapterHtmlSplice = { start: number; end: number; html: string }

export function applyChapterHtmlSplice(html: string, splice: ChapterHtmlSplice): string {
  return html.slice(0, splice.start) + splice.html + html.slice(splice.end)
}

type RevisionMarkBoundary = {
  openStart: number
  openEnd: number
  closeStart: number
  closeEnd: number
}

function findRevisionMarkBoundaries(html: string, start: number, end: number): {
  left?: RevisionMarkBoundary
  right?: RevisionMarkBoundary
} {
  const boundaries: { left?: RevisionMarkBoundary; right?: RevisionMarkBoundary } = {}
  const stack: Array<{ start: number; end: number; revision: boolean }> = []
  const tags = /<\/?mark\b[^>]*>/gi
  let match: RegExpExecArray | null
  while ((match = tags.exec(html))) {
    const tag = match[0]
    if (!tag.startsWith('</')) {
      stack.push({
        start: match.index,
        end: tags.lastIndex,
        revision: /\bdata-arc-revision-id\s*=/.test(tag)
      })
      continue
    }
    const open = stack.pop()
    if (!open?.revision) continue
    const boundary = {
      openStart: open.start,
      openEnd: open.end,
      closeStart: match.index,
      closeEnd: tags.lastIndex
    }
    if (open.end <= start && start < match.index) boundaries.left = boundary
    if (open.end < end && end <= match.index) boundaries.right = boundary
  }
  return boundaries
}

function findUniqueStart(text: string, target: string): number | 'ambiguous' | null {
  const start = text.indexOf(target)
  if (start === -1) return null
  return text.indexOf(target, start + 1) === -1 ? start : 'ambiguous'
}

function findPlainTextRange(plain: string, search: string): PlainTextRangeResult {
  const target = search.trim()
  if (!target) return null

  const exactStart = findUniqueStart(plain, target)
  if (exactStart === 'ambiguous') return 'ambiguous'
  if (exactStart !== null) {
    return { start: exactStart, end: exactStart + target.length }
  }

  const compactTarget = target.replace(/\s+/g, '')
  if (!compactTarget) return null

  const compactPlain = buildWhitespaceInsensitiveIndex(plain)
  const compactStart = findUniqueStart(compactPlain.value, compactTarget)
  if (compactStart === 'ambiguous') return 'ambiguous'
  if (compactStart === null) return null

  const compactEnd = compactStart + compactTarget.length - 1
  return {
    start: compactPlain.indexMap[compactStart],
    end: compactPlain.indexMap[compactEnd] + 1
  }
}

export function resolveChapterReplacement(
  html: string,
  search: string,
  replacement: string,
  revision?: ChapterRevisionMetadata,
  trimSearchContext = false
): ChapterHtmlSplice | null {
  const index = buildHtmlTextIndex(html)
  const range = findPlainTextRange(index.value, search)
  if (range === 'ambiguous') {
    throw new Error(`Ambiguous target text: "${search.slice(0, 50)}..."`)
  }
  if (!range) {
    throw new Error(`Could not find target text: "${search.slice(0, 50)}..."`)
  }
  let originalText = index.value.slice(range.start, range.end)
  let inlineHtml = textToInlineHtml(replacement)
  const replacementIndex = buildHtmlTextIndex(inlineHtml)
  if (revision && originalText === replacementIndex.value) return null
  if (trimSearchContext) {
    const oldChars = Array.from(originalText)
    const newChars = Array.from(replacementIndex.value)
    let head = 0
    let tail = 0
    while (head < oldChars.length && oldChars[head] === newChars[head]) head++
    while (tail < oldChars.length - head && tail < newChars.length - head &&
      oldChars[oldChars.length - tail - 1] === newChars[newChars.length - tail - 1]) tail++
    // Pure insertion needs one unchanged character as its positioning anchor.
    if (head + tail === oldChars.length) {
      if (head > 0) head--
      else if (tail > 0) tail--
    }
    const prefixLength = oldChars.slice(0, head).join('').length
    const suffixLength = tail ? oldChars.slice(-tail).join('').length : 0
    range.start += prefixLength
    range.end -= suffixLength
    originalText = index.value.slice(range.start, range.end)
    const newEnd = replacementIndex.value.length - suffixLength
    inlineHtml = prefixLength === newEnd ? '' : inlineHtml.slice(
      replacementIndex.htmlStarts[prefixLength], replacementIndex.htmlEnds[newEnd - 1]
    )
  }
  const htmlStart = index.htmlStarts[range.start]
  const htmlEnd = index.htmlEnds[range.end - 1]
  const replacementHtml = markChapterTextChanges(inlineHtml, originalText, revision)
  const { left, right } = findRevisionMarkBoundaries(html, htmlStart, htmlEnd)
  if (left && left === right) {
    return {
      start: left.openStart,
      end: left.closeEnd,
      html: html.slice(left.openEnd, htmlStart) + replacementHtml + html.slice(htmlEnd, left.closeStart)
    }
  }
  const before = left && left.openEnd < htmlStart ? html.slice(left.openStart, htmlStart) + '</mark>' : ''
  const after = right && htmlEnd < right.closeStart
    ? html.slice(right.openStart, right.openEnd) + html.slice(htmlEnd, right.closeEnd)
    : ''
  return { start: left?.openStart ?? htmlStart, end: right?.closeEnd ?? htmlEnd, html: before + replacementHtml + after }
}

export function replaceInHtml(
  html: string,
  search: string,
  replacement: string,
  revision?: ChapterRevisionMetadata
): string {
  const splice = resolveChapterReplacement(html, search, replacement, revision)
  return splice ? applyChapterHtmlSplice(html, splice) : html
}

/** 整章替换：显式操作才会调用，不依赖原文定位，输出标准段落 HTML。 */
export function replaceAllInHtml(
  html: string,
  replacement: string,
  revision?: ChapterRevisionMetadata
): string {
  return markChapterTextChanges(textToHtmlParagraphs(replacement), buildHtmlTextIndex(html).value, revision)
}

export function resolveChapterInsertion(
  html: string,
  search: string,
  insertion: string,
  position: 'before' | 'after',
  revision?: ChapterRevisionMetadata
): ChapterHtmlSplice {
  const index = buildHtmlTextIndex(html)
  const range = findPlainTextRange(index.value, search)
  if (range === 'ambiguous') {
    throw new Error(`Ambiguous anchor text: "${search.slice(0, 50)}..."`)
  }
  if (!range) {
    throw new Error(`Could not find anchor text: "${search.slice(0, 50)}..."`)
  }
  const start = index.htmlStarts[range.start]
  const end = index.htmlEnds[range.end - 1]
  const anchor = html.slice(start, end)
  const insertionHtml = textToInlineHtml(insertion, revision)
  return {
    start,
    end,
    html: position === 'before' ? `${insertionHtml}<br>${anchor}` : `${anchor}<br>${insertionHtml}`
  }
}

export function insertInHtml(
  html: string,
  search: string,
  insertion: string,
  position: 'before' | 'after',
  revision?: ChapterRevisionMetadata
): string {
  return applyChapterHtmlSplice(html, resolveChapterInsertion(html, search, insertion, position, revision))
}

export function joinChapterBlocks(current: string, addition: string, position: 'start' | 'end'): string {
  return applyChapterHtmlSplice(current, resolveChapterBlockInsertion(current, addition, position))
}

export function resolveChapterBlockInsertion(
  current: string,
  addition: string,
  position: 'start' | 'end'
): ChapterHtmlSplice {
  if (!stripHtmlTags(current)) return { start: 0, end: current.length, html: addition }
  const offset = position === 'start' ? 0 : current.length
  return { start: offset, end: offset, html: addition }
}
