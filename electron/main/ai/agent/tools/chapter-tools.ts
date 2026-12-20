import { randomUUID } from 'node:crypto'
import type { Tool } from './types'
import {
  applyChapterEdit,
  computeChapterEdit,
  listProjectChapters,
  readChapterFromDb,
  resolveProjectChapterId,
  searchProjectData
} from './chapter-data-access'
import { formatTextWindowNote, sliceTextWindow } from './text-window'

export type ChapterToolCallbacks = {
  currentChapterId: string
  useDiffReview?: boolean
  originalUserPrompt?: string
  blockVagueChapterEdit?: boolean
  onEditApplied?: (chapterId: string, editType: string, preview: string, versionId: string) => void
  onEditProposed?: (chapterId: string, proposalId: string, editType: string, preview: string, oldContent: string, newContent: string) => void
}

function searchContextQuote(text: string, queries: string[]): string {
  const limit = 240
  if (text.length <= limit) return text
  const lower = text.toLowerCase()
  const hits = queries.map((query) => lower.indexOf(query)).filter((index) => index >= 0)
  const hit = hits.length ? Math.min(...hits) : 0
  const start = Math.min(text.length - limit, Math.max(0, hit - 70))
  const end = start + limit
  return (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '')
}

export function createChapterTools(callbacks: ChapterToolCallbacks): Tool[] {
  const { currentChapterId, useDiffReview, originalUserPrompt = '', blockVagueChapterEdit, onEditApplied, onEditProposed } = callbacks
  const virtualContent = new Map<string, string>()

  function includesAnyText(text: string, keywords: string[]): boolean {
    return keywords.some((keyword) => text.includes(keyword))
  }

  function hasConcreteChapterEditDirection(prompt: string): boolean {
    const normalized = prompt.replace(/\s+/g, '')
    return includesAnyText(normalized, [
      '润色',
      '改写',
      '重写',
      '扩写',
      '续写',
      '精简',
      '压缩',
      '删除',
      '删掉',
      '删减',
      '拆长句',
      '拆句',
      '断句',
      '分段',
      '段落控',
      '段落控制',
      '调整段落',
      '调整节奏',
      '节奏',
      '开头',
      '开篇',
      '结尾',
      '对白',
      '对话',
      '描写',
      '心理',
      '动作',
      '氛围',
      '冲突',
      '悬念',
      '爽点',
      '疲软',
      '拖沓',
      '水分',
      '冗余',
      '机械',
      '模板感',
      '降低AI感',
      '降低ai感',
      '去AI味',
      '去ai味',
      '按建议改',
      '按你说的改',
      '应用修改',
      '写回正文'
    ])
  }

  function hasVagueChapterEditIntent(prompt: string): boolean {
    const normalized = prompt.replace(/\s+/g, '')
    const mentionsChapterTarget = (
      /第[零一二两三四五六七八九十百\d]+章/.test(normalized)
      || includesAnyText(normalized, ['当前章节', '章节正文', '章节内容', '小说正文', '正文内容'])
    )
    const asksToEdit = includesAnyText(normalized, ['修改', '改一下', '调整', '优化', '处理'])
    return mentionsChapterTarget && asksToEdit && !hasConcreteChapterEditDirection(normalized)
  }

  const readChapter: Tool = {
    definition: {
      name: 'read_chapter',
      description: 'Read a chapter in the current project. If chapter_id is omitted, read the currently active chapter. chapter_id may be an actual ID, a title, or a natural reference like "第一章", "第1章", or "1".',
      inputSchema: {
        type: 'object',
        properties: {
          chapter_id: {
            type: 'string',
            description: 'Optional chapter ID, title, ordinal, or natural chapter reference. Examples: "第一章", "第1章", "1", "序章". Omit to read the current chapter.'
          },
          include_content: {
            type: 'boolean',
            description: 'Whether to include full chapter content. Defaults to true.'
          },
          content_offset: {
            type: 'integer',
            description: 'Optional zero-based character offset for reading long chapter content in chunks. When a result includes Next content_offset, pass that value here to continue.'
          },
          content_limit: {
            type: 'integer',
            description: 'Optional character window size for chapter content. Defaults to 15000 and is capped at 30000.'
          }
        }
      }
    },
    handler: async (input, ctx) => {
      const rawChapterRef = String(input.chapter_id || currentChapterId).trim()
      if (!rawChapterRef) {
        return {
          content: '没有提供章节引用，也没有当前激活章节。请先用 list_chapters 查看项目章节，并自行判断用户说的是哪一章。',
          isError: true
        }
      }

      let chapterId = ''
      try {
        chapterId = await resolveProjectChapterId(ctx.projectId, rawChapterRef)
      } catch (error) {
        return { content: error instanceof Error ? error.message : String(error), isError: true }
      }

      const chapter = await readChapterFromDb(ctx.projectId, chapterId)
      if (!chapter) return { content: `Chapter not found: ${chapterId}`, isError: true }

      const includeContent = input.include_content !== false
      const plainContent = includeContent
        ? chapter.content
            .replace(/<[^>]*>/g, '')
            .replace(/&nbsp;/g, ' ')
            .replace(/&amp;/g, '&')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .trim()
        : null

      const lines = [
        `Title: ${chapter.title}`,
        `Status: ${chapter.status}`,
        `Word target: ${chapter.wordTarget}`,
        `Summary: ${chapter.summary || '(none)'}`
      ]

      if (plainContent !== null) {
        const window = sliceTextWindow(plainContent, {
          offset: input.content_offset,
          limit: input.content_limit,
          defaultLimit: 15000,
          maxLimit: 30000
        })
        lines.push(`\n${formatTextWindowNote(window)}\nContent:\n${window.text}`)
      }

      return { content: lines.join('\n') }
    }
  }

  const editChapter: Tool = {
    definition: {
      name: 'edit_chapter',
      description: 'Prepare or apply a chapter content edit. Supports replace, insert, and append. In diff review mode, this creates a pending review proposal and does not write to the chapter until the user approves it.',
      inputSchema: {
        type: 'object',
        properties: {
          operation: {
            type: 'string',
            enum: ['replace', 'replace_all', 'insert', 'append'],
            description: 'replace performs a local search-based replacement; replace_all explicitly replaces the whole chapter; insert/append add content.'
          },
          chapter_id: {
            type: 'string',
            description: 'Optional target chapter ID, title, ordinal, or natural chapter reference. Examples: "第一章", "第1章", "1", "序章". Omit to edit the active chapter.'
          },
          search: {
            type: 'string',
            description: 'Required for replace. Optional anchor text for insert.'
          },
          content: {
            type: 'string',
            description: 'New content to write.'
          },
          position: {
            type: 'string',
            enum: ['before', 'after', 'start', 'end'],
            description: 'Insert position.'
          }
        },
        required: ['operation', 'content']
      }
    },
    handler: async (input, ctx) => {
      if (blockVagueChapterEdit && hasVagueChapterEditIntent(originalUserPrompt)) {
        return {
          content: '用户当前只表达了想修改某一章，但没有说明修改目标、风格或问题点。不要生成章节写回提案；请先读取目标章节，给出简短诊断和可选修改方向，或追问用户想怎么改。'
        }
      }

      const rawChapterRef = String(input.chapter_id || currentChapterId).trim()
      if (!rawChapterRef) {
        return { content: '没有提供章节引用，也没有当前激活章节，所以无法修改正文。请先用 list_chapters 查看项目章节，并自行判断目标章节。', isError: true }
      }

      let targetChapterId = ''
      try {
        targetChapterId = await resolveProjectChapterId(ctx.projectId, rawChapterRef)
      } catch (error) {
        return { content: error instanceof Error ? error.message : String(error), isError: true }
      }

      const operation = String(input.operation) as 'replace' | 'replace_all' | 'insert' | 'append'
      const content = String(input.content || '')
      const search = input.search ? String(input.search) : undefined
      const position = input.position ? String(input.position) as 'before' | 'after' | 'start' | 'end' : undefined

      if (!content.trim()) {
        return { content: 'content cannot be empty.', isError: true }
      }
      if (operation === 'replace' && !search) {
        return { content: 'replace requires search.', isError: true }
      }

      try {
        if (useDiffReview && onEditProposed) {
          const computed = await computeChapterEdit(ctx.projectId, targetChapterId, {
            operation,
            search,
            content,
            position
          }, virtualContent.get(targetChapterId), ctx.signal)

          ctx.signal.throwIfAborted()

          virtualContent.set(targetChapterId, computed.newContent)

          const proposalId = randomUUID()
          onEditProposed(targetChapterId, proposalId, operation, computed.preview, computed.oldContent, computed.newContent)
          return {
            content: `已生成待审查的章节修改提案：${computed.preview}。正文尚未写回；只有用户在 Diff 审阅中确认写回后才会生效。请不要把这描述为已修复或已写入。`
          }
        }

        const result = await applyChapterEdit(ctx.projectId, targetChapterId, {
          operation,
          search,
          content,
          position
        }, ctx.signal)
        onEditApplied?.(targetChapterId, operation, result.preview, result.versionId)
        return { content: `Edit applied: ${result.preview}. Snapshot version saved: ${result.versionId}` }
      } catch (error) {
        return { content: error instanceof Error ? error.message : String(error), isError: true }
      }
    }
  }

  const searchProject: Tool = {
    definition: {
      name: 'search_project',
      description: 'Search project data across modules. Use queries for multiple related names or terms in one call, or query for one term. Returns ranked evidence excerpts around matches, with entity_type and entity_id for targeted reads if needed.',
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'One search term or exact phrase.'
          },
          queries: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            maxItems: 8,
            description: 'Up to eight distinct names, aliases or short search terms. Each term is matched independently.'
          },
          scope: {
            type: 'array',
            items: {
              type: 'string',
              enum: [
                'worldview',
                'characters',
                'organizations',
                'organization_memberships',
                'relationships',
                'outline',
                'available_deconstructions',
                'reference_works',
                'deconstruction_library',
                'knowledge',
                'chapters',
                'plot_threads',
                'inspiration',
                'workflow_documents',
                'project_constraints'
              ]
            },
            description: 'Optional scope filter.'
          },
          max_results: {
            type: 'integer',
            description: 'Results per page across all terms. Defaults to 10, capped at 20.'
          },
          result_offset: {
            type: 'integer',
            description: 'Zero-based result offset. Follow Next result_offset with the same terms, scope and page size. Reset output_offset when moving to a new result page.'
          },
          output_offset: {
            type: 'integer',
            description: 'Optional zero-based character offset for continuing a long search result. Reuse the same search parameters with Next output_offset.'
          },
          output_limit: {
            type: 'integer',
            description: 'Optional character window size for search output. Defaults to 12000 and is capped at 30000.'
          }
        }
      }
    },
    handler: async (input, ctx) => {
      const queries = [...new Set([
        input.query,
        ...(Array.isArray(input.queries) ? input.queries.slice(0, 8) : [])
      ].filter((term): term is string => typeof term === 'string')
        .map((term) => term.trim().toLowerCase()).filter(Boolean))].slice(0, 8)
      if (!queries.length) {
        return { content: 'Provide query or at least one search term in queries.', isError: true }
      }

      const scope = Array.isArray(input.scope) ? input.scope.map(String) : undefined
      const maxResults = typeof input.max_results === 'number' && Number.isFinite(input.max_results)
        ? Math.max(1, Math.min(20, Math.floor(input.max_results)))
        : 10

      const resultOffset = typeof input.result_offset === 'number' && Number.isSafeInteger(input.result_offset)
        ? Math.max(0, input.result_offset)
        : 0
      const { results, total } = await searchProjectData(ctx.projectId, queries, scope, maxResults, resultOffset)
      if (results.length === 0) {
        if (total > 0) return { content: `Result offset ${resultOffset} is past the end of ${total} matches.` }
        return { content: `No project data matched ${queries.map((term) => JSON.stringify(term)).join(', ')}.` }
      }

      const formatHit = (result: typeof results[number], index: number, snippet: string): string => [
        `${resultOffset + index + 1}. [${result.type}] ${result.title}`,
        `entity_type: ${result.entityType}`,
        `entity_id: ${result.entityId}`,
        `snippet: ${snippet}`
      ].join('\n')
      const formatted = results.map((result, index) => formatHit(result, index, result.content)).join('\n\n---\n\n')

      const output = `Found ${total} result(s). Showing ${resultOffset + 1}-${resultOffset + results.length}.\n\n${formatted}`
      const window = sliceTextWindow(output, {
        offset: input.output_offset,
        limit: input.output_limit,
        defaultLimit: 12000,
        maxLimit: 30000
      })
      const nextOffset = resultOffset + results.length
      const nextPage = window.end === window.total && nextOffset < total ? ` Next result_offset: ${nextOffset}.` : ''
      return {
        content: `${formatTextWindowNote(window, 'Search output', 'output_offset')}${nextPage}\n${window.text}`,
        // A paged response can cut through a hit. Only project whole results already sent to the model.
        contextExcerpt: window.offset === 0 && !window.truncated
          ? results.map((result, index) => formatHit(result, index, searchContextQuote(result.content, queries))).join('\n\n')
          : undefined
      }
    }
  }

  const listChapters: Tool = {
    definition: {
      name: 'list_chapters',
      description: 'List drafted chapters in the current project. This does not list outline-only future chapters; use read_project_data(entity_type="outline") for chapter outlines such as "第十三章".',
      inputSchema: {
        type: 'object',
        properties: {}
      }
    },
    handler: async (_input, ctx) => {
      const chapters = await listProjectChapters(ctx.projectId)
      if (chapters.length === 0) {
        return { content: 'No drafted chapters exist in the current project. If the user asks about planned chapters, read_project_data(entity_type="outline") instead.' }
      }

      const lines = chapters.map((chapter, index) =>
        `${index + 1}. [${chapter.id}] ${chapter.title} (${chapter.status}, ${chapter.wordCount} chars)${chapter.summary ? ` - ${chapter.summary}` : ''}`
      )
      return { content: `Total chapters: ${chapters.length}\n${lines.join('\n')}` }
    }
  }

  return [readChapter, editChapter, searchProject, listChapters]
}
