import assert from 'node:assert/strict'
import '../test-module-resolution.mjs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { formatAiErrorMessage, formatUnknownError, isAiConnectionInterruptedError } from '../error-message.ts'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') {
      const source = 'export const app = { getAppPath() { throw new Error("测试不访问 Electron 应用目录") } }'
      return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  }
})

const { runAgent } = await import('./run-agent.ts')

function interrupted() {
  return new TypeError('terminated', {
    cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' })
  })
}

function response(parts = [], error) {
  let index = 0
  return new Response(new ReadableStream({
    async pull(controller) {
      if (index < parts.length) {
        const part = parts[index++]
        const data = typeof part === 'string' ? part : JSON.stringify({
          id: 'test-response', model: 'test-model', created: 1, ...part
        })
        controller.enqueue(new TextEncoder().encode(`data: ${data}\n\n`))
      } else if (error) {
        // 让已到达的数据先经过 SDK，模拟用户已看到正文后网络才断开。
        await new Promise(resolve => setImmediate(resolve))
        controller.error(error)
      } else {
        controller.close()
      }
    }
  }), { headers: { 'content-type': 'text/event-stream' } })
}

function chunk(delta, finishReason = null) {
  return { choices: [{ index: 0, delta, finish_reason: finishReason }] }
}

function usageChunk(promptTokens, cachedTokens, completionTokens) {
  return { choices: [], usage: {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
    prompt_tokens_details: { cached_tokens: cachedTokens }
  } }
}

function params(overrides = {}) {
  const text = []
  const status = []
  return {
    text,
    status,
    input: {
      settings: {
        provider: 'openai-compatible', model: 'test-model', apiKey: 'test-key',
        baseUrl: 'https://example.invalid/v1', apiProtocol: 'openai-chat'
      },
      systemPrompt: '回答用户的问题。',
      userPrompt: '你好',
      tools: [],
      ctx: { signal: new AbortController().signal, projectId: 'test-project' },
      handlers: {
        onTextDelta: delta => text.push(delta),
        onReasoningDelta() {},
        onToolUseStart() {},
        onToolResult() {},
        onAgentStatus: message => status.push(message)
      },
      ...overrides
    }
  }
}

test('断流错误转换为可读提示，同时保留原始错误供诊断', () => {
  const error = interrupted()
  for (const value of [error, 'terminated', new Error('stream failed', { cause: error }),
    { message: 'stream failed', cause: { code: 'ECONNRESET' } }]) {
    assert.equal(isAiConnectionInterruptedError(value), true)
    assert.match(formatUnknownError(value), /连接.*中断/)
    assert.match(formatAiErrorMessage(value, '调用失败'), /网络、代理或接口服务/)
  }
  assert.equal(error.message, 'terminated')
  assert.equal(error.cause.code, 'UND_ERR_SOCKET')
  assert.equal(formatUnknownError(new Error('模型不存在')), '模型不存在')
  assert.equal(isAiConnectionInterruptedError(new Error('Unauthorized')), false)
  assert.equal(isAiConnectionInterruptedError(new Error('terminated', {
    cause: new DOMException('用户停止', 'AbortError')
  })), false)
})

test('尚无正文和工具调用时，terminated 自动重试一次并返回完整回答', async (t) => {
  let requests = 0
  const traces = []
  t.mock.method(globalThis, 'fetch', async () => ++requests === 1
    ? response([chunk({ reasoning_content: '正在分析' })], interrupted())
    : response([chunk({ content: '完整回答' }), chunk({}, 'stop'), '[DONE]']))
  const run = params({ onModelRequest: (trace) => traces.push(trace) })

  const result = await runAgent(run.input)

  assert.equal(requests, 2)
  assert.deepEqual(traces.map(({ phase, step, status }) => ({ phase, step, status })), [
    { phase: 'initial', step: 1, status: 'error' },
    { phase: 'initial', step: 1, status: 'ok' }
  ])
  assert.equal(result.finalText, '完整回答')
  assert.equal(run.text.join(''), '完整回答')
  assert.equal(run.status.filter(message => message.includes('自动重试')).length, 1)
})

test('每次模型请求以真实 HTTP 调用为准，读取结束帧后用量并下发输出预算', async (t) => {
  const traces = []
  const requests = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    requests.push(JSON.parse(init.body))
    if (requests.length === 1) return response([
      chunk({ tool_calls: [{ index: 0, id: 'search-1', type: 'function', function: {
        name: 'search_project', arguments: '{"queries":["寒霜诀","月蚀"]}'
      } }] }),
      chunk({}, 'tool_calls'), usageChunk(900, 300, 20), '[DONE]'
    ])
    return response([chunk({ content: '已核对禁令。' }), chunk({}, 'stop'), usageChunk(1100, 800, 30), '[DONE]'])
  })
  const run = params({
    maxTokens: 700,
    maxSteps: 1,
    requestPhase: 'staging-recovery',
    onModelRequest: (trace) => traces.push(trace),
    tools: [{
      definition: { name: 'search_project', inputSchema: { type: 'object', properties: {
        queries: { type: 'array', items: { type: 'string' } }
      } } },
      handler: async () => ({ content: '门规第七条：月蚀之夜禁止施展寒霜诀。' })
    }]
  })
  const result = await runAgent(run.input)
  assert.equal(result.finalText, '已核对禁令。')
  assert.deepEqual(requests.map(({ max_tokens }) => max_tokens), [700, 700])
  assert.ok(requests.every(({ stream_options }) => stream_options?.include_usage === true))
  assert.deepEqual(traces.map(({ phase, finishReason, inputTokens, cacheReadTokens, outputTokens }) =>
    [phase, finishReason, inputTokens, cacheReadTokens, outputTokens]), [
    ['staging-recovery', 'tool-calls', 900, 300, 20],
    ['final-synthesis', 'stop', 1100, 800, 30]
  ])
  assert.equal(result.usage.promptTokens, 2000)
  assert.equal(result.usage.cachedInputTokens, 1100)
  assert.ok(traces.every(({ httpStatus, status }) => httpStatus === 200 && status === 'ok'))
})

test('兼容网关明确拒绝 stream_options 时回退，记录两次请求并保留输出预算', async (t) => {
  const requests = []
  const traces = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    requests.push(JSON.parse(init.body))
    if (requests.length === 1) return new Response(JSON.stringify({
      error: { message: 'Unrecognized request argument: stream_options' }
    }), { status: 400 })
    return response([chunk({ content: '继续生成。' }), chunk({}, 'stop'), '[DONE]'])
  })
  const run = params({ maxTokens: 600, onModelRequest: (trace) => traces.push(trace) })
  const result = await runAgent(run.input)
  assert.equal(result.finalText, '继续生成。')
  assert.deepEqual(requests.map(({ max_tokens, stream_options }) => [max_tokens, stream_options]), [
    [600, { include_usage: true }], [600, undefined]
  ])
  assert.deepEqual(traces.map(({ status, httpStatus, inputTokens }) => [status, httpStatus, inputTokens]), [
    ['error', 400, undefined], ['ok', 200, undefined]
  ])
})

test('同一剧情核对回放：批量取证减少模型请求并保留两条关键原文', async (t) => {
  const evidence = {
    '孟昭': '孟昭曾因误用寒霜诀伤及同门，因此不会为争名主动破戒。',
    '月蚀禁令': '门规第七条：月蚀之夜禁止施展寒霜诀。'
  }
  const finalText = '按现有设定这段剧情需要改动。' + Object.values(evidence).join('')
  const instructions = '核对人物动机和门派规则，逐字引用两条支持判断的原文。'
  let serialBytes = 0
  for (const scenario of ['serial', 'batch']) {
    await t.test(scenario, async (subtest) => {
      const requests = []
      const traces = []
      const call = (id, name, args, index = 0) => ({
        index, id, type: 'function', function: { name, arguments: JSON.stringify(args) }
      })
      const script = scenario === 'serial' ? [
        [call('s1', 'search_project', { query: '孟昭' })],
        [call('s2', 'search_project', { query: '月蚀禁令' })],
        Object.keys(evidence).map((entity_id, index) => call('r' + index, 'read_project_data', { entity_id }, index))
      ] : [[call('s1', 'search_project', { queries: Object.keys(evidence) })]]
      subtest.mock.method(globalThis, 'fetch', async (_url, init) => {
        const body = JSON.parse(init.body)
        requests.push(body.messages)
        const calls = script[requests.length - 1]
        if (calls) return response([chunk({ tool_calls: calls }), chunk({}, 'tool_calls'), '[DONE]'])
        const supplied = body.messages.filter(({ role }) => role === 'tool').map(({ content }) => content).join('\n')
        for (const excerpt of Object.values(evidence)) assert.ok(supplied.includes(excerpt), '缺少证据原文')
        return response([chunk({ content: finalText }), chunk({}, 'stop'), '[DONE]'])
      })

      const run = params({
        systemPrompt: instructions,
        userPrompt: '孟昭为了在同门面前扬名，主动在月蚀之夜施展寒霜诀。这段符合设定吗？',
        onModelRequest: (trace) => traces.push(trace),
        tools: [{
          definition: { name: 'search_project', inputSchema: { type: 'object', properties: {
            query: { type: 'string' }, queries: { type: 'array', items: { type: 'string' } }
          } } },
          handler: async ({ query, queries }) => ({
            content: queries ? queries.map((term) => evidence[term]).join('\n') : '条目 ID：' + query
          })
        }, {
          definition: { name: 'read_project_data', inputSchema: { type: 'object', properties: {
            entity_id: { type: 'string' }
          } } },
          handler: async ({ entity_id }) => ({ content: evidence[entity_id] })
        }]
      })
      const result = await runAgent(run.input)
      assert.equal(result.finalText, finalText)
      assert.equal(traces.length, scenario === 'serial' ? 4 : 2)
      const messageBytes = requests.reduce((total, messages) => total + Buffer.byteLength(JSON.stringify(messages)), 0)
      subtest.diagnostic('模型请求 ' + traces.length + ' 次，累计消息 ' + messageBytes + ' 字节，关键原文 2/2')
      assert.ok(traces.every((trace) => trace.status === 'ok'))
      if (scenario === 'serial') serialBytes = messageBytes
      else assert.ok(messageBytes < serialBytes)
    })
  }
})

test('连续断流最多重试一次，仍以错误结束', async (t) => {
  let requests = 0
  t.mock.method(globalThis, 'fetch', async () => {
    requests++
    return response([], interrupted())
  })
  const run = params()

  await assert.rejects(runAgent(run.input), isAiConnectionInterruptedError)
  assert.equal(requests, 2)
  assert.deepEqual(run.text, [])
})

test('已输出部分正文时不自动重试，保留收到的正文', async (t) => {
  let requests = 0
  t.mock.method(globalThis, 'fetch', async () => {
    requests++
    return response([chunk({ content: '已有正文' })], interrupted())
  })
  const run = params()

  await assert.rejects(runAgent(run.input), isAiConnectionInterruptedError)
  assert.equal(requests, 1)
  assert.equal(run.text.join(''), '已有正文')
  assert.equal(run.status.some(message => message.includes('自动重试')), false)
})

test('工具已经执行后发生断流，不重跑整个 Agent 或重复执行工具', async (t) => {
  let requests = 0
  let toolEffects = 0
  t.mock.method(globalThis, 'fetch', async () => ++requests === 1
    ? response([
        chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function',
          function: { name: 'stage_test', arguments: '{}' } }] }),
        chunk({}, 'tool_calls'), '[DONE]'
      ])
    : response([], interrupted()))
  const run = params({ tools: [{
    definition: { name: 'stage_test', description: '暂存测试变更',
      inputSchema: { type: 'object', properties: {} } },
    handler: async () => {
      toolEffects++
      return { content: '已暂存变更' }
    }
  }] })

  await assert.rejects(runAgent(run.input), isAiConnectionInterruptedError)
  assert.equal(toolEffects, 1)
  assert.equal(requests, 2)
  assert.equal(run.status.some(message => message.includes('自动重试')), false)
})

test('用户取消后即使连接中断，也不自动重试', async (t) => {
  let requests = 0
  const controller = new AbortController()
  t.mock.method(globalThis, 'fetch', async () => {
    requests++
    controller.abort()
    return response([], interrupted())
  })
  const run = params({ ctx: { signal: controller.signal, projectId: 'test-project' } })

  // SDK 可能以 abort 事件结束流，也可能抛出 AbortError；二者都不得重试。
  await runAgent(run.input).catch(() => {})
  assert.equal(requests, 1)
  assert.equal(run.status.some(message => message.includes('自动重试')), false)
})

test('同一轮并发重复暂存只执行一次，共享执行中的结果', async (t) => {
  let requests = 0
  let toolEffects = 0
  t.mock.method(globalThis, 'fetch', async () => ++requests === 1
    ? response([
        chunk({ tool_calls: [0, 1].map(index => ({ index, id: `call-${index}`, type: 'function',
          function: { name: 'stage_test', arguments: '{}' } })) }),
        chunk({}, 'tool_calls'), '[DONE]'
      ])
    : response([chunk({ content: '已生成待审阅的变更。' }), chunk({}, 'stop'), '[DONE]']))
  const run = params({ tools: [{
    definition: { name: 'stage_test', description: '暂存测试变更',
      inputSchema: { type: 'object', properties: {} } },
    handler: async () => {
      toolEffects++
      await new Promise(resolve => setImmediate(resolve))
      return { content: '已暂存一项变更' }
    }
  }] })
  const result = await runAgent(run.input)
  assert.equal(toolEffects, 1)
  assert.equal(requests, 2)
  assert.equal(result.toolCalls.length, 2)
  assert.equal(result.finalText, '已生成待审阅的变更。')
})

test('以原清单复查 task_plan 时返回最新暂存进度，重复暂存仍只执行一次', async (t) => {
  const { TaskCheckpoint } = await import('../runtime-v2/task-checkpoint.ts')
  const changes = []
  const task = new TaskCheckpoint('批量更新世界观', () => changes, () => {})
  const steps = [{ id: 'one', title: '校正门规', kind: 'worldview', action: 'update', entity_id: 'rule-7' }]
  const toolPlan = { name: 'task_plan', arguments: JSON.stringify({ steps }) }
  const toolStage = { name: 'stage_worldview', arguments: '{}' }
  const script = [toolPlan, toolStage, toolPlan, toolStage]
  let requests = 0
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body)
    requests++
    const toolMessages = body.messages.filter((message) => message.role === 'tool')
    if (requests === 2) assert.equal(JSON.parse(toolMessages[0].content).steps[0].status, 'pending')
    if (requests >= 4) {
      const { steps: reported } = JSON.parse(toolMessages[2].content)
      assert.equal(reported[0].status, 'staged')
      assert.deepEqual(reported[0].changeIds, ['change-1'])
    }
    const call = script[requests - 1]
    if (!call) return response([chunk({ content: '门规已暂存。' }), chunk({}, 'stop'), '[DONE]'])
    return response([
      chunk({ tool_calls: [{ index: 0, id: 'call-' + requests, type: 'function', function: call }] }),
      chunk({}, 'tool_calls'), '[DONE]'
    ])
  })
  const run = params({ tools: [task.tool(), {
    definition: { name: 'stage_worldview', inputSchema: { type: 'object', properties: {} } },
    handler: async () => {
      changes.push({ id: 'change-1', kind: 'worldview', action: 'update', entityId: 'rule-7', status: 'pending' })
      return { content: '已暂存' }
    }
  }] })
  const result = await runAgent(run.input)
  assert.equal(result.finalText, '门规已暂存。')
  assert.equal(changes.length, 1)
  assert.equal(task.snapshot().steps.length, 1)
  assert.equal(requests, 5)
})

test('旧搜索结果超预算时保留命中原文和来源，模拟模型无需重查', async (t) => {
  const requests = []
  const evidenceMarker = '【需要回查的旧证据】'
  const chapterMarker = '【逐字匹配的正文】'
  let searches = 0
  let chapterReads = 0
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    requests.push(JSON.parse(init.body).messages)
    const step = requests.length
    if (step >= 4 && requests.at(-1).some((message) =>
      message.role === 'tool' && message.content.includes(evidenceMarker)
    )) return response([chunk({ content: '证据已核实。' }), chunk({}, 'stop'), '[DONE]'])
    const calls = [{ index: 0, id: 'search-' + step, type: 'function', function: {
      name: 'search_project', arguments: JSON.stringify({ query: step === 4 ? '设定1' : '设定' + step })
    } }]
    if (step === 1) calls.push({ index: 1, id: 'chapter-1', type: 'function', function: {
      name: 'read_project_data', arguments: JSON.stringify({ entity_type: 'chapters', entity_id: 'draft-1' })
    } })
    return response([chunk({ tool_calls: calls }), chunk({}, 'tool_calls'), '[DONE]'])
  })
  const run = params({ tools: [
    {
      definition: { name: 'search_project', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
      handler: async ({ query }) => {
        searches++
        const marker = query === '设定1' ? evidenceMarker : '【保留' + query + '】'
        return {
          content: '背景'.repeat(2000) + marker + '后续'.repeat(2000),
          contextExcerpt: 'entity_type: worldview\nentity_id: rule-7\nsnippet: ' + marker
        }
      }
    },
    {
      definition: { name: 'read_project_data', inputSchema: { type: 'object', properties: {
        entity_type: { type: 'string' }, entity_id: { type: 'string' }
      } } },
      handler: async () => {
        chapterReads++
        return { content: '章首'.repeat(2000) + chapterMarker + '章末'.repeat(2000) }
      }
    }
  ] })
  const result = await runAgent(run.input)
  const toolContent = (step, id) => requests[step - 1].find((message) => message.tool_call_id === id)?.content
  assert.equal(requests.length, 4)
  assert.equal(searches, 3)
  assert.equal(chapterReads, 1)
  assert.equal(result.finalText, '证据已核实。')
  assert.ok(toolContent(3, 'search-1').includes(evidenceMarker))
  assert.ok(toolContent(4, 'search-1').includes('较早的搜索结果已缩短'))
  assert.ok(toolContent(4, 'search-1').length < 1800)
  assert.ok(toolContent(4, 'search-1').includes(evidenceMarker))
  assert.ok(toolContent(4, 'search-1').includes('entity_id: rule-7'))
  assert.ok(toolContent(4, 'search-2').includes('【保留设定2】'))
  assert.ok(toolContent(4, 'search-3').includes('【保留设定3】'))
  assert.ok(toolContent(4, 'chapter-1').includes(chapterMarker))
  assert.equal(toolContent(4, 'chapter-1'), toolContent(3, 'chapter-1'))
  t.diagnostic('模型请求 4 次，旧搜索结果 ' + toolContent(3, 'search-1').length + ' → ' +
    toolContent(4, 'search-1').length + ' 字符，保留关键原文和条目 ID')
})

test('用户输入暂停会终止 SDK 步骤，不发送下一轮请求或自动整理最终答案', async (t) => {
  let requests = 0
  let waiting = false
  t.mock.method(globalThis, 'fetch', async () => {
    requests++
    assert.equal(requests, 1, '等待用户时不应继续请求模型')
    return response([
      chunk({ tool_calls: [{ index: 0, id: 'ask-1', type: 'function', function: { name: 'skill_ask_user', arguments: '{}' } }] }),
      chunk({}, 'tool_calls'), '[DONE]'
    ])
  })
  const run = params({ shouldStop: () => waiting, tools: [{
    definition: { name: 'skill_ask_user', description: '询问用户并暂停', inputSchema: { type: 'object', properties: {} } },
    handler: async () => { waiting = true; return { content: '等待作者选择。' } }
  }] })
  const result = await runAgent(run.input)
  assert.equal(requests, 1)
  assert.equal(result.toolCalls.length, 1)
  assert.equal(result.iterations, 1)
})

test('工具轮的进度文字不污染最终答复，步骤用尽时收尾能看到抛出的工具错误', async (t) => {
  let requests = 0
  let synthesis
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    if (++requests === 1) return response([
      chunk({ content: '我先加载技能。' }),
      chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function',
        function: { name: 'skill_workflow', arguments: '{}' } }] }),
      chunk({}, 'tool_calls'), '[DONE]'
    ])
    synthesis = JSON.parse(options.body)
    return response([chunk({ content: '未能登记进度。' }), chunk({}, 'stop'), '[DONE]'])
  })
  const run = params({ maxSteps: 1, tools: [{
    definition: { name: 'skill_workflow', description: '记录进度', inputSchema: { type: 'object', properties: {} } },
    handler: async () => { throw new Error('该技能尚未加载') }
  }] })
  const result = await runAgent(run.input)
  assert.equal(result.toolCalls[0].status, 'error')
  assert.match(JSON.stringify(synthesis.messages), /该技能尚未加载/)
  assert.equal(result.finalText, '未能登记进度。')
})

test('相同的长工具结果仅发送一次，工作稿变化后仍返回新内容，保留每个调用 ID', async t => {
  const requests = []
  const traces = []
  const draft = '同一段原稿'.repeat(140)
  const revision = '修订后的段落'.repeat(130)
  let reads = 0
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const payload = JSON.parse(init.body)
    requests.push(payload)
    if (requests.length === 4) return response([chunk({content:'已核实。'}),chunk({},'stop'),'[DONE]'])
    return response([chunk({tool_calls:[{index:0,id:'read-'+requests.length,type:'function',
      function:{name:'read_chapter',arguments:'{}'}}]}),chunk({},'tool_calls'),'[DONE]'])
  })
  const run = params({onModelRequest: trace => traces.push(trace),tools:[{
    definition:{name:'read_chapter',description:'读取工作稿',inputSchema:{type:'object',properties:{}}},
    reuseResult:false,handler:async()=>({content:++reads === 3 ? revision : draft})
  }]})
  await runAgent(run.input)
  const output = requests.at(-1).messages.filter(m=>m.role==='tool')
  assert.equal(reads,3)
  assert.deepEqual(output.map(m=>m.tool_call_id),['read-1','read-2','read-3'])
  assert.equal(output[0].content,draft)
  assert.match(output[1].content,/read-1/)
  assert.ok(output[1].content.length<100)
  assert.equal(output[2].content,revision)
  assert.equal(traces[0].toolCount,1)
  assert.equal(traces[0].toolSchemaChars,JSON.stringify(requests[0].tools).length)
  assert.equal(traces[0].toolResultChars,0)
  assert.equal(traces.at(-1).toolResultChars,output.reduce((n,m)=>n+m.content.length,0))
  assert.doesNotMatch(JSON.stringify(traces),/原稿|修订后的段落|test-key/)
})

test('请求统计兼容 Responses 和 Anthropic，忽略二进制与无效请求', async () => {
  const {measureRequest} = await import('./model-request-trace.ts')
  assert.deepEqual(measureRequest(JSON.stringify({instructions:'abc',input:[{type:'function_call_output',output:'中文'}]})),
    {systemChars:3,toolCount:0,toolSchemaChars:0,toolResultChars:2})
  assert.equal(measureRequest(JSON.stringify({system:'s',messages:[{role:'user',content:[
    {type:'tool_result',content:'evidence'},{type:'text',text:'ignored'}]}]})).toolResultChars,8)
  assert.deepEqual(measureRequest('not json'),{})
  assert.deepEqual(measureRequest(new Uint8Array([1])),{})
})

test('失败的工具结果不进入成功缓存，允许下一轮重新执行', async (t) => {
  let requests = 0
  let toolEffects = 0
  t.mock.method(globalThis, 'fetch', async () => ++requests <= 2
    ? response([
        chunk({ tool_calls: [{ index: 0, id: `call-${requests}`, type: 'function',
          function: { name: 'read_test', arguments: '{}' } }] }),
        chunk({}, 'tool_calls'), '[DONE]'
      ])
    : response([chunk({ content: '已读取资料。' }), chunk({}, 'stop'), '[DONE]']))
  const run = params({ tools: [{
    definition: { name: 'read_test', description: '读取测试资料',
      inputSchema: { type: 'object', properties: {} } },
    handler: async () => ++toolEffects === 1
      ? { content: '暂时无法读取', isError: true }
      : { content: '资料读取成功' }
  }] })
  const result = await runAgent(run.input)
  assert.equal(toolEffects, 2)
  assert.equal(requests, 3)
  assert.equal(result.finalText, '已读取资料。')
})

for (const task of ['reference-deep-analyze', 'style-fingerprint-extract']) {
  test(`${task} 关闭技能后不再要求加载，模型口头宣称已保存不会被当成成功`, async (t) => {
    const { runAgentTask } = await import('./index.ts')
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
      const body = JSON.parse(options.body)
      assert.deepEqual(body.tools.map((tool) => tool.function.name), ['knowledge_save_document'])
      assert.doesNotMatch(JSON.stringify(body.messages), /skill_load|skill_read_reference/)
      return response([chunk({ content: '已经保存到知识中心。' }), chunk({}, 'stop'), '[DONE]'])
    })
    await assert.rejects(runAgentTask({ task, settings: params().input.settings,
      context: { sourceText: '测试文本', skillPolicy: { mode: 'off', skillIds: [] } } }), /未保存到知识中心/)
  })
}

test('拆书只有一份总纲时保留工具记录，避免把部分文档当成完整结果', async (t) => {
  const { runAgentTask } = await import('./index.ts')
  const doc = { title: '总纲', sourceType: 'reference-summary', content: '测试总纲' }
  let requests = 0
  t.mock.method(globalThis, 'fetch', async () => ++requests === 1 ? response([
    chunk({ tool_calls: [{ index: 0, id: 'save-1', type: 'function',
      function: { name: 'knowledge_save_document', arguments: JSON.stringify(doc) } }] }),
    chunk({}, 'tool_calls'), '[DONE]'
  ]) : response([chunk({ content: '已保存全部。' }), chunk({}, 'stop'), '[DONE]']))
  await assert.rejects(runAgentTask({ task: 'reference-deep-analyze', settings: params().input.settings,
    context: { sourceText: '测试文本', skillPolicy: { mode: 'off', skillIds: [] } } }), (error) => {
    assert.match(error.message, /至少 3 份/)
    assert.equal(error.aiRunMeta.toolCalls[0].status, 'ok')
    assert.equal(error.aiRunMeta.producedKnowledgeDocuments, undefined)
    return true
  })
})

test('风格指纹任务实际调用保存工具后返回文档和执行记录', async (t) => {
  const { runAgentTask } = await import('./index.ts')
  const doc = { title: '作者风格指纹', sourceType: 'reference-summary', content: '叙事层：第一人称' }
  let requests = 0
  t.mock.method(globalThis, 'fetch', async () => ++requests === 1 ? response([
    chunk({ tool_calls: [{ index: 0, id: 'save-1', type: 'function',
      function: { name: 'knowledge_save_document', arguments: JSON.stringify(doc) } }] }),
    chunk({}, 'tool_calls'), '[DONE]'
  ]) : response([chunk({ content: '已保存。' }), chunk({}, 'stop'), '[DONE]']))
  const { meta } = await runAgentTask({ task: 'style-fingerprint-extract', settings: params().input.settings,
    context: { sourceText: '测试文本', skillPolicy: { mode: 'off', skillIds: [] } } })
  assert.equal(meta.producedKnowledgeDocuments[0].content, doc.content)
  assert.equal(meta.toolCalls[0].status, 'ok')
})

test('非流式 Agent 沿用调用方的取消信号，不继续发请求', async (t) => {
  const { runAgentTask } = await import('./index.ts')
  const controller = new AbortController()
  let requests = 0
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    requests++
    const body = JSON.parse(options.body)
    assert.ok(!body.tools.some((tool) => tool.function.name.startsWith('skill_')))
    controller.abort()
    options.signal.throwIfAborted()
    return response([chunk({ content: '{"entries":[]}' }), chunk({}, 'stop'), '[DONE]'])
  })
  const task = { task: 'outline-batch', settings: params().input.settings,
    context: { skillPolicy: { mode: 'off', skillIds: [] } } }
  await assert.rejects(runAgentTask(task, undefined, controller.signal), error => error.aiRunMeta?.status === 'canceled')
  assert.equal(requests, 1)
})

test('非流式 Agent 结构化修复也遵守同一取消信号', async (t) => {
  const { runAgentTask } = await import('./index.ts')
  const controller = new AbortController()
  let requests = 0
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    requests++
    if (requests > 1) {
      controller.abort()
      options.signal.throwIfAborted()
    }
    return response([chunk({ content: '{"entries":[]}' }), chunk({}, 'stop'), '[DONE]'])
  })
  const task = { task: 'outline-batch', settings: params().input.settings,
    context: { skillPolicy: { mode: 'off', skillIds: [] } } }
  await assert.rejects(runAgentTask(task, undefined, controller.signal), error => error.aiRunMeta?.status === 'canceled')
  assert.equal(requests, 2)
})
