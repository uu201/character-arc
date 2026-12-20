import type { DatabaseSync } from 'node:sqlite'
import type { ToolHandler, ToolHandlerResult } from '../../agent/tools/types'
import { chapterHtmlToText } from '../../agent/tools/chapter-html-edit'
import { sliceTextWindow } from '../../agent/tools/text-window'

export type Args = Record<string, unknown>
export type Chapter = { id: string; title: string; summary: string; content: string; number: number }
export type NovelDeps = {
  projectId: string
  ensureDb: () => Promise<DatabaseSync>
  getDraft: (id: string) => { base: string; content: string } | undefined
  embed?: (terms: string[], signal: AbortSignal) => Promise<Float32Array[]>
  similarity?: (a: Float32Array, b: Float32Array) => number
}

export function bounded(value: unknown, fallback: number, max: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) ? Math.max(0, Math.min(value, max)) : fallback
}

export const rangeSchema = { type: 'array', items: { type: 'integer', minimum: 1 }, minItems: 2, maxItems: 2, description: '起止章序号，从 1 开始，含两端。' }
export const versionSchema = { type: 'string', enum: ['working', 'original', 'committed'] }
export const pageSchema = {
  result_offset: { type: 'integer', minimum: 0 }, max_results: { type: 'integer', minimum: 1, maximum: 20 },
  output_offset: { type: 'integer', minimum: 0, description: '本页过长时按 next_output_offset 续读，翻页后归零。' },
  output_limit: { type: 'integer', minimum: 1, maximum: 30000 }
}
export function page(args: Args) {
  return { offset: bounded(args.result_offset, 0, Number.MAX_SAFE_INTEGER), limit: Math.max(1, bounded(args.max_results, 10, 20)) }
}

export function report(args: Args, data: unknown, total?: number, count = 0, warnings: string[] = []): ToolHandlerResult {
  const { offset } = page(args)
  const raw = JSON.stringify(data)
  const w = sliceTextWindow(raw, { offset: args.output_offset, limit: args.output_limit })
  const sliced = w.truncated || w.offset !== 0
  return { content: JSON.stringify({
    success: true, ...(sliced ? { data_fragment: w.text } : { data }), warnings,
    pagination: { total, offset, next_output_offset: w.nextOffset,
      next_result_offset: !w.truncated && count && total != null && offset + count < total ? offset + count : undefined }
  }) }
}

export function failure(e: unknown): ToolHandlerResult {
  return { content: JSON.stringify({ success: false, error: e instanceof Error ? e.message : String(e) }), isError: true }
}

export function termsOf(args: Args): string[] {
  const values = [args.query, ...(Array.isArray(args.queries) ? args.queries : [])]
  const terms = [...new Set(values.filter((v): v is string => typeof v === 'string').map(s => s.trim().toLowerCase()).filter(Boolean))]
  if (!terms.length || terms.length > 8) throw new Error('请提供 1–8 个关键词或别名。')
  return terms
}

export function rangeOf(args: Args): [number, number] {
  const range = args.chapter_range
  if (range == null) return [1, Number.MAX_SAFE_INTEGER]
  if (!Array.isArray(range) || range.length !== 2 || !range.every(n => Number.isSafeInteger(n) && n >= 1) || range[1] < range[0]) {
    throw new Error('chapter_range 需要两个从 1 开始的递增章序号，含两端。')
  }
  return [range[0], range[1]]
}

type Hit = { entity_id: string; title: string; chapter: number; paragraph: number; offset: number; term: string; snippet: string }
type Indexed = { html: string; text: string; lower: string; paragraphs: number[]; positions: Map<string, number[]> }

// Per-turn cache. Validate against the current HTML on every read, including after an edit or a rollback.
export function makeNovelSearch(deps: NovelDeps) {
  const cache = new Map<string, Indexed>()
  function index(row: Chapter, version: unknown): Indexed {
    const draft = deps.getDraft(row.id)
    const html = (version === 'committed' ? undefined : version === 'original' ? draft?.base : draft?.content) ?? row.content
    const prior = cache.get(row.id)
    if (prior?.html === html) return prior
    const text = chapterHtmlToText(html)
    const paragraphs = [0]
    for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) paragraphs.push(i + 1)
    const entry = { html, text, lower: text.toLowerCase(), paragraphs, positions: new Map<string, number[]>() }
    cache.set(row.id, entry)
    return entry
  }
  function chapters(db: DatabaseSync, args: Args): Chapter[] {
    const [first, last] = rangeOf(args)
    return (db.prepare('SELECT id,title,summary,content FROM chapters WHERE project_id=? ORDER BY sort_order,rowid LIMIT ? OFFSET ?')
      .all(deps.projectId, last - first + 1, first - 1) as Omit<Chapter, 'number'>[])
      .map((row, i) => ({ ...row, number: first + i }))
  }
  function occurrences(rows: Chapter[], args: Args, terms: string[]) {
    const radius = bounded(args.context_chars, 120, 500)
    const { offset, limit } = page(args)
    const reverse = args.match_mode === 'last' || (args.match_mode !== 'first' && args.sort === 'reverse_chapter_order')
    const hits: Hit[] = []
    const counts: Record<string, number> = Object.create(null)
    let total = 0
    for (const row of reverse ? rows.slice().reverse() : rows) {
      const entry = index(row, args.version)
      const positions = terms.map(term => {
        let list = entry.positions.get(term)
        if (!list) {
          list = []
          for (let i = entry.lower.indexOf(term); i >= 0; i = entry.lower.indexOf(term, i + term.length)) list.push(i)
          if (entry.positions.size >= 16) entry.positions.clear()
          entry.positions.set(term, list)
        }
        return list
      })
      const count = positions.reduce((n, list) => n + list.length, 0)
      if (!count) continue
      counts[row.id] = count
      if (total + count > offset && hits.length < limit) {
        const ordered = positions.flatMap((list, j) => list.map(at => ({ at, term: terms[j] })))
          .sort((a,b) => reverse ? b.at - a.at : a.at - b.at)
        const start = Math.max(0, offset - total)
        for (const { at, term } of ordered.slice(start, start + limit - hits.length)) {
          let low = 0, high = entry.paragraphs.length
          while (low < high) {
            const mid = (low + high) >>> 1
            if (entry.paragraphs[mid] <= at) low = mid + 1
            else high = mid
          }
          hits.push({ entity_id: row.id, title: row.title, chapter: row.number, paragraph: low, offset: at, term,
            snippet: entry.text.slice(Math.max(0, at - radius), at + term.length + radius) })
        }
      }
      total += count
    }
    return { total, counts, hits }
  }

  async function semantic(db: DatabaseSync, rows: Chapter[], terms: string[], args: Args, signal: AbortSignal) {
    if (!deps.embed || !deps.similarity) throw new Error('当前模型未启用向量检索，请使用 exact。')
    const byId = new Map(rows.map(row => [row.id, row]))
    if (!rows.length || !db.prepare("SELECT 1 FROM story_embeddings WHERE project_id=? AND source_type='chapter_segment' LIMIT 1").get(deps.projectId)) {
      throw new Error('没有可用的章节向量索引，请使用 exact 或先补录索引。')
    }
    const vectors = await deps.embed(terms, signal)
    signal.throwIfAborted()
    const hits = []
    const normalized = new Map<string,string>()
    for (const segment of db.prepare("SELECT source_id,text_content,embedding FROM story_embeddings WHERE project_id=? AND source_type='chapter_segment' ORDER BY rowid").iterate(deps.projectId)) {
      const row = byId.get(String(segment.source_id))
      const bytes = segment.embedding
      if (!row || !(bytes instanceof Uint8Array) || bytes.length % 4) continue
      const stored = new Float32Array(Uint8Array.from(bytes).buffer)
      const score = Math.max(...vectors.filter(v => v.length === stored.length).map(v => deps.similarity!(v, stored)))
      if (!Number.isFinite(score)) continue
      const text = String(segment.text_content)
      if (!normalized.has(row.id)) normalized.set(row.id, index(row, args.version).text.replace(/\s/g, ''))
      if (!text.trim() || !normalized.get(row.id)!.includes(text.replace(/\s/g, ''))) continue
      hits.push({ entity_id: row.id, chapter: row.number, title: row.title, score, snippet: text })
    }
    if (!hits.length) throw new Error('没有可用且与当前正文匹配的向量片段，请使用 exact 或先补录索引。')
    hits.sort((a,b) => args.sort === 'chapter_order' ? a.chapter - b.chapter : args.sort === 'reverse_chapter_order' ? b.chapter - a.chapter : b.score - a.score)
    const { offset, limit } = page(args)
    const results = hits.slice(offset, offset + limit)
    return report(args, { results }, hits.length, results.length, ['仅覆盖已索引且仍与原文一致的片段，相似度不代表事实。'])
  }

  const search: ToolHandler = async (args, ctx) => {
    try {
      const terms = termsOf(args)
      const db = await deps.ensureDb()
      const rows = chapters(db, args)
      if (args.match_mode === 'semantic') return await semantic(db, rows, terms, args, ctx.signal)
      const single = args.match_mode === 'first' || args.match_mode === 'last'
      const { hits, counts, total } = occurrences(rows, single ? { ...args, result_offset: 0, max_results: 1 } : args, terms)
      // Compact coverage lets the model distinguish no match from a chapter never searched.
      const coverage = rows.length ? [rows[0].number, rows[rows.length - 1].number] : []
      const perChapter = rows.length <= 40 ? rows.map(row => counts[row.id] ?? 0) : undefined
      return report(args, { hits, occurrences: total, matched_chapters: Object.keys(counts).length,
        searched_chapter_range: coverage, counts_in_chapter_order: perChapter,
        counts: Object.fromEntries(hits.map(hit => [hit.entity_id, counts[hit.entity_id]])) }, single ? Math.min(total, 1) : total, hits.length)
    } catch (error) {
      ctx.signal?.throwIfAborted()
      return failure(error)
    }
  }
  return { chapters, index, occurrences, search }
}
