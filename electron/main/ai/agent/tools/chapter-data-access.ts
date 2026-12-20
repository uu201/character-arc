import { ensureWorkspaceDb } from '../../../workspace-store'
import { commitChapterEditInDb } from './chapter-commit'
import { stripHtmlTags } from './chapter-html-edit'
import { executeChapterEdit } from './chapter-edit-executor'
import type { ChapterEdit, ChapterHtmlEditResult } from './chapter-edit-core'

export type { ChapterEdit } from './chapter-edit-core'

export { textToHtmlParagraphs } from './chapter-html-edit'

export type ChapterData = {
  id: string
  projectId: string
  volumeId: string
  title: string
  summary: string
  status: string
  wordTarget: string
  content: string
  sortOrder: number
}

export type ChapterSummaryItem = {
  id: string
  title: string
  summary: string
  status: string
  wordCount: number
}

export type SearchResult = {
  entityType: string
  entityId: string
  type: string
  title: string
  content: string
}

function countChars(html: string): number {
  return stripHtmlTags(html).replace(/\s/g, '').length
}

function normalizeSearchScope(scope?: string[]): Set<string> | null {
  if (!scope?.length) {
    return null
  }
  return new Set(scope.map((item) => String(item).trim()).filter(Boolean))
}

const SEARCH_EXCERPT_CHARS = 1000

const SEARCH_SYNONYMS = [
  ['披风', '斗篷'], ['服饰', '衣着', '装束', '穿着'], ['外貌', '长相', '容貌'],
  ['别名', '化名', '别称'], ['兵器', '武器'], ['习俗', '风俗'], ['门规', '戒律']
]

function searchVariants(term: string): string[] {
  const variants = new Set<string>()
  for (const group of SEARCH_SYNONYMS) {
    for (const word of group) {
      if (!term.includes(word)) continue
      for (const synonym of group) {
        if (word !== synonym) variants.add(term.replaceAll(word, synonym))
      }
    }
  }
  return [...variants]
}

function matchesQuery(query: string, field: string): boolean {
  return field.toLowerCase().includes(query)
}

function buildSearchExcerpt(fields: string[], queries: string[]): string {
  const matchingField = fields.find((field) => queries.some((query) => matchesQuery(query, field)))
  const text = (matchingField || fields.find(Boolean) || '').trim()
  if (text.length <= SEARCH_EXCERPT_CHARS) return text

  const lower = text.toLowerCase()
  const hits = queries.map((query) => lower.indexOf(query)).filter((index) => index >= 0)
  const firstHit = hits.length ? Math.min(...hits) : 0
  const start = Math.min(text.length - SEARCH_EXCERPT_CHARS, Math.max(0, firstHit - 250))
  const end = start + SEARCH_EXCERPT_CHARS
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`
}

function normalizeNaturalRef(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[《》「」『』“”"']/g, '')
}

function parseOrdinalRef(value: string): number | null {
  const normalized = normalizeNaturalRef(value)
  const arabic = normalized.match(/^第?(\d+)章?$/)
  if (arabic) return Number(arabic[1])

  const digits: Record<string, number> = {
    零: 0,
    一: 1,
    二: 2,
    两: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    七: 7,
    八: 8,
    九: 9
  }
  const chinese = normalized.match(/^第?([零一二两三四五六七八九十百]+)章?$/)
  if (!chinese) return null
  const raw = chinese[1]
  if (raw === '十') return 10
  const tenIndex = raw.indexOf('十')
  if (tenIndex >= 0) {
    const before = raw.slice(0, tenIndex)
    const after = raw.slice(tenIndex + 1)
    const tens = before ? digits[before] ?? 0 : 1
    const ones = after ? digits[after] ?? 0 : 0
    return tens * 10 + ones
  }
  return digits[raw] ?? null
}

function readPublicReferenceWorkRows(db: Awaited<ReturnType<typeof ensureWorkspaceDb>>): Record<string, unknown>[] {
  return db.prepare('SELECT id, title, source, notes, file_name, analysis_json FROM reference_works ORDER BY created_at DESC, rowid DESC').all() as Record<string, unknown>[]
}

export async function readChapterFromDb(projectId: string, chapterId: string): Promise<ChapterData | null> {
  const db = await ensureWorkspaceDb()
  const row = db.prepare(
    'SELECT id, project_id, volume_id, title, summary, status, word_target, content, sort_order FROM chapters WHERE id = ? AND project_id = ?'
  ).get(chapterId, projectId) as Record<string, unknown> | undefined

  if (!row) return null

  return {
    id: String(row.id),
    projectId: String(row.project_id),
    volumeId: String(row.volume_id),
    title: String(row.title),
    summary: String(row.summary),
    status: String(row.status),
    wordTarget: String(row.word_target),
    content: String(row.content),
    sortOrder: Number(row.sort_order)
  }
}

export async function listProjectChapters(projectId: string): Promise<ChapterSummaryItem[]> {
  const db = await ensureWorkspaceDb()
  const rows = db.prepare(
    'SELECT id, title, summary, status, content FROM chapters WHERE project_id = ? ORDER BY sort_order'
  ).all(projectId) as Record<string, unknown>[]

  return rows.map((row) => ({
    id: String(row.id),
    title: String(row.title),
    summary: String(row.summary),
    status: String(row.status),
    wordCount: countChars(String(row.content))
  }))
}

/** 将章节 ID、标题、序号或“第一章”一类自然引用解析为当前项目的章节 ID。 */
export async function resolveProjectChapterId(projectId: string, ref: string): Promise<string> {
  const rawRef = ref.trim()
  if (!rawRef) return ''

  const direct = await readChapterFromDb(projectId, rawRef)
  if (direct) return direct.id

  const chapters = await listProjectChapters(projectId)
  const normalizedRef = normalizeNaturalRef(rawRef)
  const ordinal = parseOrdinalRef(rawRef)
  if (ordinal !== null && ordinal >= 1 && ordinal <= chapters.length) {
    return chapters[ordinal - 1].id
  }

  const exactTitle = chapters.find((chapter) => normalizeNaturalRef(chapter.title) === normalizedRef)
  if (exactTitle) return exactTitle.id

  const titleContains = chapters.filter((chapter) => normalizeNaturalRef(chapter.title).includes(normalizedRef))
  if (titleContains.length === 1) return titleContains[0].id

  if (!chapters.length) throw new Error('当前项目还没有章节。')
  const options = chapters
    .slice(0, 20)
    .map((chapter, index) => `${index + 1}. ${chapter.title}`)
    .join('\n')
  throw new Error(`无法定位章节“${rawRef}”。请根据章节列表自行选择最可能的目标，必要时再询问用户：\n${options}`)
}

export async function applyChapterEdit(
  projectId: string,
  chapterId: string,
  edit: ChapterEdit,
  signal?: AbortSignal
): Promise<{ versionId: string; preview: string }> {
  const computed = await computeChapterEdit(projectId, chapterId, edit, undefined, signal)
  signal?.throwIfAborted()
  const { versionId } = await commitChapterEdit(projectId, chapterId, computed.oldContent, computed.newContent, signal)
  return { versionId, preview: computed.preview }
}

export async function computeChapterEdit(
  projectId: string,
  chapterId: string,
  edit: ChapterEdit,
  overrideContent?: string,
  signal?: AbortSignal
): Promise<ChapterHtmlEditResult & { oldContent: string; chapterTitle: string }> {
  signal?.throwIfAborted()
  const db = await ensureWorkspaceDb()
  signal?.throwIfAborted()
  const row = db.prepare(
    'SELECT id, title, content FROM chapters WHERE id = ? AND project_id = ?'
  ).get(chapterId, projectId) as Record<string, unknown> | undefined
  if (!row) throw new Error(`Chapter not found: ${chapterId}`)

  const oldContent = overrideContent ?? String(row.content)
  const result = await executeChapterEdit(oldContent, edit, signal)
  signal?.throwIfAborted()
  return { oldContent, chapterTitle: String(row.title), ...result }
}

export async function commitChapterEdit(
  projectId: string,
  chapterId: string,
  oldContent: string,
  newContent: string,
  signal?: AbortSignal
): Promise<{ versionId: string }> {
  const db = await ensureWorkspaceDb()
  signal?.throwIfAborted()
  return commitChapterEditInDb(db, projectId, chapterId, oldContent, newContent)
}

export async function searchProjectData(
  projectId: string,
  query: string | readonly string[],
  scope?: string[],
  maxResults = 10,
  resultOffset = 0,
  chapterContent?: (id: string, html: string) => string
): Promise<{ results: SearchResult[]; total: number }> {
  const queries = [...new Set((typeof query === 'string' ? [query] : query)
    .map((term) => term.trim().toLowerCase()).filter(Boolean))]
  if (!queries.length || maxResults < 1) return { results: [], total: 0 }
  const queryVariants = queries.map(searchVariants)

  const db = await ensureWorkspaceDb()
  const scopeSet = normalizeSearchScope(scope)
  const shouldSearch = (name: string) => !scopeSet || scopeSet.has(name)
  const candidates: Array<{
    result: Omit<SearchResult, 'content'>
    evidence: string[]
    matchedQueries: string[]
    excerptQueries: string[]
    score: number
  }> = []

  const collect = (
    entityType: string,
    entityId: string,
    title: string,
    evidence: string[],
    metadata: string[] = [],
    ordinalQueries: string[] = []
  ): void => {
    const normalizedTitle = title.toLowerCase()
    const fields = [...evidence, ...metadata]
    const matches = queries.map((term, index) => {
      if (ordinalQueries.includes(term)) return 4
      if (normalizedTitle === term || metadata.some((field) => field.toLowerCase() === term)) return 3
      if (normalizedTitle.includes(term)) return 2
      if (fields.some((field) => matchesQuery(term, field))) return 1
      return queryVariants[index].some((variant) => fields.some((field) => matchesQuery(variant, field))) ? 0.5 : 0
    })
    const score = Math.max(...matches)
    if (score === 0) return
    candidates.push({
      result: { entityType, entityId, type: entityType, title },
      evidence,
      matchedQueries: queries.filter((_, index) => matches[index] > 0),
      excerptQueries: queries.flatMap((term, index) => matches[index] === 0.5 ? queryVariants[index] : matches[index] > 0 ? [term] : []),
      score
    })
  }

  if (shouldSearch('worldview')) {
    const rows = db.prepare('SELECT id, title, content FROM worldview_entries WHERE project_id = ?').all(projectId) as Record<string, unknown>[]
    for (const row of rows) {
      const id = String(row.id)
      const title = String(row.title)
      const content = String(row.content)
      collect('worldview', id, title, [content])
    }
  }

  if (shouldSearch('characters')) {
    const rows = db.prepare('SELECT id, name, role, description FROM characters WHERE project_id = ?').all(projectId) as Record<string, unknown>[]
    for (const row of rows) {
      const id = String(row.id)
      const name = String(row.name)
      const role = String(row.role ?? '')
      const description = String(row.description ?? '')
      collect('characters', id, role ? `${name} (${role})` : name, [description], [name, role])
    }
  }

  if (shouldSearch('organizations')) {
    const rows = db.prepare('SELECT id, name, type, description, motto FROM organizations WHERE project_id = ?').all(projectId) as Record<string, unknown>[]
    for (const row of rows) {
      const id = String(row.id)
      const name = String(row.name)
      const type = String(row.type ?? '')
      const description = String(row.description ?? '')
      const motto = String(row.motto ?? '')
      collect('organizations', id, type ? `${name} (${type})` : name, [description, motto], [name, type])
    }
  }

  if (shouldSearch('organization_memberships')) {
    const chars = db.prepare('SELECT id, name FROM characters WHERE project_id = ?').all(projectId) as Record<string, unknown>[]
    const orgs = db.prepare('SELECT id, name FROM organizations WHERE project_id = ?').all(projectId) as Record<string, unknown>[]
    const charMap = new Map(chars.map((item) => [String(item.id), String(item.name)]))
    const orgMap = new Map(orgs.map((item) => [String(item.id), String(item.name)]))
    const rows = db.prepare('SELECT id, character_id, organization_id, role, notes FROM organization_memberships WHERE project_id = ?').all(projectId) as Record<string, unknown>[]
    for (const row of rows) {
      const id = String(row.id)
      const character = charMap.get(String(row.character_id)) ?? String(row.character_id)
      const organization = orgMap.get(String(row.organization_id)) ?? String(row.organization_id)
      const role = String(row.role ?? '')
      const notes = String(row.notes ?? '')
      const title = `${character} -> ${organization}${role ? ` (${role})` : ''}`
      collect('organization_memberships', id, title, [notes], [character, organization, role])
    }
  }

  if (shouldSearch('relationships')) {
    const rows = db.prepare('SELECT id, from_character_id, to_character_id, type, description FROM character_relationships WHERE project_id = ?').all(projectId) as Record<string, unknown>[]
    for (const row of rows) {
      const id = String(row.id)
      const from = String(row.from_character_id)
      const to = String(row.to_character_id)
      const type = String(row.type ?? '')
      const description = String(row.description ?? '')
      const title = `${from} -> ${to}${type ? ` (${type})` : ''}`
      collect('relationships', id, title, [description], [type])
    }
  }

  if (shouldSearch('outline')) {
    const rows = db.prepare('SELECT id, title, summary, conflict FROM outline_items WHERE project_id = ? ORDER BY sort_order').all(projectId) as Record<string, unknown>[]
    const ordinalQueries = queries.map((term) => ({ term, ordinal: parseOrdinalRef(term) }))
    for (const [index, row] of rows.entries()) {
      const ordinal = index + 1
      const terms = ordinalQueries.filter((entry) => entry.ordinal === ordinal).map((entry) => entry.term)
      const title = String(row.title)
      const summary = String(row.summary ?? '')
      const conflict = String(row.conflict ?? '')
      collect('outline', String(row.id), terms.length ? `${ordinal}. ${title}` : title, [summary, conflict], [title], terms)
    }
  }

  if (shouldSearch('chapters')) {
    const rows = db.prepare('SELECT id, title, summary, content FROM chapters WHERE project_id = ?').all(projectId) as Record<string, unknown>[]
    for (const row of rows) {
      const id = String(row.id)
      const title = String(row.title)
      const summary = String(row.summary ?? '')
      const html = String(row.content ?? '')
      const content = stripHtmlTags(chapterContent?.(id, html) ?? html)
      collect('chapters', id, title, [summary, content])
    }
  }

  if (shouldSearch('knowledge')) {
    const rows = db.prepare('SELECT id, title, content, summary FROM knowledge_documents WHERE project_id = ?').all(projectId) as Record<string, unknown>[]
    for (const row of rows) {
      const id = String(row.id)
      const title = String(row.title)
      const summary = String(row.summary ?? '')
      const content = String(row.content ?? '')
      collect('knowledge', id, title, [summary, content])
    }
  }

  if (shouldSearch('deconstruction_library')) {
    const rows = db.prepare("SELECT id, title, content, summary, source_label FROM knowledge_documents WHERE project_id = '' OR project_id IS NULL").all() as Record<string, unknown>[]
    for (const row of rows) {
      const id = String(row.id)
      const title = String(row.title)
      const summary = String(row.summary ?? '')
      const content = String(row.content ?? '')
      const sourceLabel = String(row.source_label ?? '')
      collect('deconstruction_library', id, title, [summary, content], [sourceLabel])
    }
  }

  if (shouldSearch('available_deconstructions')) {
    const rows = readPublicReferenceWorkRows(db)
    for (const row of rows) {
      const id = String(row.id)
      const title = String(row.title)
      const source = String(row.source ?? '')
      const notes = String(row.notes ?? '')
      const fileName = String(row.file_name ?? '')
      const analysis = String(row.analysis_json ?? '')
      collect('available_deconstructions', id, title, [notes, analysis], [source, fileName])
    }
  }

  if (shouldSearch('reference_works')) {
    const rows = db.prepare('SELECT id, title, source, notes, file_name, analysis_json FROM reference_works').all() as Record<string, unknown>[]
    for (const row of rows) {
      const id = String(row.id)
      const title = String(row.title)
      const source = String(row.source ?? '')
      const notes = String(row.notes ?? '')
      const fileName = String(row.file_name ?? '')
      const analysis = String(row.analysis_json ?? '')
      collect('reference_works', id, title, [notes, analysis], [source, fileName])
    }
  }

  if (shouldSearch('inspiration')) {
    const rows = db.prepare('SELECT id, title, content, source FROM inspiration_entries WHERE project_id = ?').all(projectId) as Record<string, unknown>[]
    for (const row of rows) {
      const id = String(row.id)
      const title = String(row.title)
      const content = String(row.content ?? '')
      const source = String(row.source ?? '')
      collect('inspiration', id, title, [content], [source])
    }
  }

  if (shouldSearch('plot_threads')) {
    const rows = db.prepare('SELECT id, title, description FROM plot_threads WHERE project_id = ?').all(projectId) as Record<string, unknown>[]
    for (const row of rows) {
      const id = String(row.id)
      const title = String(row.title)
      const description = String(row.description ?? '')
      collect('plot_threads', id, title, [description])
    }
  }

  if (shouldSearch('workflow_documents')) {
    const rows = db.prepare('SELECT id, title, doc_key, content FROM workflow_documents WHERE project_id = ? ORDER BY sort_order').all(projectId) as Record<string, unknown>[]
    for (const row of rows) {
      const id = String(row.id)
      const title = String(row.title)
      const docKey = String(row.doc_key ?? '')
      const content = String(row.content ?? '')
      collect('workflow_documents', id, title, [content], [docKey])
    }
  }

  if (shouldSearch('project_constraints')) {
    const rows = db.prepare(`
      SELECT id, title, content, summary
      FROM knowledge_documents
      WHERE project_id = ? AND source_type = 'canon-fact' AND source_label = 'global-constraint'
      ORDER BY updated_at DESC
    `).all(projectId) as Record<string, unknown>[]
    for (const row of rows) {
      const id = String(row.id)
      const title = String(row.title)
      const summary = String(row.summary ?? '')
      const content = String(row.content ?? '')
      collect('project_constraints', id, title, [summary, content])
    }
  }

  candidates.sort((a, b) => b.score - a.score || b.matchedQueries.length - a.matchedQueries.length
    || a.result.entityType.localeCompare(b.result.entityType) || a.result.entityId.localeCompare(b.result.entityId))
  const selected = new Set<typeof candidates[number]>()
  for (const term of queries) {
    const best = candidates.find((candidate) => candidate.matchedQueries.includes(term))
    if (best) selected.add(best)
  }
  const ordered = [...selected, ...candidates.filter((candidate) => !selected.has(candidate))]
  const results = ordered.slice(resultOffset, resultOffset + maxResults).map(({ result, evidence, excerptQueries }) => ({
    ...result,
    content: buildSearchExcerpt(evidence, excerptQueries)
  }))
  return { results, total: candidates.length }
}
