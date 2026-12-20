import type { DatabaseSync } from 'node:sqlite'
import { asOfRows, STORY_STATE_ENTITIES, type StateRow } from '../../../story-state-management'
import { page, report, termsOf, type Args, type Chapter, type makeNovelSearch } from './novel-search'

type Index = ReturnType<typeof makeNovelSearch>
const modules = {
  characters: ['characters','name role description'],
  organizations: ['organizations','name type description motto'],
  worldview: ['worldview_entries','title content'],
  relationships: ['character_relationships','from_character_id to_character_id type description'],
  memberships: ['organization_memberships','character_id organization_id role notes'],
  outline: ['outline_items','title summary conflict related_character_ids_json related_organization_ids_json related_worldview_ids_json'],
  plot_threads: ['plot_threads','title description opened_in_chapter_id closed_in_chapter_id'],
  inspiration: ['inspiration_entries','title content'],
  knowledge: ['knowledge_documents','title summary content'],
  workflow_documents: ['workflow_documents','title content']
}

export function analyzeImpact(db: DatabaseSync, project: string, index: Index, args: Args) {
  const terms = termsOf(args)
  const ids = new Set<string>()
  const candidates: { module: string; id: string; title: string; evidence: string; reason: string }[] = []
  const counts: Record<string, number> = {}
  const add = (module: string, id: string, title: string, evidence: string, reason: string) => {
    counts[module] = (counts[module] ?? 0) + 1
    candidates.push({ module, id, title, evidence, reason })
  }
  // Resolve exact names to project-local IDs first. A relationship may not contain either name in its text.
  for (const [table, field] of [['characters','name'], ['organizations','name'], ['worldview_entries','title']]) {
    for (const row of db.prepare('SELECT id,' + field + ' AS name FROM ' + table + ' WHERE project_id=?').all(project)) {
      if (terms.includes(String(row.name).toLowerCase()) || terms.includes(String(row.id).toLowerCase())) ids.add(String(row.id))
    }
  }
  const chapters = index.chapters(db, args)
  for (const chapter of chapters) {
    const text = chapter.title + '\n' + chapter.summary + '\n' + index.index(chapter, args.version).text
    const lower = text.toLowerCase()
    const first = Math.min(...terms.map(t => lower.indexOf(t)).filter(n => n >= 0))
    if (Number.isFinite(first)) add('chapters', chapter.id, chapter.title, text.slice(Math.max(0, first-60), first+100), '章节文字命中')
  }
  const sources = [...Object.entries(modules), ...Object.entries(STORY_STATE_ENTITIES)
    .map(([key, value]) => ['story_state.' + key, [value.table, '*']] as const)]
  for (const [module, [table, fields]] of sources) {
    const columns = fields === '*' ? '*' : 'id,' + fields.split(' ').join(',')
    for (const row of db.prepare('SELECT ' + columns + ' FROM ' + table + ' WHERE project_id=? ORDER BY id').iterate(project)) {
      const title = String(row.name ?? row.title ?? row.character_id ?? row.description ?? row.id).slice(0,100)
      let evidence = ''
      let reason = ''
      for (const [key, value] of Object.entries(row)) {
        if (typeof value !== 'string' || ['project_id','updated_at'].includes(key)) continue
        const linked = ids.has(value) || (key.endsWith('_json') && [...ids].some(id => value.includes(JSON.stringify(id))))
        if (linked) { evidence = key + '=' + value.slice(0,180); reason = '关联 ID'; break }
        const lower = value.toLowerCase()
        const hit = terms.find(term => lower.includes(term))
        if (!hit || evidence) continue
        const at = lower.indexOf(hit)
        evidence = key + ' ' + value.slice(Math.max(0, at-60), at+100)
        reason = '文字命中'
      }
      if (reason) add(module, String(row.id), title, evidence, reason)
    }
  }
  const { offset, limit } = page(args)
  const results = candidates.slice(offset, offset+limit)
  return report(args, { terms, counts, results }, candidates.length, results.length,
    ['文字及关联 ID 命中是候选影响范围。请逐项核实，不能据此自动替换。'])
}

export const checkNames = ['character_state','timeline','location','knowledge_boundary','inventory','world_rules','foreshadowing','relationship']
type Finding = { check: string; source: string; evidence: string; review: string; risk: '待核实' | '中' | '高' }

export function checkContinuity(db: DatabaseSync, project: string, chapter: Chapter, text: string, args: Args) {
  const checks = Array.isArray(args.checks) ? args.checks.map(String) : checkNames
  if (!checks.length || checks.some(c => !checkNames.includes(c))) throw new Error('请指定支持的检查类别。')
  const issues: Finding[] = []
  const n = chapter.number
  const source = (r: StateRow) => String(r.id) + ' 第' + (Number(r.chapter_index)+1) + '章'
  const add = (check: string, from: string, evidence: string, review: string, risk: Finding['risk'] = '待核实') => {
    if (checks.includes(check)) issues.push({ check, source: from, evidence, review, risk })
  }
  const names = new Map(db.prepare('SELECT id,name FROM characters WHERE project_id=?').all(project)
    .map(row => [String(row.id), String(row.name)]))
  const prior = n === 1 ? [] : asOfRows(db, project, 'character_state', n-1)
  const current = asOfRows(db, project, 'character_state', n)
  const selected = Array.isArray(args.characters) ? args.characters.map(String) : []
  for (const row of prior) {
    const id = String(row.character_id)
    const name = names.get(id) ?? id
    if (selected.length ? !selected.includes(id) && !selected.includes(name) : !text.includes(name)) continue
    const at = text.indexOf(name)
    const snippet = at < 0 ? '' : text.slice(Math.max(0,at-30), at+90)
    const from = source(row) + ' ' + name
    const next = current.find(item => item.character_id === id && item.chapter_index === n-1)
    const physical = String(row.physical_state ?? '')
    const power = row.power_level ? '，能力：' + row.power_level : ''
    add('character_state', from, physical + ' ' + row.mental_state + power + '｜' + snippet, '核对身体、能力与行动。')
    if (/死亡|已死|身亡/.test(physical) && !/未死|假死|濒死|未死亡/.test(physical) && at >= 0) {
      add('character_state', from, physical + '｜' + snippet, '此前记录死亡，确认是否回忆、转述或复活。', '高')
    }
    const injury = physical.match(/(左手|右手|左腿|右腿|双手|双腿).{0,8}(骨折|断|伤|残)/)
    if (injury) {
      const action = text.match(new RegExp(injury[1] + '.{0,8}(挥|握|举|提|跑|踢|执|抓)'))
      if (action) add('character_state', from, physical + '｜' + action[0], '核对动作归属与康复过程。', '中')
    }
    if (row.location) add('location', from, String(row.location) + '｜' + snippet,
      next?.location && next.location !== row.location ? '本章记录地点变为' + next.location + '，核对行程。' : '核对出场位置。')
    add('knowledge_boundary', from, String(row.knowledge_json), '章前已知信息。核对本章新增信息的获知途径。')
    add('inventory', from, String(row.inventory_json), '章前持有物品。核对取得、损毁和转交过程。')
  }
  const timeline = asOfRows(db, project, 'timeline', n).slice(0,4)
  for (const row of timeline) add('timeline', source(row), row.story_date + ' ' + row.events_json, '核对事件顺序、时间间隔和地点变化。')
  const [latest, previous] = timeline
  if (latest?.chapter_index === n-1 && previous && [latest, previous].every(r => /^\d{4}-\d\d-\d\d$/.test(String(r.story_date))) &&
    String(latest.story_date) < String(previous.story_date)) {
    add('timeline', source(latest) + ' / ' + source(previous), previous.story_date + ' → ' + latest.story_date, '日期倒退，确认是否倒叙。', '中')
  }
  for (const r of asOfRows(db, project, 'world_rule', n)) {
    const source = r.id + ' 第' + (Number(r.established_chapter) + 1) + '章确立'
    add('world_rules', source, r.rule_content + '｜例外 ' + r.exceptions_json, r.must_comply ? '强约束' : '一般规则')
  }
  for (const r of asOfRows(db, project, 'foreshadowing', n)) {
    if (r.status === 'resolved') continue
    const due = r.payoff_chapter != null && Number(r.payoff_chapter) < n
    add('foreshadowing', String(r.id), String(r.description), due ? '已到预期回收章，未查到回收记录。' : '核对仍在推进的伏笔。', due ? '中' : '待核实')
  }
  for (const r of asOfRows(db, project, 'relationship', n)) {
    if ([r.participant_a,r.participant_b].some(v => text.includes(names.get(String(v)) ?? String(v)))) {
      add('relationship', String(r.id), r.participant_a + ' / ' + r.participant_b + ' ' + r.current_status, '核对关系变化的动机。')
    }
  }
  const rank = { '高': 2, '中': 1, '待核实': 0 }
  issues.sort((a,b) => rank[b.risk] - rank[a.risk])
  const { offset, limit } = page(args)
  const results = issues.slice(offset, offset+limit)
  return report(args, { chapter: n, chapter_id: chapter.id, checks, results }, issues.length, results.length,
    ['仅用截至本章的已有记录。状态可能缺失或尚未更新，风险为待核实线索，需结合正文判断。'])
}
