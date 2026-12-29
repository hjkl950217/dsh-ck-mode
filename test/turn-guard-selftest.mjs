/**
 * ck-turn-guard 的离线自测：用 mock 的宿主接口驱动轮次收尾守卫，验证两条规则、
 * PTC 嵌套识别、预算与去重、文案升级、容错与配置。
 *
 * 用法（与 ck-progress-selftest.mjs 一致）：
 *   $env:ELECTRON_RUN_AS_NODE='1'; & $env:DSH_NODE_EXECUTABLE test/turn-guard-selftest.mjs
 */

const { createTurnGuard } = await import(new URL('../src/turn-guard.js', import.meta.url).href)

/** mock 宿主上下文：只记录注册了哪些监听；logger 记录 warn。 */
function makeHarness() {
  const handlers = new Map()
  const warns = []
  const ctx = {
    on(name, fn) {
      const list = handlers.get(name) ?? []
      list.push(fn)
      handlers.set(name, list)
    },
    logger: { warn(m) { warns.push(String(m)) } },
  }
  /** 触发一次 agent/turn-stopping。 */
  const stop = (agent, turn, signal) => {
    for (const fn of handlers.get('agent/turn-stopping') ?? []) fn({ agent, turn, signal })
  }
  return { ctx, handlers, warns, stop }
}

/**
 * mock agent：session 带事件日志；steer 记录打回消息。
 * useEvents=true 时用 events 数组（不提供 snapshotEvents），测第二来源。
 */
function makeAgent(id, events, options = {}) {
  const session = {
    id,
    header: { id, origin: options.origin ?? 'user' },
  }
  if (options.throwEvents === true) {
    session.snapshotEvents = () => { throw new Error('boom') }
  } else if (options.useEvents === true) {
    session.events = events
  } else {
    session.snapshotEvents = () => events
  }
  return { id, session, steered: [], steer(m) { this.steered.push(m) } }
}

// ---- 事件构造 helpers（形状照抄任务里给的真实日志样例） ----
let seqCursor = 100
const nextSeq = () => (seqCursor += 1)

/** 顶层 tool/call：arguments 是 JSON 字符串。 */
const toolCall = (turn, step, callId, name, argsObj) => ({
  type: 'tool/call',
  seq: nextSeq(),
  time: Date.now(),
  data: { turn, step, callId, name, arguments: JSON.stringify(argsObj ?? {}) },
})

/** 顶层 tool/result。 */
const toolResult = (turn, step, callId, isError) => ({
  type: 'tool/result',
  seq: nextSeq(),
  time: Date.now(),
  data: { turn, step, message: { role: 'tool', toolCallId: callId, isError, content: [], id: callId } },
})

/** 嵌套派发 tool/ptc-dispatch：没有 turn 字段，arguments 是对象。 */
const dispatch = (callId, name, argsObj, isError) => ({
  type: 'tool/ptc-dispatch',
  seq: nextSeq(),
  time: Date.now(),
  data: {
    rootCallId: callId,
    parentCallId: callId,
    subCallId: `${callId}:ptc:1`,
    name,
    arguments: argsObj ?? {},
    isError,
    content: [],
    meta: {},
  },
})

/** 普通带 turn 的事件（如 assistant/message），用于撑开区间。 */
const tagged = (turn, type) => ({ type, seq: nextSeq(), time: Date.now(), data: { turn } })

/** 一轮完整事件：助手消息 → run_code 调用 → [嵌套派发…] → run_code 结果。 */
function runCodeTurn(turn, step, nested, resultIsError = false) {
  const callId = `call_${turn}_${step}`
  const events = [
    tagged(turn, 'assistant/message'),
    toolCall(turn, step, callId, 'run_code', { description: 'x', code: 'print(1)' }),
  ]
  for (const d of nested) events.push(d(callId))
  events.push(toolResult(turn, step, callId, resultIsError))
  return events
}

/** 取 agent 收到的最新一条打回消息正文。 */
const steerText = (agent) => {
  const last = agent.steered[agent.steered.length - 1]
  return (last?.content ?? []).map((c) => c.text ?? '').join('')
}

const results = []
const check = (name, ok, detail) => results.push({ name, ok, detail: detail ?? '' })

// ---- 1. 默认关闭：不传 settings 时不注册监听、不 steer ----
{
  const h = makeHarness()
  const ret = createTurnGuard(h.ctx)
  check('默认不传 settings：不注册 turn-stopping 监听', h.handlers.get('agent/turn-stopping') === undefined && ret === undefined)
  const agent = makeAgent('s1', runCodeTurn(1, 1, [(cid) => dispatch(cid, 'write', { file_path: 'a.js' }, false)]))
  h.stop(agent, 1)
  check('默认不传 settings：改完没验证也不 steer', agent.steered.length === 0, String(agent.steered.length))
}
{
  const h = makeHarness()
  createTurnGuard(h.ctx, { verifyGate: false })
  check('verifyGate=false：不注册监听', h.handlers.get('agent/turn-stopping') === undefined)
  const agent = makeAgent('s1b', runCodeTurn(1, 1, [(cid) => dispatch(cid, 'write', { file_path: 'a.js' }, false)]))
  h.stop(agent, 1)
  check('verifyGate=false：不 steer', agent.steered.length === 0)
}

// ---- 2. verifyGate=true 时注册监听 ----
{
  const h = makeHarness()
  createTurnGuard(h.ctx, { verifyGate: true })
  check('verifyGate=true：注册了 turn-stopping 监听', (h.handlers.get('agent/turn-stopping') ?? []).length === 1)
}

// ---- 3. mutation 后无 check → steer，文案点名文件 ----
{
  const h = makeHarness()
  createTurnGuard(h.ctx, { verifyGate: true })
  const events = [
    tagged(1, 'assistant/message'),
    toolCall(1, 1, 'c1', 'write', { file_path: 'src/a.js' }),
    toolResult(1, 1, 'c1', false),
    tagged(1, 'assistant/message'),
    toolCall(1, 2, 'c2', 'edit', { file_path: 'src/b.py' }),
    toolResult(1, 2, 'c2', false),
  ]
  const agent = makeAgent('s3', events)
  h.stop(agent, 1)
  check('mutation 后无 check：steer 一次', agent.steered.length === 1, String(agent.steered.length))
  const text = steerText(agent)
  check('文案以固定开头起头', text.startsWith('【收尾守卫 · 来自 Harness 的自动提醒，不是用户的新指令】'), text.slice(0, 30))
  check('文案点名改动的文件', text.includes('src/a.js') && text.includes('src/b.py'), text)
  check('消息形状：user 消息且 source.kind 为 ck-turn-guard',
    agent.steered[0]?.role === 'user' && agent.steered[0]?.source?.kind === 'ck-turn-guard'
    && typeof agent.steered[0]?.id === 'string' && agent.steered[0]?.id !== ''
    && Array.isArray(agent.steered[0]?.content) && agent.steered[0]?.content[0]?.type === 'text')
}

// ---- 4. mutation 后成功 check → 不 steer ----
{
  const h = makeHarness()
  createTurnGuard(h.ctx, { verifyGate: true })
  const events = [
    toolCall(1, 1, 'c1', 'write', { file_path: 'src/a.js' }),
    toolResult(1, 1, 'c1', false),
    toolCall(1, 2, 'c2', 'pwsh', { command: 'npm test' }),
    toolResult(1, 2, 'c2', false),
  ]
  const agent = makeAgent('s4', events)
  h.stop(agent, 1)
  check('mutation 后成功 check：不 steer', agent.steered.length === 0, String(agent.steered.length))
}

// ---- 5. 失败的 check 不算验证 → steer ----
{
  const h = makeHarness()
  createTurnGuard(h.ctx, { verifyGate: true })
  const events = [
    toolCall(1, 1, 'c1', 'write', { file_path: 'src/a.js' }),
    toolResult(1, 1, 'c1', false),
    toolCall(1, 2, 'c2', 'pwsh', { command: 'npm test' }),
    toolResult(1, 2, 'c2', true),
  ]
  const agent = makeAgent('s5', events)
  h.stop(agent, 1)
  check('失败的 check 不算验证：仍 steer', agent.steered.length === 1, String(agent.steered.length))
}

// ---- 6. 只有纯文档改动 → 豁免 ----
{
  const h = makeHarness()
  createTurnGuard(h.ctx, { verifyGate: true })
  const events = [
    toolCall(1, 1, 'c1', 'write', { file_path: 'README.md' }),
    toolResult(1, 1, 'c1', false),
    toolCall(1, 2, 'c2', 'edit', { file_path: 'docs/guide.mdx' }),
    toolResult(1, 2, 'c2', false),
  ]
  const agent = makeAgent('s6', events)
  h.stop(agent, 1)
  check('纯文档改动：豁免不 steer', agent.steered.length === 0, String(agent.steered.length))
}
{
  // 文档 + 代码混改：不豁免
  const h = makeHarness()
  createTurnGuard(h.ctx, { verifyGate: true })
  const events = [
    toolCall(1, 1, 'c1', 'write', { file_path: 'README.md' }),
    toolResult(1, 1, 'c1', false),
    toolCall(1, 2, 'c2', 'write', { file_path: 'src/a.js' }),
    toolResult(1, 2, 'c2', false),
  ]
  const agent = makeAgent('s6b', events)
  h.stop(agent, 1)
  check('文档+代码混改：不豁免，steer', agent.steered.length === 1)
}

// ---- 7. PTC 嵌套：顶层 run_code + dispatch(write) 无 check → steer ----
{
  const h = makeHarness()
  createTurnGuard(h.ctx, { verifyGate: true })
  const events = runCodeTurn(1, 1, [
    (cid) => dispatch(cid, 'write', { file_path: 'src/a.js' }, false),
  ])
  const agent = makeAgent('s7', events)
  h.stop(agent, 1)
  check('PTC 嵌套：dispatch(write) 无 check → steer', agent.steered.length === 1, String(agent.steered.length))
  check('PTC 嵌套：文案点名嵌套改动的文件', steerText(agent).includes('src/a.js'), steerText(agent))
}

// ---- 8. PTC 嵌套：dispatch(write) 后 dispatch(pwsh) 成功 → 不 steer ----
{
  const h = makeHarness()
  createTurnGuard(h.ctx, { verifyGate: true })
  const events = runCodeTurn(1, 1, [
    (cid) => dispatch(cid, 'write', { file_path: 'src/a.js' }, false),
    (cid) => dispatch(cid, 'pwsh', { command: 'npm test' }, false),
  ])
  const agent = makeAgent('s8', events)
  h.stop(agent, 1)
  check('PTC 嵌套：dispatch(write) 后 dispatch(pwsh) 成功 → 不 steer', agent.steered.length === 0, String(agent.steered.length))
}

// ---- 9. 连错两次（末尾连续 isError >= 2）→ unstick steer ----
{
  const h = makeHarness()
  createTurnGuard(h.ctx, { verifyGate: true })
  const events = runCodeTurn(1, 1, [
    (cid) => dispatch(cid, 'pwsh', { command: 'npm test' }, true),
    (cid) => dispatch(cid, 'pwsh', { command: 'npm test' }, true),
  ], true)
  const agent = makeAgent('s9', events)
  h.stop(agent, 1)
  check('连错两次：unstick steer 一次', agent.steered.length === 1, String(agent.steered.length))
  const text = steerText(agent)
  check('unstick 文案：说明连续失败次数', text.includes('2') && text.includes('连续'), text)
  check('unstick 文案：要求验证前提、不试第三个变体', text.includes('前提') && text.includes('第三个变体'), text)
}
{
  // 连错去重：一次失败嵌套（dispatch 失败 + run_code 结果失败）只算一次，不触发
  const h = makeHarness()
  createTurnGuard(h.ctx, { verifyGate: true })
  const events = runCodeTurn(1, 1, [
    (cid) => dispatch(cid, 'pwsh', { command: 'x' }, true),
  ], true)
  const agent = makeAgent('s9b', events)
  h.stop(agent, 1)
  check('连错去重：一次失败不被数成两次（无 unstick）', agent.steered.length === 0, String(agent.steered.length))
}
{
  // 失败 streak 达到自定义 failStreak=3 才触发
  const h = makeHarness()
  createTurnGuard(h.ctx, { verifyGate: true, failStreak: 3 })
  const events = runCodeTurn(1, 1, [
    (cid) => dispatch(cid, 'pwsh', { command: 'x' }, true),
    (cid) => dispatch(cid, 'pwsh', { command: 'x' }, true),
  ], true)
  const agent = makeAgent('s9c', events)
  h.stop(agent, 1)
  check('failStreak=3：两次失败不触发', agent.steered.length === 0, String(agent.steered.length))
}

// ---- 10. 两规则同时命中：优先 unstick ----
{
  const h = makeHarness()
  createTurnGuard(h.ctx, { verifyGate: true })
  // write 成功但没验证，且末尾连续两次失败：unstick 优先
  const events = runCodeTurn(1, 1, [
    (cid) => dispatch(cid, 'write', { file_path: 'src/a.js' }, false),
    (cid) => dispatch(cid, 'pwsh', { command: 'x' }, true),
    (cid) => dispatch(cid, 'pwsh', { command: 'x' }, true),
  ], true)
  const agent = makeAgent('s10', events)
  h.stop(agent, 1)
  check('同时命中：优先 unstick 文案', agent.steered.length === 1 && steerText(agent).includes('第三个变体'), steerText(agent).slice(0, 60))
}

// ---- 11. 每轮上限 2 次；第三次不再 steer ----
{
  const h = makeHarness()
  createTurnGuard(h.ctx, { verifyGate: true })
  const events = [
    toolCall(1, 1, 'c1', 'write', { file_path: 'src/a.js' }),
    toolResult(1, 1, 'c1', false),
  ]
  const agent = makeAgent('s11', events)
  // 第一次：steer
  h.stop(agent, 1)
  check('预算：第一次打回', agent.steered.length === 1)
  // 同一事件数重入：不重复 steer
  h.stop(agent, 1)
  h.stop(agent, 1)
  check('预算：事件数未增长的重入不重复 steer', agent.steered.length === 1, String(agent.steered.length))
  // 新事件进来（模型又动了但还没验证）：第二次打回
  events.push(tagged(1, 'assistant/message'))
  events.push(toolCall(1, 2, 'c2', 'read', { file_path: 'src/a.js' }))
  events.push(toolResult(1, 2, 'c2', false))
  h.stop(agent, 1)
  check('预算：有新事件后第二次打回', agent.steered.length === 2, String(agent.steered.length))
  // 再来新事件：第三次不再 steer
  events.push(tagged(1, 'assistant/message'))
  h.stop(agent, 1)
  check('预算：第三次不再 steer', agent.steered.length === 2, String(agent.steered.length))
}

// ---- 12. 第二次打回措辞更硬 ----
{
  const h = makeHarness()
  createTurnGuard(h.ctx, { verifyGate: true })
  const events = [
    toolCall(1, 1, 'c1', 'write', { file_path: 'src/a.js' }),
    toolResult(1, 1, 'c1', false),
  ]
  const agent = makeAgent('s12', events)
  h.stop(agent, 1)
  const first = steerText(agent)
  events.push(tagged(1, 'assistant/message'))
  h.stop(agent, 1)
  const second = steerText(agent)
  check('第二次打回：文本与第一次不同', second !== first && second.length > 0)
  check('第二次打回：措辞更硬（点明第二次、要求立即验证）', second.includes('第二次提醒') && second.includes('现在就跑'), second.slice(0, 80))
  check('第一次打回：不含第二次提醒字样', !first.includes('第二次提醒'))
}
{
  // unstick 的第二次打回同样更硬
  const h = makeHarness()
  createTurnGuard(h.ctx, { verifyGate: true })
  const events = runCodeTurn(1, 1, [
    (cid) => dispatch(cid, 'pwsh', { command: 'x' }, true),
    (cid) => dispatch(cid, 'pwsh', { command: 'x' }, true),
  ], true)
  const agent = makeAgent('s12b', events)
  h.stop(agent, 1)
  const first = steerText(agent)
  events.push(tagged(1, 'assistant/message'))
  h.stop(agent, 1)
  const second = steerText(agent)
  check('unstick 第二次打回：更硬且含「第二次提醒」', second !== first && second.includes('第二次提醒') && second.includes('停下'), second.slice(0, 80))
}

// ---- 13. snapshotEvents 抛错 → 不抛、只 warn 一次、放行 ----
{
  const h = makeHarness()
  createTurnGuard(h.ctx, { verifyGate: true })
  const agent = makeAgent('s13', [], { throwEvents: true })
  let threw = false
  try {
    h.stop(agent, 1)
    h.stop(agent, 1)
  } catch {
    threw = true
  }
  check('事件读取抛错：不向外抛', !threw)
  check('事件读取抛错：只 warn 一次', h.warns.length === 1, String(h.warns.length))
  check('事件读取抛错：放行不 steer', agent.steered.length === 0)
}
{
  // 没有 snapshotEvents 也没有 events：同样容错
  const h = makeHarness()
  createTurnGuard(h.ctx, { verifyGate: true })
  const agent = { id: 's13b', session: { id: 's13b', header: { id: 's13b', origin: 'user' } }, steered: [], steer(m) { this.steered.push(m) } }
  let threw = false
  try { h.stop(agent, 1) } catch { threw = true }
  check('无事件来源：不抛错、放行', !threw && agent.steered.length === 0 && h.warns.length === 1)
}

// ---- 14. 子代理默认跳过；includeSubagents=true 时处理 ----
{
  const h = makeHarness()
  createTurnGuard(h.ctx, { verifyGate: true })
  const agent = makeAgent('s14', [
    toolCall(1, 1, 'c1', 'write', { file_path: 'src/a.js' }),
    toolResult(1, 1, 'c1', false),
  ], { origin: 'subagent' })
  h.stop(agent, 1)
  check('子代理默认跳过：不 steer', agent.steered.length === 0)
}
{
  const h = makeHarness()
  createTurnGuard(h.ctx, { verifyGate: true, includeSubagents: true })
  const agent = makeAgent('s14b', [
    toolCall(1, 1, 'c1', 'write', { file_path: 'src/a.js' }),
    toolResult(1, 1, 'c1', false),
  ], { origin: 'subagent' })
  h.stop(agent, 1)
  check('includeSubagents=true：子代理也处理', agent.steered.length === 1)
}

// ---- 15. 自定义 mutationTools / checkTools / documentationSuffixes ----
{
  const h = makeHarness()
  createTurnGuard(h.ctx, {
    verifyGate: true,
    mutationTools: ['apply_patch'],
    checkTools: ['run_tests'],
    documentationSuffixes: ['.log'],
  })
  // apply_patch 改动普通文件（自定义 mutationTools 里有它）→ 不豁免，steer
  const events = [
    toolCall(1, 1, 'c1', 'apply_patch', { file_path: 'src/a.js' }),
    toolResult(1, 1, 'c1', false),
  ]
  const agent = makeAgent('s15', events)
  h.stop(agent, 1)
  check('自定义：apply_patch 算 mutation → steer', agent.steered.length === 1, String(agent.steered.length))
  check('自定义：文案点名文件', steerText(agent).includes('src/a.js'))
}
{
  const h = makeHarness()
  createTurnGuard(h.ctx, {
    verifyGate: true,
    mutationTools: ['apply_patch'],
    checkTools: ['run_tests'],
    documentationSuffixes: ['.log'],
  })
  // write 不在自定义 mutationTools 里 → 不算改动，不 steer
  const events = [
    toolCall(1, 1, 'c1', 'write', { file_path: 'src/a.js' }),
    toolResult(1, 1, 'c1', false),
  ]
  const agent = makeAgent('s15b', events)
  h.stop(agent, 1)
  check('自定义：write 不在 mutationTools 里不算改动', agent.steered.length === 0)
}
{
  const h = makeHarness()
  createTurnGuard(h.ctx, {
    verifyGate: true,
    mutationTools: ['apply_patch'],
    checkTools: ['run_tests'],
    documentationSuffixes: ['.log'],
  })
  // apply_patch 改动 + run_tests 成功 → 不 steer
  const events = [
    toolCall(1, 1, 'c1', 'apply_patch', { file_path: 'src/a.js' }),
    toolResult(1, 1, 'c1', false),
    toolCall(1, 2, 'c2', 'run_tests', {}),
    toolResult(1, 2, 'c2', false),
  ]
  const agent = makeAgent('s15c', events)
  h.stop(agent, 1)
  check('自定义：run_tests 算 check，验证后不 steer', agent.steered.length === 0)
}
{
  const h = makeHarness()
  createTurnGuard(h.ctx, {
    verifyGate: true,
    mutationTools: ['apply_patch'],
    checkTools: ['run_tests'],
    documentationSuffixes: ['.log'],
  })
  // 纯 .log 改动（自定义后缀表）→ 豁免
  const events = [
    toolCall(1, 1, 'c1', 'apply_patch', { file_path: 'notes.log' }),
    toolResult(1, 1, 'c1', false),
  ]
  const agent = makeAgent('s15d', events)
  h.stop(agent, 1)
  check('自定义后缀：.log 纯文档改动豁免', agent.steered.length === 0)
}

// ---- 16. 事件来源与轮次归属 ----
{
  // session.events 作为第二来源
  const h = makeHarness()
  createTurnGuard(h.ctx, { verifyGate: true })
  const agent = makeAgent('s16', [
    toolCall(1, 1, 'c1', 'write', { file_path: 'src/a.js' }),
    toolResult(1, 1, 'c1', false),
  ], { useEvents: true })
  h.stop(agent, 1)
  check('events 作为第二来源：照常 steer', agent.steered.length === 1)
}
{
  // 快照完全无 turn 信息：全部视为本轮
  const h = makeHarness()
  createTurnGuard(h.ctx, { verifyGate: true })
  const agent = makeAgent('s16b', [
    { type: 'tool/call', seq: 1, data: { callId: 'c1', name: 'write', arguments: JSON.stringify({ file_path: 'src/a.js' }) } },
    { type: 'tool/result', seq: 2, data: { message: { toolCallId: 'c1', isError: false } } },
  ])
  h.stop(agent, 1)
  check('无 turn 信息：全部视为本轮，照常 steer', agent.steered.length === 1)
}
{
  // 跨轮隔离：上一轮（turn 0）的 write 无验证不算本轮的
  const h = makeHarness()
  createTurnGuard(h.ctx, { verifyGate: true })
  const events = [
    toolCall(0, 1, 'c0', 'write', { file_path: 'old.js' }),
    toolResult(0, 1, 'c0', false),
    tagged(1, 'assistant/message'),
    toolCall(1, 1, 'c1', 'read', { file_path: 'src/a.js' }),
    toolResult(1, 1, 'c1', false),
  ]
  const agent = makeAgent('s16c', events)
  h.stop(agent, 1)
  check('跨轮隔离：上一轮的改动不计入本轮', agent.steered.length === 0, String(agent.steered.length))
}
{
  // seq 区间外的 dispatch 属于别的轮：上一轮 run_code 里的嵌套 write 不算本轮
  const h = makeHarness()
  createTurnGuard(h.ctx, { verifyGate: true })
  const prev = runCodeTurn(0, 1, [(cid) => dispatch(cid, 'write', { file_path: 'old.js' }, false)])
  const curr = [
    tagged(1, 'assistant/message'),
    toolCall(1, 1, 'c1', 'read', { file_path: 'src/a.js' }),
    toolResult(1, 1, 'c1', false),
  ]
  const agent = makeAgent('s16d', [...prev, ...curr])
  h.stop(agent, 1)
  check('seq 区间外 dispatch：上一轮的嵌套改动不算本轮', agent.steered.length === 0, String(agent.steered.length))
}

// ---- 17. 杂项容错 ----
{
  // agent 没有 steer：不抛错
  const h = makeHarness()
  createTurnGuard(h.ctx, { verifyGate: true })
  const agent = { id: 's17', session: { id: 's17', header: { id: 's17', origin: 'user' }, snapshotEvents: () => [] } }
  let threw = false
  try { h.stop(agent, 1) } catch { threw = true }
  check('agent 无 steer：不抛错', !threw && h.warns.length === 0)
}
{
  // signal.aborted：跳过
  const h = makeHarness()
  createTurnGuard(h.ctx, { verifyGate: true })
  const agent = makeAgent('s17b', [
    toolCall(1, 1, 'c1', 'write', { file_path: 'src/a.js' }),
    toolResult(1, 1, 'c1', false),
  ])
  h.stop(agent, 1, { aborted: true })
  check('signal.aborted：跳过不 steer', agent.steered.length === 0)
}
{
  // 无改动的普通轮：不 steer
  const h = makeHarness()
  createTurnGuard(h.ctx, { verifyGate: true })
  const agent = makeAgent('s17c', runCodeTurn(1, 1, [
    (cid) => dispatch(cid, 'read', { file_path: 'src/a.js' }, false),
  ]))
  h.stop(agent, 1)
  check('只读轮：不 steer', agent.steered.length === 0)
}
{
  // 成功的 mutation 在成功 check 之前（已验证）→ 不 steer
  const h = makeHarness()
  createTurnGuard(h.ctx, { verifyGate: true })
  const agent = makeAgent('s17d', [
    toolCall(1, 1, 'c1', 'write', { file_path: 'src/a.js' }),
    toolResult(1, 1, 'c1', false),
    toolCall(1, 2, 'c2', 'pwsh', { command: 'test' }),
    toolResult(1, 2, 'c2', false),
    tagged(1, 'assistant/message'),
  ])
  h.stop(agent, 1)
  check('改动已被验证覆盖：不 steer', agent.steered.length === 0)
}
{
  // applyTurnGuard 是 createTurnGuard 的别名
  const { applyTurnGuard } = await import(new URL('../src/turn-guard.js', import.meta.url).href)
  check('applyTurnGuard 与 createTurnGuard 同一函数', applyTurnGuard === createTurnGuard)
}

// ---- 回归：多步混合时 outcomes 必须按 seq 排序；连错去重不误伤独立失败 ----
{
  // 场景 A：run_code#1 内嵌 write 成功 + pwsh 失败；run_code#2 内嵌 read 成功但自身抛错。
  // read 成功打断末尾连错（参考实现语义）→ 不 unstick；但 c1 的 write 之后没有成功验证 → 证据门打回。
  const h = makeHarness()
  createTurnGuard(h.ctx, { verifyGate: true })
  const events = [
    tagged(1, 'assistant/message'),
    toolCall(1, 1, 'c1', 'run_code', { description: 'x', code: 'x' }),
    dispatch('c1', 'write', { file_path: 'a.js' }, false),
    dispatch('c1', 'pwsh', { command: 'a' }, true),
    toolResult(1, 1, 'c1', true),
    tagged(1, 'assistant/message'),
    toolCall(1, 2, 'c2', 'run_code', { description: 'x', code: 'y' }),
    dispatch('c2', 'read', { file_path: 'b.js' }, false),
    toolResult(1, 2, 'c2', true),
  ]
  const agent = makeAgent('s18a', events)
  h.stop(agent, 1)
  const text = (agent.steered[0]?.content ?? []).map((c) => c.text ?? '').join('')
  check('回归：read 成功打断连错（不误 unstick），证据门仍打回', agent.steered.length === 1 && !text.includes('连续') && text.includes('没有跑过任何成功的验证'), text.slice(0, 80))
}
{
  // 场景 B：两个失败 run_code 后跟一个成功 run_code（最后事件是成功）→ 不 unstick。
  const h = makeHarness()
  createTurnGuard(h.ctx, { verifyGate: true })
  const events = [
    tagged(1, 'assistant/message'),
    toolCall(1, 1, 'c1', 'run_code', { description: 'x', code: 'x' }),
    dispatch('c1', 'pwsh', { command: 'a' }, true),
    toolResult(1, 1, 'c1', true),
    tagged(1, 'assistant/message'),
    toolCall(1, 2, 'c2', 'run_code', { description: 'x', code: 'y' }),
    dispatch('c2', 'pwsh', { command: 'b' }, true),
    toolResult(1, 2, 'c2', true),
    tagged(1, 'assistant/message'),
    toolCall(1, 3, 'c3', 'run_code', { description: 'x', code: 'z' }),
    toolResult(1, 3, 'c3', false),
  ]
  const agent = makeAgent('s18b', events)
  h.stop(agent, 1)
  check('回归：末尾成功后不 unstick（outcomes 按 seq 排序）', agent.steered.length === 0, String(agent.steered.length))
}
{
  // 场景 C：一次失败 dispatch + 同一次 run_code 失败 → 只算 1 次，不 unstick。
  const h = makeHarness()
  createTurnGuard(h.ctx, { verifyGate: true })
  const events = [
    tagged(1, 'assistant/message'),
    toolCall(1, 1, 'c1', 'run_code', { description: 'x', code: 'x' }),
    dispatch('c1', 'pwsh', { command: 'a' }, true),
    toolResult(1, 1, 'c1', true),
  ]
  const agent = makeAgent('s18c', events)
  h.stop(agent, 1)
  check('回归：单次失败去重后不 unstick', agent.steered.length === 0, String(agent.steered.length))
}
// ---- 输出 ----
const failed = results.filter((r) => !r.ok)
for (const r of results) {
  if (!r.ok) process.stdout.write(`FAIL  ${r.name}${r.detail ? ' :: ' + r.detail : ''}\n`)
}
process.stdout.write(`\n${results.length - failed.length}/${results.length} passed\n`)
if (failed.length > 0) process.exitCode = 1
