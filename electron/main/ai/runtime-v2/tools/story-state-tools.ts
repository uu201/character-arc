import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Tool } from '../../agent/tools/types'
import type { StagedChangesStore } from '../staged-changes-store'
import {
  asOfRows, prepareStateChange, stateFields, STORY_STATE_ENTITIES, isStoryStateEntityType, listStoryStateRecords, readStoryStateRecords,
  renderStoryStateRecords, storyStateRecordTitle
} from '../../../story-state-management'

export interface StoryStateToolsDeps {
  sessionId: string
  turnId: string
  projectId: string
  stagedStore: StagedChangesStore
  ensureDb: () => Promise<DatabaseSync>
}

const ENTITY_TYPE_SCHEMA = {
  type: 'string', enum: Object.keys(STORY_STATE_ENTITIES),
  description: '世界状态类别：character_state=角色状态；foreshadowing=伏笔；relationship=角色关系；timeline=时间线；world_rule=世界规则；countdown_clock=倒计时。'
}

function readString(input: Record<string, unknown>, key: string): string {
  return typeof input[key] === 'string' ? input[key].trim() : ''
}

function readInteger(value: unknown, fallback: number, min: number, max: number): number {
  const number = Number(value ?? fallback)
  return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.trunc(number))) : fallback
}

export function makeStoryStateTools(deps: StoryStateToolsDeps): Tool[] {
  return [{
    definition: {
      name: 'read_story_state',
      description: '读取项目知识库中的世界状态库。与 plot_threads 剧情线索和 relationships 人物关系卡不同。省略 entity_type 查看分类数量；指定类别分页列出条目和 match_id；指定 match_id 精读。包含已回收/废弃伏笔和已结束倒计时。',
      inputSchema: {
        type: 'object', properties: {
          entity_type: ENTITY_TYPE_SCHEMA,
          match_id: { type: 'string', description: '本工具返回的精确目标 ID。角色状态使用角色 ID（包含全部历史状态），其他类别使用数据库记录 ID。' },
          as_of_chapters: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'integer', minimum: 1 }, description: '比较同一角色多个章末快照时一次传入，需 character_id 或 match_id。' },
          as_of_chapter: { type: 'integer', minimum: 1, description: '截至第几章（含），需同时指定 entity_type。角色按最近快照，伏笔按有日期的事件还原，关系仅有最近记录，倒计时不支持。' },
          character_id: { type: 'string', description: '角色状态的 match_id 别名。' },
          offset: { type: 'integer', description: '分页偏移，默认 0。' },
          limit: { type: 'integer', description: '每页条数，默认 10，最多 30。' }
        }
      }
    },
    handler: async (input) => {
      const type = readString(input, 'entity_type')
      const id = readString(input, 'match_id') || (type === 'character_state' ? readString(input, 'character_id') : '')
      if ((type && !isStoryStateEntityType(type)) || (id && !type)) {
        return { content: '请提供有效的 entity_type；match_id 必须与类别一起使用。', isError: true }
      }
      const db = await deps.ensureDb()
      if (input.as_of_chapters != null) {
        const chapters = input.as_of_chapters
        if (type !== 'character_state' || !id || !Array.isArray(chapters) || chapters.length < 1 || chapters.length > 8 ||
          chapters.some(n => !Number.isSafeInteger(n) || n < 1) || input.as_of_chapter != null) {
          return { content: '比较快照需要 character_state、角色 ID 和 1 至 8 个正整数章号，不能同时指定 as_of_chapter。', isError: true }
        }
        const snapshots = [...new Set<number>(chapters)].map(n => {
          const rows = asOfRows(db, deps.projectId, type, n, id)
          return '截至第' + n + '章末\n' + (rows.length ? renderStoryStateRecords(rows) : '无可用快照')
        })
        return { content: snapshots.join('\n\n') }
      }
      if (input.as_of_chapter != null) {
        try {
          if (!isStoryStateEntityType(type)) throw new Error('历史查询请指定 entity_type。')
          const rows = asOfRows(db, deps.projectId, type, Number(input.as_of_chapter), id)
          const offset = readInteger(input.offset, 0, 0, Number.MAX_SAFE_INTEGER)
          const limit = readInteger(input.limit, 10, 1, 30)
          const page = rows.slice(offset, offset + limit)
          const next = offset + page.length
          return { content: ['截至第' + input.as_of_chapter + '章，共 ' + rows.length + ' 条。仅含有时间依据的记录，未收录不代表未发生。关系不保留历史版本，伏笔按埋设、线索与回收推算。',
            ...page.map(r => 'match_id=' + r[STORY_STATE_ENTITIES[type].key] + '\n' + renderStoryStateRecords([r])),
            next < rows.length ? 'Next offset: ' + next : ''].join('\n') }
        } catch (e) { return { content: String(e), isError: true } }
      }
      if (!isStoryStateEntityType(type)) {
        const lines = Object.entries(STORY_STATE_ENTITIES).map(([key, config]) => {
          const count = db.prepare(`SELECT COUNT(DISTINCT ${config.key}) AS total FROM ${config.table} WHERE project_id = ?`)
            .get(deps.projectId) as { total: number }
          return `${config.label}（entity_type=${key}）：${count.total}`
        })
        return { content: `项目知识库 / 世界状态库\n${lines.join('\n')}\n请指定 entity_type 读取目标类别。删除用 stage_story_state_delete，不要用 stage_plot_thread 或 stage_relationship。` }
      }
      if (id) {
        const rows = readStoryStateRecords(db, deps.projectId, type, id)
        return rows.length
          ? { content: `类别：${STORY_STATE_ENTITIES[type].label}\nmatch_id=${id}\n${renderStoryStateRecords(rows)}` }
          : { content: '当前项目中没有该世界状态条目。', isError: true }
      }
      const offset = readInteger(input.offset, 0, 0, Number.MAX_SAFE_INTEGER)
      const limit = readInteger(input.limit, 10, 1, 30)
      const { rows, total } = listStoryStateRecords(db, deps.projectId, type, offset, limit)
      const content = rows.map((row) => `match_id=${row[STORY_STATE_ENTITIES[type].key]}\n${renderStoryStateRecords([row])}`).join('\n\n')
      const next = offset + rows.length
      return { content: `${STORY_STATE_ENTITIES[type].label}：共 ${total} 条\n${content || '（空）'}${next < total ? `\nNext offset: ${next}（沿用 entity_type 和 limit）` : ''}` }
    }
  }, {
    definition: {
      name: 'stage_story_state_delete',
      description: '暂存删除项目知识库 / 世界状态库中的指定条目，不直接删除。先用 read_story_state 读取并取得 match_id。角色状态删除该角色的全部历史快照（不删除人物卡）；其他类别只删除指定记录。用户确认并写回后生效。',
      inputSchema: {
        type: 'object', properties: {
          entity_type: ENTITY_TYPE_SCHEMA,
          match_id: { type: 'string', description: 'read_story_state 返回的精确目标 ID，不能用标题或猜测 ID。' },
          reason: { type: 'string', description: '用户要求删除的依据。' }
        }, required: ['entity_type', 'match_id', 'reason']
      }
    },
    handler: async (input) => {
      const type = readString(input, 'entity_type')
      const id = readString(input, 'match_id')
      const reason = readString(input, 'reason')
      if (!isStoryStateEntityType(type) || !id || !reason) {
        return { content: '删除需要有效的 entity_type、精确的 match_id 和 reason。', isError: true }
      }
      const db = await deps.ensureDb()
      const rows = readStoryStateRecords(db, deps.projectId, type, id)
      if (!rows.length) return { content: '当前项目中没有该世界状态条目，请重新用 read_story_state 定位。', isError: true }
      const latest = type === 'character_state'
        ? rows.reduce((previous, row) => Number(row.chapter_index) > Number(previous.chapter_index) ? row : previous)
        : rows[0]
      const title = `${STORY_STATE_ENTITIES[type].label}：${storyStateRecordTitle(type, latest)}`
      const change = deps.stagedStore.add({
        sessionId: deps.sessionId, turnId: deps.turnId, kind: 'story_state', action: 'delete',
        entityId: id, entityTitle: title, reason, before: renderStoryStateRecords(rows), after: '',
        entityPayload: { entityType: type, expectedRecords: JSON.stringify(rows) }
      })
      return { content: `已暂存世界状态删除（change_id=${change.id}）：${title}。${type === 'character_state' ? `包含 ${rows.length} 个历史状态快照，不删除人物卡。` : ''}尚未删除，需用户在暂存区确认并写回。` }
    }
  }, {
    definition: {
      name: 'stage_story_state',
      description: '暂存世界状态新增或修正。update 先读 match_id，仅传修改字段。角色快照必须带 chapter_index。所有章号从 1 开始。create 时角色必传 character_id，时间线必传 chapter_index，关系必传双方与 current_status，伏笔必传 type、description、planted_chapter，规则必传 rule_content 和 established_chapter，倒计时必传 event_description。',
      inputSchema: {
        type: 'object', required: ['entity_type','action','fields','reason'],
        properties: {
          entity_type: ENTITY_TYPE_SCHEMA, action: { type: 'string', enum: ['create','update'] },
          match_id: { type: 'string' }, reason: { type: 'string' },
          fields: {
            type: 'object', description: '仅填写所属类别字段，列表字段传完整数组。',
            properties: Object.fromEntries([...new Set(Object.values(stateFields).flat())].map(k => [k,
              k === 'must_comply' ? { type: 'boolean' }
              : k === 'clues' ? { type: 'array', items: { type: 'object', properties: { chapter: { type: 'integer' }, clue: { type: 'string' }, method: { type: 'string' } }, required: ['chapter','clue'] } }
              : ['knowledge','inventory','goals','events','world_state_changes','tension_points','connections','exceptions'].includes(k) ? { type: 'array', items: { type: 'string' } }
              : k === 'chapter_index' || k.endsWith('_chapter') ? { type: ['integer','null'], minimum: 1 } : { type: 'string' }
            ]))
          }
        }
      }
    },
    handler: async (input, ctx) => {
      try {
        const type = readString(input, 'entity_type')
        const action = readString(input, 'action')
        const reason = readString(input, 'reason')
        const matchId = readString(input, 'match_id')
        if (!isStoryStateEntityType(type) || !reason || (action !== 'create' && action !== 'update')) throw new Error('请指定有效类别、操作及理由。')
        const db = await deps.ensureDb()
        ctx?.signal?.throwIfAborted()
        const { before, after, expected, rowId } = prepareStateChange(db, deps.projectId, type, action, matchId, input.fields, randomUUID())
        const change = deps.stagedStore.add({
          sessionId: deps.sessionId, turnId: deps.turnId, kind: 'story_state', action,
          entityId: type === 'character_state' ? String(after.character_id) : rowId,
          entityTitle: STORY_STATE_ENTITIES[type].label + '：' + storyStateRecordTitle(type, after),
          before: before ? renderStoryStateRecords([before]) : '', after: renderStoryStateRecords([after]), reason,
          entityPayload: { entityType: type, matchId, recordId: rowId, fields: input.fields, expected }
        })
        return { content: JSON.stringify({ success: true, change_id: change.id, status: 'pending', message: '已暂存，需确认写回。' }) }
      } catch (e) { return { content: String(e), isError: true } }
    }
  }]
}
