import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { initStoryStateSchema } from '../../../story-state-store.ts'
import { selectTaskTools, canArchiveAudit } from '../tool-selection.ts'

registerHooks({
  resolve(name, ctx, next) {
    if (name.endsWith('/workspace-store')) return { url: 'test:store', shortCircuit: true }
    if (name.startsWith('.') && ctx.parentURL) {
      const url = new URL(name+'.ts',ctx.parentURL)
      if (existsSync(url)) return next(url.href,ctx)
    }
    return next(name,ctx)
  },
  load(url,ctx,next) {
    if (url === 'test:store') return { format:'module', source:'export async function ensureWorkspaceDb(){return globalThis.testDb}', shortCircuit:true }
    return next(url,ctx)
  }
})
const { createProjectDataTools } = await import('../../agent/tools/project-data-tools.ts')
const { createChapterTools } = await import('../../agent/tools/chapter-tools.ts')
const { makeStageChapterEditTool } = await import('./stage-chapter-edit.ts')
const { makeNovelTools } = await import('./novel-tools.ts')
const { StagedChangesStore } = await import('../staged-changes-store.ts')
const { wrapToolsWithRuntimeBudget, createEvidenceLedger } = await import('../evidence-ledger.ts')

function fixture(t) {
  const db = globalThis.testDb = new DatabaseSync(':memory:')
  t.after(() => db.close())
  initStoryStateSchema(db)
  db.exec("CREATE TABLE chapters(id,project_id,volume_id,title,summary,status,word_target,content,sort_order);" +
    "CREATE TABLE chapter_versions(id,project_id,chapter_id,content);" +
    "CREATE TABLE characters(id,project_id,name,role,description);" +
    "INSERT INTO characters VALUES('cid','p','顾川','主角','剑客');" +
    "CREATE TABLE organizations(id,project_id,name,type,description,motto);" +
    "CREATE TABLE worldview_entries(id,project_id,title,content);" +
    "CREATE TABLE character_relationships(id,project_id,from_character_id,to_character_id,type,description);" +
    "INSERT INTO character_relationships VALUES('r1','p','cid','id2','朋友','');" +
    "CREATE TABLE organization_memberships(id,project_id,character_id,organization_id,role,notes);" +
    "CREATE TABLE outline_items(id,project_id,title,summary,conflict,related_character_ids_json,related_organization_ids_json,related_worldview_ids_json);" +
    "CREATE TABLE plot_threads(id,project_id,title,description,opened_in_chapter_id,closed_in_chapter_id);" +
    "CREATE TABLE inspiration_entries(id,project_id,title,content);" +
    "CREATE TABLE knowledge_documents(id,project_id,title,content,summary);" +
    "CREATE TABLE workflow_documents(id,project_id,title,content);" +
    "INSERT INTO chapter_versions VALUES('v','p','a','旧版');" +
    "INSERT INTO chapter_versions VALUES('foreign','q','a','另一个项目');" +
    "INSERT INTO story_character_state(id,project_id,character_id,chapter_index,physical_state,updated_at) VALUES('s1','p','cid',0,'右手骨折','now'),('s3','p','cid',2,'未来状态','now');")
  const insert = db.prepare("INSERT INTO chapters VALUES (?,?,'v',?,'简介','draft','',?,?)")
  insert.run('b','p','第二章','<p>顾川右手挥剑，玉佩落地。</p>',2)
  insert.run('a','p','第一章','<p>顾川收到玉佩。</p><p>'+'风'.repeat(5000)+'</p><p>玉佩碎了。</p>',1)
  insert.run('other','q','外部','玉佩不属于本项目',0)
  const store = new StagedChangesStore()
  const deps = { sessionId:'s', turnId:'t', projectId:'p', currentChapterId:'a', ensureDb:async()=>db, stagedStore:store }
  const { tool, outcome, getDraft } = makeStageChapterEditTool(deps)
  const novel = makeNovelTools({ ...deps, outcome, getDraft, embed: async()=>[new Float32Array([1])], similarity:()=>0.9 })
  const all = [tool,...novel.tools,...createProjectDataTools(getDraft),...createChapterTools({ currentChapterId:'a',getDraft,searchChapters:novel.searchChapters })]
  const ctx = { projectId:'p', signal:new AbortController().signal }
  const call = (name,args={}) => all.find(t => t.definition.name === name).handler(args,ctx)
  const json = async (name,args) => {
    const result = await call(name,args)
    assert.ok(!result.isError,result.content)
    return JSON.parse(result.content)
  }
  return { all,db,ctx,call,json,store }
}

test('逐处搜索按自然章序分页，命中段落与统计不混入外部项目', async t => {
  const {json,call} = fixture(t)
  const query = {query:'玉佩',match_mode:'all_occurrences',max_results:1}
  const first = await json('search_project',query)
  assert.equal(first.data.occurrences,3)
  assert.deepEqual(first.data.searched_chapter_range,[1,2])
  assert.deepEqual(first.data.counts_in_chapter_order,[2,1])
  const count = await json('search_project',{...query,query:'右手'})
  assert.deepEqual(count.data.counts_in_chapter_order,[0,1])
  assert.equal(first.pagination.next_result_offset,1)
  assert.equal(first.data.hits[0].entity_id,'a')
  const second = await json('search_project',{...query,result_offset:1})
  assert.equal(second.data.hits[0].paragraph,3)
  assert.match(second.data.hits[0].snippet,/碎了/)
  assert.equal((await json('search_project',{...query,match_mode:'last'})).data.hits[0].chapter,2)
  assert.equal((await json('trace_entity',{queries:['玉佩'],chapter_range:[1,1]})).data.occurrences,2)
  assert.equal((await call('trace_entity',{query:'玉佩',chapter_range:[3,1]})).isError,true)
  assert.equal((await json('get_writing_statistics')).data.chapters,2)
  assert.equal((await json('read_chapter_range',{chapter_range:[1,2],include_content:true,output_limit:50})).pagination.next_output_offset,50)
})

test('同轮工作稿反复编辑可复查，原稿和已写回正文独立，跨会话隔离', async t => {
  const {json,call,store,all} = fixture(t)
  store.add({sessionId:'another',turnId:'t',kind:'chapter',action:'update',entityTitle:'other',before:'',after:'',reason:'test'})
  const edit = search => call('stage_chapter_edit',{operation:'replace',search,content:'蓝色吊坠',reason:'换道具'})
  assert.equal((await json('trace_entity',{query:'玉佩'})).data.occurrences,3)
  assert.ok(!(await edit('玉佩碎了')).isError)
  assert.equal((await json('trace_entity',{query:'玉佩'})).data.occurrences,2)
  assert.match((await call('read_chapter')).content,/蓝色吊坠/)
  assert.match((await call('read_project_data',{entity_type:'chapters',entity_id:'a'})).content,/蓝色吊坠/)
  assert.equal((await json('read_chapter_range',{chapter_range:[1,1],include_content:true})).data[0].content.includes('蓝色吊坠'),true)
  for (const version of ['original','committed']) assert.match((await call('read_chapter',{version})).content,/玉佩碎了/)
  assert.match((await call('search_project',{query:'蓝色吊坠',scope:['chapters']})).content,/entity_id: a/)
  assert.equal((await json('read_staged_changes',{scope:'session'})).data.length,1)
  assert.match(JSON.stringify((await json('compare_chapters')).data),/蓝色吊坠/)
  assert.match(JSON.stringify((await json('compare_chapters',{version_id:'v'})).data),/旧版/)
  await call('stage_chapter_edit',{operation:'replace',search:'蓝色吊坠',content:'金色吊坠',reason:'再改一次'})
  assert.match((await call('read_chapter')).content,/金色吊坠/)
  assert.equal((await json('read_staged_changes')).data.length,1)
  assert.equal((await json('trace_entity',{query:'蓝色吊坠'})).data.occurrences,0)
  assert.equal((await call('compare_chapters',{version_id:'foreign'})).isError,true)
  for (const name of ['read_chapter','search_project','read_staged_changes','stage_chapter_edit']) {
    assert.equal(all.find(t=>t.definition.name===name).reuseResult,false)
  }
})

test('连续性取章前证据，影响分析按角色 ID 发现未写角色名的关系',async t => {
  const {json,db} = fixture(t)
  db.exec("UPDATE story_character_state SET power_level='筑基境' WHERE chapter_index=0")
  const continuity = await json('check_continuity',{chapter_id:'b'})
  assert.match(JSON.stringify(continuity),/骨折/)
  assert.match(JSON.stringify(continuity),/筑基境/)
  assert.doesNotMatch(JSON.stringify(continuity),/未来状态/)
  assert.equal(continuity.data.results[0].risk,'中')
  const impact = await json('analyze_change_impact',{query:'顾川'})
  assert.equal(impact.data.counts.relationships,1)
  assert.equal(impact.data.counts.chapters,2)
})

test('语义搜索要求索引与原文一致，跨项目或过期片段排除',async t => {
  const {db,call,json} = fixture(t)
  const args = {query:'玉佩',match_mode:'semantic'}
  assert.equal((await call('search_project',args)).isError,true)
  const add = db.prepare("INSERT INTO story_embeddings VALUES(?,?,'chapter_segment','a',0,?,?,'now')")
  for (const [id,p,text] of [['ok','p','玉佩碎了'],['old','p','旧内容'],['x','q','顾川收到']]) add.run(id,p,text,new Float32Array([1]))
  const result = await json('search_project',args)
  assert.equal(result.data.results.length,1)
  assert.equal(result.data.results[0].score,0.9)
})

test('自然只读指令、点名工具和否定写入只注入相关定义，复合任务仍保留执行能力', () => {
  const names = ['read_project_data','read_story_state','read_chapter','list_chapters','search_project',
    'read_chapter_range','trace_entity','analyze_change_impact','read_staged_changes','check_continuity',
    'get_writing_statistics','compare_chapters','stage_story_state','stage_story_state_delete',
    'stage_chapter_edit','stage_character','stage_worldview','stage_relationship','stage_outline']
  const tools = names.map(name => ({definition:{name}}))
  const visible = (message,hint) => selectTaskTools(tools,message,hint).map(t=>t.definition.name)
  for (const [message, expected] of [
    ['搜索全文逐处统计每章命中，不要修改。',['search_project']],
    ['请用 read_chapter_range 阅读前两章，统计字数。',['read_chapter_range','get_writing_statistics']],
    ['请用 trace_entity 追踪道具流转，分析改名影响，只读。',['trace_entity','analyze_change_impact']],
    ['请按章查看角色状态快照，不要改动。',['read_story_state']],
    ['检查剧情连续性并核对正文。',['check_continuity','read_chapter_range','read_story_state']],
    ['我调整了外传的叙事重点。接着分别点评第一章和第二章，写5000字以上。',['read_chapter_range','read_project_data']],
    ['只看上轮暂存提案。',['read_staged_changes']]
  ]) {
    const actual = visible(message)
    assert.ok(expected.every(n=>actual.includes(n)),message)
    assert.ok(!actual.some(n=>n.startsWith('stage_')),message)
    assert.ok(actual.length <= 10,message)
  }
  assert.deepEqual(visible('你好！'),[])
  assert.ok(!visible('仅分析第一章，给出改写和扩写建议，不要修改。').some(n=>n.startsWith('stage_')))
  assert.ok(visible('把第一章正文的旧名改成新名，只暂存，不要写回。').includes('stage_chapter_edit'))
  assert.deepEqual(visible('把第一章的章名改成序幕'),names)
  const state = visible('在世界状态库新增规则，第一章起生效，不要创建世界观卡。')
  assert.ok(state.includes('stage_story_state') && !state.includes('stage_worldview'))
  assert.ok(visible('从世界状态库删除一条规则').includes('stage_story_state_delete'))
  assert.ok(visible('把第一章正文的旧名改为新名并暂存，然后读工作稿').includes('stage_chapter_edit'))
  assert.deepEqual(visible('检查第一章并修改人物和大纲'),names)
  assert.ok(visible('点评第一章后，帮我润色第二章。').includes('stage_chapter_edit'))
  assert.deepEqual(visible('继续'),names)
  assert.deepEqual(visible('检查项目','global-assistant-v2:audit'),names)
  assert.ok(!visible('只读').includes('knowledge_save_document'))
})

test('按任务提供工具，审计归档只对显式审计开放，分析与追踪计入预算', async t => {
  const {all,ctx} = fixture(t)
  const names = message => selectTaskTools(all,message).map(t=>t.definition.name)
  assert.ok(!names('统计字数').includes('stage_chapter_edit'))
  assert.ok(names('润色第一章').includes('stage_chapter_edit'))
  assert.ok(names('继续').includes('stage_chapter_edit'))
  assert.ok(canArchiveAudit('global-page',true))
  assert.ok(!canArchiveAudit('global-page',false))
  assert.ok(!canArchiveAudit('chapter-panel',true))
  const ledger = createEvidenceLedger()
  const tools = wrapToolsWithRuntimeBudget(all,{maxSearchToolCalls:1,maxReadToolCalls:1},ledger)
  for (const [name,blocked] of [['trace_entity',false],['analyze_change_impact',true],['check_continuity',false],['compare_chapters',true]]) {
    const result = await tools.find(t=>t.definition.name===name).handler({query:'玉佩'},ctx)
    assert.equal(!!result.isError,blocked)
  }
  assert.equal(ledger.snapshot().budgetExhausted,true)
})
