import {
  applyChapterHtmlSplice,
  chapterHtmlToText,
  replaceAllInHtml,
  resolveChapterBlockInsertion,
  resolveChapterInsertion,
  resolveChapterReplacement,
  textToHtmlParagraphs
} from './chapter-html-edit'
import type { ChapterHtmlSplice, ChapterRevisionMetadata } from './chapter-html-edit'

export type ChapterEdit = {
  operation: 'replace' | 'replace_all' | 'insert' | 'append'
  search?: string
  content: string
  position?: 'before' | 'after' | 'start' | 'end'
  revision?: ChapterRevisionMetadata
  trimSearchContext?: boolean
}

export type ChapterHtmlEditResult = {
  newContent: string
  splice: ChapterHtmlSplice | null
  preview: string
  beforeFragment: string
  afterFragment: string
}

/** Pure edit calculation, shared by direct edits, staged edits and the worker. */
export function computeChapterHtmlEdit(oldContent: string, edit: ChapterEdit): ChapterHtmlEditResult {
  let splice: ChapterHtmlSplice | null
  let preview: string
  if (edit.operation === 'append') {
    splice = resolveChapterBlockInsertion(oldContent, textToHtmlParagraphs(edit.content, edit.revision), 'end')
    preview = `Appended ${edit.content.length} chars`
  } else if (edit.operation === 'replace') {
    const search = edit.search?.trim()
    if (!search) throw new Error('replace requires search')
    splice = resolveChapterReplacement(oldContent, search, edit.content, edit.revision, edit.trimSearchContext)
    preview = `Replaced "${search.slice(0, 30)}..." -> "${edit.content.slice(0, 30)}..."`
  } else if (edit.operation === 'replace_all') {
    splice = { start: 0, end: oldContent.length, html: replaceAllInHtml(oldContent, edit.content, edit.revision) }
    preview = `Replaced entire chapter with ${edit.content.length} chars`
  } else if (edit.operation === 'insert') {
    if (!edit.search && edit.position !== 'start' && edit.position !== 'end') {
      throw new Error('insert requires search or start/end position')
    }
    if (edit.position === 'start' || edit.position === 'end') {
      splice = resolveChapterBlockInsertion(oldContent, textToHtmlParagraphs(edit.content, edit.revision), edit.position)
    } else {
      splice = resolveChapterInsertion(oldContent, edit.search!.trim(), edit.content, edit.position ?? 'after', edit.revision)
    }
    preview = `Inserted ${edit.content.length} chars`
  } else {
    throw new Error(`Unsupported operation: ${edit.operation}`)
  }
  if (splice && oldContent.slice(splice.start, splice.end) === splice.html) splice = null
  return {
    newContent: splice ? applyChapterHtmlSplice(oldContent, splice) : oldContent,
    splice,
    preview,
    beforeFragment: edit.operation === 'replace_all'
      ? chapterHtmlToText(oldContent)
      : edit.operation === 'replace' ? (edit.search?.trim() ?? '') : '',
    afterFragment: edit.content
  }
}
