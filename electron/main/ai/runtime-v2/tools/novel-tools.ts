import { diffRows } from '../../../../shared/text-diff'
import type { Tool } from '../../agent/tools/types'
import { chapterHtmlToText } from '../../agent/tools/chapter-html-edit'
import { resolveProjectChapterId } from '../../agent/tools/chapter-data-access'
import type { StagedChangesStore } from '../staged-changes-store'
import type { ChapterDraftOutcome } from './chapter-edit-draft'
import { analyzeImpact, checkContinuity, checkNames } from './novel-analysis'
import { makeNovelSearch, pageSchema, rangeSchema, versionSchema, report, failure, page, type Args, type NovelDeps } from './novel-search'
import type { DatabaseSync } from 'node:sqlite'

type Deps = NovelDeps & {
  sessionId: string
  turnId: string
  currentChapterId: string
  stagedStore: StagedChangesStore
  outcome: () => ChapterDraftOutcome
}
const terms = { query: { type: 'string' }, queries: { type: 'array', items: { type: 'string' }, maxItems: 8 } }
const chapter = { chapter_id: { type: 'string', description: '章节 ID、标题或自然章号，默认当前章。' } }
const range = { chapter_range: rangeSchema, version: versionSchema }

export function makeNovelTools(deps: Deps) {
  const index = makeNovelSearch(deps)
  const tools: Tool[] = []
  function define(name: string, description: string, properties: Args,
    run: (db: DatabaseSync, args: Args) => ReturnType<typeof report> | Promise<ReturnType<typeof report>>, required?: string[]) {
    tools.push({
      definition: { name, description, inputSchema: { type: 'object', properties: { ...properties, ...pageSchema }, required } },
      reuseResult: false,
      handler: async (args, ctx) => {
        try {
          const db = await deps.ensureDb()
          ctx.signal.throwIfAborted()
          return await run(db, args)
        } catch (e) {
          ctx.signal.throwIfAborted()
          return failure(e)
        }
      }
    })
  }
  async function target(db: DatabaseSync, ref: unknown) {
    const id = await resolveProjectChapterId(deps.projectId, String(ref || deps.currentChapterId || ''))
    const row = db.prepare('SELECT * FROM (SELECT id,title,summary,content,row_number() OVER (ORDER BY sort_order,rowid) AS number FROM chapters WHERE project_id=?) WHERE id=?')
      .get(deps.projectId, id) as ReturnType<typeof index.chapters>[number] | undefined
    if (!row) throw new Error('请用 list_chapters 指定当前项目中的章节。')
    return row
  }

  define('read_staged_changes', '复查本会话待审阅或已接受但未写回的变更，含本轮虚拟正文。默认仅本轮，session 范围可回查之前轮次。', {
    scope: { type: 'string', enum: ['turn','session'] }, change_id: { type: 'string' }, entity_id: { type: 'string' }
  }, (_, args) => {
    const stored = deps.stagedStore.list({
      status: ['pending','accepted'], turnIds: args.scope === 'session' ? undefined : [deps.turnId]
    }, deps.sessionId)
    const all = [...deps.outcome().proposals.map(p => ({ ...p, status: 'working' })), ...stored]
      .filter(p => (!args.change_id || p.id === args.change_id) && (!args.entity_id || p.entityId === args.entity_id))
    const { offset, limit } = page(args)
    const results = all.slice(offset, offset+limit).map(p => ({
      change_id: p.id, turn_id: p.turnId, entity_id: p.entityId, title: p.entityTitle, kind: p.kind,
      action: p.action, status: p.status, reason: p.reason, before: p.before, after: p.after
    }))
    return report(args, results, all.length, results.length)
  })

  define('read_chapter_range', '按自然章序批量读取章节，默认摘要，include_content=true 读正文。按 next_output_offset 读完当前页再翻页。', {
    ...range, include_content: { type: 'boolean' }
  }, (db, args) => {
    const rows = index.chapters(db, args)
    const { offset, limit } = page(args)
    const results = rows.slice(offset, offset+limit).map(row => ({
      chapter_id: row.id, chapter: row.number, title: row.title, summary: row.summary,
      content: args.include_content === true ? index.index(row, args.version).text : undefined
    }))
    return report(args, results, rows.length, results.length)
  }, ['chapter_range'])

  tools.push({
    definition: {
      name: 'trace_entity', description: '按章节和段落追踪人物、物品、地点、秘密、伏笔的正文证据，使用 query 或 queries 传名称与别名。归属和变化需结合语境判断。',
      inputSchema: { type: 'object', properties: { ...range, ...terms, ...pageSchema, context_chars: { type: 'integer' } } }
    },
    reuseResult: false, handler: (args, ctx) => index.search({ ...args, match_mode: 'all_occurrences', sort: 'chapter_order' }, ctx)
  })
  define('analyze_change_impact', '修改前按名称、别名或实体 ID 检查项目内文字与关联字段，按模块汇总候选影响，传 query 或 queries。', { ...terms, version: versionSchema },
    (db, args) => analyzeImpact(db, deps.projectId, index, args))
  define('check_continuity', '检查本章连续性，按风险列出规则提示和状态证据。需结合原文判断，不代表已确认冲突。', {
    ...chapter, version: versionSchema, characters: { type: 'array', items: { type: 'string' } },
    checks: { type: 'array', items: { type: 'string', enum: checkNames } }
  }, async (db, args) => {
    const row = await target(db, args.chapter_id)
    return checkContinuity(db, deps.projectId, row, index.index(row, args.version).text, args)
  })
  define('compare_chapters', '比较两个章节或同章两个版本。默认本章 original 对 working。version_id 来自 list_chapter_versions，优先于 version。', {
    ...chapter, other_chapter_id: { type: 'string' }, version: versionSchema, other_version: versionSchema,
    version_id: { type: 'string' }, other_version_id: { type: 'string' }
  }, async (db, args) => {
    const left = await target(db, args.chapter_id)
    const right = args.other_chapter_id ? await target(db, args.other_chapter_id) : left
    function text(row: typeof left, version: unknown, id: unknown) {
      if (!id) return index.index(row, version).text
      const saved = db.prepare('SELECT content FROM chapter_versions WHERE project_id=? AND chapter_id=? AND id=?')
        .get(deps.projectId, row.id, String(id))
      if (!saved) throw new Error('该章没有指定历史版本。')
      return chapterHtmlToText(String(saved.content))
    }
    const before = text(left, args.version ?? 'original', args.version_id)
    const after = text(right, args.other_version ?? 'working', args.other_version_id)
    const edits = diffRows(before,after).map((row, i) => ({ ...row, row: i+1 })).filter(r => r.type !== 'context')
    const { offset, limit } = page(args)
    const results = edits.slice(offset,offset+limit)
    return report(args, { from: left.id, to: right.id, length_delta: after.length - before.length, results }, edits.length, results.length)
  })
  define('get_writing_statistics', '按章统计非空白字符（含标点）、自然段、平均段长和引号内对白占比。默认全书，可限制章号。', range, (db,args) => {
    const stats = index.chapters(db,args).map(row => {
      const text = index.index(row, args.version).text
      const chars = text.replace(/\s/g,'').length
      const paragraphs = text.split('\n').filter(s => s.trim()).length
      const dialogue = [...text.matchAll(/“([^”\n]*)”|「([^」\n]*)」|"([^"\n]*)"/g)]
        .reduce((n,m) => n + (m[1] ?? m[2] ?? m[3]).replace(/\s/g,'').length, 0)
      return { chapter: row.number, chapter_id: row.id, title: row.title, chars, paragraphs,
        mean_paragraph: paragraphs ? Math.round(chars/paragraphs) : 0, dialogue_ratio: chars ? +(dialogue/chars).toFixed(3) : 0 }
    })
    const { offset, limit } = page(args)
    const results = stats.slice(offset, offset+limit)
    return report(args, { characters: stats.reduce((n,s) => n+s.chars, 0), chapters: stats.length, results }, stats.length, results.length)
  })
  return { tools, searchChapters: index.search }
}
