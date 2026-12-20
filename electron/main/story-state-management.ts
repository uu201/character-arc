import type { DatabaseSync } from 'node:sqlite'

/** 世界状态库与剧情线索/人物关系卡使用不同的表，不能共用实体删除工具。 */
export const STORY_STATE_ENTITIES = {
  character_state: { table: 'story_character_state', key: 'character_id', label: '角色状态' },
  foreshadowing: { table: 'story_foreshadowing', key: 'id', label: '伏笔' },
  relationship: { table: 'story_relationships', key: 'id', label: '角色关系' },
  timeline: { table: 'story_timeline', key: 'id', label: '时间线' },
  world_rule: { table: 'story_world_rules', key: 'id', label: '世界规则' },
  countdown_clock: { table: 'story_countdown_clocks', key: 'id', label: '倒计时' }
} as const

export type StoryStateEntityType = keyof typeof STORY_STATE_ENTITIES
export type StateRow = Record<string, string | number | null>


/** 工具使用自然章号，持久化沿用从零开始的下标。 */
const chapterFields = new Set(['chapter_index','planted_chapter','payoff_chapter','resolved_chapter','last_interaction_chapter','established_chapter','deadline_chapter'])

export function asOfRows(db: DatabaseSync, project: string, type: StoryStateEntityType, chapter: number, id = ''): StateRow[] {
  if (!Number.isSafeInteger(chapter) || chapter < 1) throw new Error('as_of_chapter 从 1 开始。')
  const column = {
    character_state: 'chapter_index', timeline: 'chapter_index', world_rule: 'established_chapter',
    relationship: 'last_interaction_chapter', foreshadowing: 'planted_chapter', countdown_clock: ''
  }[type]
  if (!column) throw new Error('倒计时未记录起始章节，无法可靠还原历史状态。')
  const { table, key } = STORY_STATE_ENTITIES[type]
  const latest = type === 'character_state'
    ? ' AND chapter_index = (SELECT MAX(c.chapter_index) FROM story_character_state c WHERE c.project_id=current.project_id AND c.character_id=current.character_id AND c.chapter_index<?)'
    : ''
  const rows = db.prepare('SELECT * FROM ' + table + ' current WHERE project_id=? AND ' + column + '<?' +
    (id ? ' AND ' + key + '=?' : '') + latest + ' ORDER BY ' + column + ' DESC,id')
    .all(project, chapter, ...(id ? [id] : []), ...(latest ? [chapter] : [])) as StateRow[]
  if (type === 'foreshadowing') {
    for (const row of rows) {
      const clues = (JSON.parse(String(row.clues_json)) as {chapter: number}[]).filter(c => c.chapter < chapter)
      row.clues_json = JSON.stringify(clues)
      if (row.resolved_chapter == null || Number(row.resolved_chapter) >= chapter) {
        row.resolved_chapter = null
        row.status = clues.length ? 'advanced' : 'active'
      }
      // No timestamp on links, so a later connection cannot be safely disclosed.
      delete row.connections_json
    }
  }
  return rows
}

export const stateFields = {
  character_state: ['character_id','chapter_index','location','physical_state','mental_state','arc_stage','power_level','knowledge','inventory','goals'],
  timeline: ['chapter_index','story_date','events','world_state_changes'],
  relationship: ['participant_a','participant_b','current_status','tension_points','trajectory','last_interaction_chapter'],
  foreshadowing: ['type','description','status','planted_chapter','planted_method','payoff_chapter','resolved_chapter','connections','clues'],
  world_rule: ['rule_content','established_chapter','exceptions','must_comply'],
  countdown_clock: ['event_description','deadline_chapter','status','urgency']
}
const requiredFields = {
  character_state: ['character_id','chapter_index'], timeline: ['chapter_index'],
  relationship: ['participant_a','participant_b','current_status'], foreshadowing: ['type','description','planted_chapter'],
  world_rule: ['rule_content','established_chapter'], countdown_clock: ['event_description']
}
const naturalKey = {
  character_state: '', timeline: '', relationship: 'relationship_id', foreshadowing: 'foreshadowing_id',
  world_rule: 'rule_id', countdown_clock: 'clock_id'
}
const arrayFields = new Set(['knowledge','inventory','goals','events','world_state_changes','tension_points','connections','exceptions'])

export function prepareStateChange(db: DatabaseSync, project: string, type: StoryStateEntityType,
  action: string, id: string, fields: unknown, recordId: string) {
  if (!['create','update'].includes(action) || !recordId || !fields || Array.isArray(fields) || typeof fields !== 'object') {
    throw new Error('请提供 create/update 与 fields。')
  }
  const create = action === 'create'
  if (create === Boolean(id)) throw new Error('update 必须指定 match_id，create 请省略。')
  const patch: StateRow = {}
  for (const [key, val] of Object.entries(fields)) {
    if (!stateFields[type].includes(key)) throw new Error('该类别不支持字段 ' + key)
    if (chapterFields.has(key)) {
      if (val === null && !requiredFields[type].includes(key)) patch[key] = null
      else if (Number.isSafeInteger(val) && val > 0) patch[key] = val - 1
      else throw new Error(key + ' 需要从 1 开始的章号。')
    } else if (key === 'must_comply' && typeof val === 'boolean') patch[key] = Number(val)
    else if (key === 'clues' && Array.isArray(val) && val.every(c => c && Number.isSafeInteger(c.chapter) && c.chapter > 0 && typeof c.clue === 'string')) {
      patch.clues_json = JSON.stringify(val.map(c => ({ chapter: c.chapter - 1, clue: c.clue, method: String(c.method ?? '') })))
    } else if (arrayFields.has(key) && Array.isArray(val) && val.every(s => typeof s === 'string')) {
      patch[key + '_json'] = JSON.stringify(val)
    } else if (typeof val === 'string' && !arrayFields.has(key) && key !== 'clues' && key !== 'must_comply') {
      patch[key] = val.trim()
    } else throw new Error('字段类型错误 ' + key)
  }
  const { table } = STORY_STATE_ENTITIES[type]
  const snapshot = type === 'character_state'
  if (snapshot && patch.chapter_index == null) throw new Error('角色状态需要 chapter_index 定位具体快照。')
  if (!create && ('character_id' in patch || (!snapshot && 'chapter_index' in patch))) throw new Error('不能修改角色或时间线记录的标识。')
  const rows = create ? [] : readStoryStateRecords(db, project, type, id)
  const before = rows.find(r => !snapshot || r.chapter_index === patch.chapter_index)
  if (!create && !before) throw new Error('未找到指定记录或章节快照，请先读取状态。')
  if (create && (snapshot || type === 'timeline')) {
    const duplicate = db.prepare('SELECT id FROM ' + table + ' WHERE project_id=? AND chapter_index=?' + (snapshot ? ' AND character_id=?' : ''))
      .get(project, patch.chapter_index, ...(snapshot ? [patch.character_id ?? ''] : []))
    if (duplicate) throw new Error('该章已有记录，请使用 update。')
  }
  // A new character snapshot must keep unchanged facts from the previous chapter.
  const prior = create && snapshot && patch.character_id && Number(patch.chapter_index) > 0
    ? asOfRows(db, project, type, Number(patch.chapter_index), String(patch.character_id))[0] : undefined
  const after: StateRow = { ...(before ?? prior), ...patch }
  delete after.id
  delete after.updated_at
  delete after.project_id
  if (create && naturalKey[type]) after[naturalKey[type]] = recordId
  if (requiredFields[type].some(k => after[k] == null || after[k] === '')) throw new Error('必填字段 ' + requiredFields[type].join(', '))
  if (!Object.keys(patch).some(key => !(snapshot && key === 'chapter_index') && before?.[key] !== patch[key])) throw new Error('请提供有变化的状态内容。')
  if (type === 'timeline' && !after.story_date && ![after.events_json, after.world_state_changes_json].some(v => v && v !== '[]')) throw new Error('请提供时间线内容。')
  if (type === 'foreshadowing') {
    if (!['active','advanced','resolved','abandoned'].includes(String(after.status ?? 'active'))) throw new Error('伏笔状态无效。')
    if ((after.status === 'resolved') !== (after.resolved_chapter != null)) throw new Error('resolved 状态必须和 resolved_chapter 同时设置或清除。')
    if ([after.resolved_chapter,after.payoff_chapter].some(n => n != null && Number(n) < Number(after.planted_chapter))) throw new Error('回收不能早于埋设。')
  }
  if (type === 'countdown_clock' && !['active','expired','resolved'].includes(String(after.status ?? 'active'))) throw new Error('倒计时状态无效。')
  return { before, after, expected: JSON.stringify([before, prior]), rowId: String(before?.id ?? recordId) }
}

export function commitStateChange(db: DatabaseSync, project: string, action: string, payload: Record<string, unknown>) {
  const { entityType, recordId, matchId, fields, expected } = payload
  if (!isStoryStateEntityType(entityType) || typeof recordId !== 'string' || typeof matchId !== 'string') throw new Error('世界状态提案不完整。')
  db.exec('BEGIN IMMEDIATE')
  try {
    const { after, expected: current, rowId } = prepareStateChange(db, project, entityType, action, matchId, fields, recordId)
    if (expected !== current || rowId !== recordId) throw new Error('世界状态在暂存后已发生变化，请重新生成提案。')
    const table = STORY_STATE_ENTITIES[entityType].table
    // Only persist columns from the approved state schema, never arbitrary payload keys.
    const allowed = new Set([...stateFields[entityType].map(k => arrayFields.has(k) || k === 'clues' ? k + '_json' : k), naturalKey[entityType]])
    const keys = Object.keys(after).filter(k => allowed.has(k))
    const values = keys.map(k => after[k])
    const now = new Date().toISOString()
    if (action === 'create') {
      db.prepare('INSERT INTO ' + table + ' (project_id,id,updated_at,' + keys.join(',') + ') VALUES (?,?,?,' + keys.map(() => '?').join(',') + ')')
        .run(project, rowId, now, ...values)
    } else {
      db.prepare('UPDATE ' + table + ' SET updated_at=?,' + keys.map(k => k + '=?').join(',') + ' WHERE project_id=? AND id=?')
        .run(now, ...values, project, rowId)
    }
    db.exec('COMMIT')
    return rowId
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}

export function isStoryStateEntityType(value: unknown): value is StoryStateEntityType {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(STORY_STATE_ENTITIES, value)
}

export function readStoryStateRecords(db: DatabaseSync, projectId: string, type: StoryStateEntityType, id: string): StateRow[] {
  const { table, key } = STORY_STATE_ENTITIES[type]
  return db.prepare(`SELECT * FROM ${table} WHERE project_id = ? AND ${key} = ? ORDER BY id`)
    .all(projectId, id) as StateRow[]
}

export function listStoryStateRecords(
  db: DatabaseSync, projectId: string, type: StoryStateEntityType, offset: number, limit: number
): { rows: StateRow[]; total: number } {
  const { table, key } = STORY_STATE_ENTITIES[type]
  const count = db.prepare(`SELECT COUNT(DISTINCT ${key}) AS total FROM ${table} WHERE project_id = ?`)
    .get(projectId) as { total: number }
  // 角色状态只列每人的最新状态；删除时包含其历史，避免旧状态再次出现在知识库。
  const latestOnly = type === 'character_state'
    ? `AND chapter_index = (SELECT MAX(old.chapter_index) FROM ${table} old WHERE old.project_id = current.project_id AND old.character_id = current.character_id)`
    : ''
  const rows = db.prepare(`SELECT * FROM ${table} current WHERE project_id = ? ${latestOnly} ORDER BY ${key} LIMIT ? OFFSET ?`)
    .all(projectId, limit, offset) as StateRow[]
  return { rows, total: Number(count.total) }
}

const FIELD_LABELS: Record<string, string> = {
  character_id: '角色', chapter_index: '章节', location: '位置', physical_state: '身体状态',
  mental_state: '心理状态', arc_stage: '弧光阶段', power_level: '能力', knowledge_json: '已知信息',
  inventory_json: '物品', goals_json: '目标', foreshadowing_id: '伏笔编号', type: '类型',
  description: '描述', status: '状态', planted_chapter: '埋设章节', planted_method: '埋设手法',
  payoff_chapter: '预期回收章节', resolved_chapter: '实际回收章节', clues_json: '线索',
  connections_json: '关联', relationship_id: '关系编号', participant_a: '角色甲', participant_b: '角色乙',
  current_status: '当前关系', tension_points_json: '张力', trajectory: '走向', last_interaction_chapter: '最近互动章节',
  story_date: '故事日期', events_json: '事件', world_state_changes_json: '世界变化',
  rule_id: '规则编号', rule_content: '规则内容', established_chapter: '确立章节', exceptions_json: '例外',
  must_comply: '强约束', clock_id: '倒计时编号', event_description: '事件描述', deadline_chapter: '截止章节', urgency: '紧迫程度'
}

export function renderStoryStateRecords(rows: StateRow[]): string {
  return rows.map((row) => Object.entries(row)
    .filter(([key]) => FIELD_LABELS[key])
    .map(([key, value]) => {
      let display = value
      if (value != null && chapterFields.has(key)) display = Number(value) + 1
      if (key === 'clues_json' && typeof value === 'string') {
        try {
          display = JSON.stringify(JSON.parse(value).map((clue: { chapter: number }) => ({ ...clue, chapter: clue.chapter + 1 })))
        } catch { /* Keep invalid legacy data visible for review. */ }
      }
      return FIELD_LABELS[key] + '：' + (display ?? '（空）')
    })
    .join('\n')).join('\n\n')
}

export function storyStateRecordTitle(type: StoryStateEntityType, row: StateRow): string {
  switch (type) {
    case 'character_state': return String(row.character_id)
    case 'foreshadowing': return String(row.description)
    case 'relationship': return `${row.participant_a} ⇄ ${row.participant_b}`
    case 'timeline': return `第 ${Number(row.chapter_index) + 1} 章时间线`
    case 'world_rule': return String(row.rule_content)
    case 'countdown_clock': return String(row.event_description)
  }
}

/** 写回前核对完整记录，防止补录或其他操作更新数据后误删。 */
export function deleteStoryStateRecords(
  db: DatabaseSync, projectId: string, type: StoryStateEntityType, id: string, expectedRecords: string
): void {
  const { table, key } = STORY_STATE_ENTITIES[type]
  db.exec('BEGIN')
  try {
    const rows = readStoryStateRecords(db, projectId, type, id)
    if (!rows.length) throw new Error('世界状态条目不存在或已删除。')
    if (JSON.stringify(rows) !== expectedRecords) throw new Error('世界状态条目在暂存后已发生变化，请重新生成删除提案。')
    db.prepare(`DELETE FROM ${table} WHERE project_id = ? AND ${key} = ?`).run(projectId, id)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
