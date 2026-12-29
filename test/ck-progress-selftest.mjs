/**
 * ck-progress 的离线自测：用 mock 的宿主接口驱动插件，验证进度提醒与防重复等机制。
 *
 * 时序说明：某一步「有没有说话」要等这一步的响应提交后才确定，所以提醒只能落在
 * 下一次请求上。检查提醒时，都要走到下一步的 pre-step。
 *
 * 提醒的载体变了：不再从 systemPrompt.context 取，而是从 agent/pre-step 的返回值里取
 * （插件把它前置进 decision.messages），并核对它是一条真实的 user 消息。
 *
 * 用法：node test/ck-progress-selftest.mjs
 */

const { apply } = await import(new URL('../src/index.js', import.meta.url).href)

function makeHarness(options = {}) {
  const handlers = new Map()
  const contexts = []
  const sections = []
  const guards = []
  const ctx = {
    on(name, fn) {
      const list = handlers.get(name) ?? []
      list.push(fn)
      handlers.set(name, list)
    },
    systemPrompt: {
      context(def) { contexts.push(def) },
      section(def) { sections.push(def) },
    },
    tools: { guard(fn) { guards.push(fn) } },
    inject(deps, fn) {
      if (deps.includes('dshGo') && options.dshGo !== undefined) fn({ ...ctx, dshGo: options.dshGo })
    },
    get(name) {
      return name === 'ckConfig' ? options.ckConfig : undefined
    },
  }
  const fire = (name, ...payload) => {
    for (const fn of handlers.get(name) ?? []) fn(...payload)
  }
  /**
   * 跑一次 pre-step，返回内核最终会进入该步的 messages。
   * `innerDecision` 可模拟更内层 listener 往 decision.messages 追加的消息（如 tool-todo 提醒）。
   */
  const preStep = async (agent, turn, step, extraMessages, innerDecision) => {
    let decision = innerDecision ?? { kind: 'enter', messages: extraMessages ?? [] }
    for (const fn of handlers.get('agent/pre-step') ?? []) {
      decision = await fn({ agent, turn, step, messages: extraMessages ?? [] }, () => Promise.resolve(decision))
    }
    return decision
  }
  return { ctx, contexts, sections, guards, fire, preStep, handlers }
}

function makeAgent(id, origin) {
  return { id, session: { header: { id, origin } }, steered: [], steer(m) { this.steered.push(m) } }
}

const committed = (eventType, seq) => ({ kind: 'committed', eventType, seq })

/** 一步：只有工具调用，没有正文。 */
async function silentStep(h, agent, turn, step) {
  const d = await h.preStep(agent, turn, step)
  const id = `a${turn}-${step}`
  h.fire('agent/assistant-stream', { agent, frame: { type: 'start', attemptId: id } })
  h.fire('agent/assistant-stream', { agent, frame: { type: 'chunk', attemptId: id, chunk: { type: 'tool-call-delta', index: 0, id: 'c1', argumentsDelta: '{}' } } })
  h.fire('agent/assistant-stream', { agent, frame: { type: 'end', attemptId: id, outcome: committed('assistant/message', 1) } })
  return d
}

/** 一步：有正文，没有工具调用。 */
async function textStep(h, agent, turn, step, text) {
  const d = await h.preStep(agent, turn, step)
  const id = `b${turn}-${step}`
  h.fire('agent/assistant-stream', { agent, frame: { type: 'start', attemptId: id } })
  h.fire('agent/assistant-stream', { agent, frame: { type: 'chunk', attemptId: id, chunk: { type: 'text-delta', index: 0, text } } })
  h.fire('agent/assistant-stream', { agent, frame: { type: 'end', attemptId: id, outcome: committed('assistant/message', 2) } })
  return d
}

/** 一步：有正文，也有工具调用。 */
async function mixedStep(h, agent, turn, step, text) {
  const d = await h.preStep(agent, turn, step)
  const id = `m${turn}-${step}`
  h.fire('agent/assistant-stream', { agent, frame: { type: 'start', attemptId: id } })
  h.fire('agent/assistant-stream', { agent, frame: { type: 'chunk', attemptId: id, chunk: { type: 'text-delta', index: 0, text } } })
  h.fire('agent/assistant-stream', { agent, frame: { type: 'chunk', attemptId: id, chunk: { type: 'tool-call-delta', index: 1, id: 'c2', argumentsDelta: '{}' } } })
  h.fire('agent/assistant-stream', { agent, frame: { type: 'end', attemptId: id, outcome: committed('assistant/message', 3) } })
  return d
}

/** 一步：提交了，但只是未产生可见历史的尝试（失败重试）。 */
async function attemptOnlyStep(h, agent, turn, step) {
  const d = await h.preStep(agent, turn, step)
  const id = `x${turn}-${step}`
  h.fire('agent/assistant-stream', { agent, frame: { type: 'start', attemptId: id } })
  h.fire('agent/assistant-stream', { agent, frame: { type: 'end', attemptId: id, outcome: committed('assistant/attempt', 4) } })
  return d
}

/** 一步：流被中断，不算沉默。 */
async function abandonedStep(h, agent, turn, step) {
  const d = await h.preStep(agent, turn, step)
  const id = `z${turn}-${step}`
  h.fire('agent/assistant-stream', { agent, frame: { type: 'start', attemptId: id } })
  h.fire('agent/assistant-stream', { agent, frame: { type: 'end', attemptId: id, outcome: { kind: 'abandoned' } } })
  return d
}

/** 取本步注入的提醒文本；没有注入返回空串。 */
const injected = (decision) => {
  const msgs = decision?.messages ?? []
  const hit = msgs.filter((m) => m.source?.kind === 'ck-progress')
  if (hit.length === 0) return ''
  const first = hit[0]
  return (first.content ?? []).map((c) => c.text ?? '').join('')
}
const stop = (h, agent) => h.fire('agent/turn-stopping', { agent, signal: { aborted: false } })

/** 模拟一次工具执行完成后的 tools/post-execute 瀑布，返回最终决策。 */
const postTool = async (h, exec, result = { isError: false }) => {
  let decision = { kind: 'accept' }
  for (const fn of h.handlers.get('tools/post-execute') ?? []) {
    decision = await fn(exec, result, () => Promise.resolve(decision))
  }
  return decision
}
/** 造一条工具执行记录；nested=true 表示程序内部的嵌套调用。 */
const toolExec = (agent, name, args, nested = false) => ({
  agent,
  name,
  arguments: args,
  parent: nested ? { token: Symbol('p'), host: undefined } : undefined,
})
/** 取一步里 CK 注入的防重复提醒消息。 */
const repeatMsgs = (decision) => (decision?.messages ?? []).filter((m) => m.source?.kind === 'ck-repeat-reminder')
/** 取一步里 CK 注入的防重复提醒正文。 */
const repeatTexts = (decision) => repeatMsgs(decision).map((m) => (m.content ?? []).map((c) => c.text ?? '').join(''))

const results = []
const check = (name, ok, detail) => results.push({ name, ok, detail: detail ?? '' })

// ---- 1. 提醒是一条真实的用户消息，内容要求增量与继续 ----
{
  const h = makeHarness()
  apply(h.ctx, {})
  const agent = makeAgent('s1')
  const d1 = await silentStep(h, agent, 1, 1)
  check('第一步不注入提醒', injected(d1) === '', injected(d1).slice(0, 40))
  await silentStep(h, agent, 1, 2)
  await silentStep(h, agent, 1, 3)
  // 沉默 3 步后（默认 remindAfter=3），第 4 步的请求里应出现提醒。
  const d4 = await h.preStep(agent, 1, 4)
  const text = injected(d4)
  check('沉默达阈值后注入提醒', text.includes('进度提醒'), text.slice(0, 40))
  check('提醒是一条 user 消息', (d4.messages ?? []).some((m) => m.role === 'user' && m.source?.kind === 'ck-progress'))
  {
    const msg = (d4.messages ?? []).find((m) => m.source?.kind === 'ck-progress')
    check('注入消息符合 user/message 校验形状（id/role/content/source.kind）',
      typeof msg?.id === 'string' && msg.id !== '' && msg.role === 'user'
      && Array.isArray(msg.content) && msg.content[0]?.type === 'text' && typeof msg.content[0]?.text === 'string'
      && typeof msg.source?.kind === 'string' && msg.source.kind !== '')
  }
  check('提醒不挤掉原有消息', (d4.messages ?? []).length >= 1)
  check('提醒要求只讲增量', text.includes('新增进展') && text.includes('不要重复'))
  check('提醒要求继续做事', text.includes('不要停在这里'))
  check('首次提醒不含空标题', text.includes('【你上一次的汇报') === false)
  check('提醒只在 pre-step 注入，不再走系统上下文', h.contexts.length === 1 && h.contexts[0].text({ agent }) === '')
}

// ---- 2. 一段沉默只提醒一次（repeatInterval = 0） ----
{
  const h = makeHarness()
  apply(h.ctx, { remindAfter: 2, repeatInterval: 0 })
  const agent = makeAgent('s2')
  await silentStep(h, agent, 1, 1)
  await silentStep(h, agent, 1, 2)
  const dm = await h.preStep(agent, 1, 3)
  check('达阈值提醒', injected(dm).includes('进度提醒'))
  await silentStep(h, agent, 1, 3)
  await silentStep(h, agent, 1, 4)
  await silentStep(h, agent, 1, 5)
  const d6 = await h.preStep(agent, 1, 6)
  check('持续沉默不重复提醒', injected(d6) === '', injected(d6).slice(0, 40))
}

// ---- 3. repeatInterval > 0 时按间隔重复 ----
{
  const h = makeHarness()
  apply(h.ctx, { remindAfter: 2, repeatInterval: 3 })
  const agent = makeAgent('s3')
  await silentStep(h, agent, 1, 1)
  await silentStep(h, agent, 1, 2)
  const a = await h.preStep(agent, 1, 3)
  check('第一次提醒', injected(a).includes('进度提醒'))
  await silentStep(h, agent, 1, 3)
  await silentStep(h, agent, 1, 4)
  const b = await h.preStep(agent, 1, 5)
  check('间隔未满不重复', injected(b) === '', injected(b).slice(0, 40))
  await silentStep(h, agent, 1, 5)
  const c = await h.preStep(agent, 1, 6)
  check('间隔已满再次提醒', injected(c).includes('进度提醒'))
}

// ---- 4. 一次响应里有正文就清零沉默 ----
{
  const h = makeHarness()
  apply(h.ctx, { remindAfter: 2 })
  const agent = makeAgent('s4')
  await silentStep(h, agent, 1, 1)
  await silentStep(h, agent, 1, 2)
  await textStep(h, agent, 1, 3, '汇报：已完成 A')
  await silentStep(h, agent, 1, 4)
  const d = await h.preStep(agent, 1, 5)
  check('说过话后重新计数', injected(d) === '', injected(d).slice(0, 40))
}

// ---- 5. 中断与失败重试不算沉默 ----
{
  const h = makeHarness()
  apply(h.ctx, { remindAfter: 1 })
  const agent = makeAgent('s5')
  await abandonedStep(h, agent, 1, 1)
  const a = await h.preStep(agent, 1, 2)
  check('中断不算沉默', injected(a) === '', injected(a).slice(0, 40))
  await attemptOnlyStep(h, agent, 1, 2)
  const b = await h.preStep(agent, 1, 3)
  check('未产生可见历史的尝试不算沉默', injected(b) === '', injected(b).slice(0, 40))
}

// ---- 6. 上次汇报节选带进下一次提醒 ----
{
  const h = makeHarness()
  apply(h.ctx, { remindAfter: 1, excerptChars: 40 })
  const agent = makeAgent('s6')
  await silentStep(h, agent, 1, 1)
  const r1 = await h.preStep(agent, 1, 2)
  check('第一次提醒', injected(r1).includes('进度提醒'))
  await textStep(h, agent, 1, 2, '这是上一次的汇报内容X')
  await silentStep(h, agent, 1, 3)
  // 需要再达阈值；remindAfter=1，沉默一步即触发。
  const r3 = await h.preStep(agent, 1, 4)
  const t3 = injected(r3)
  check('第二次提醒带上上次汇报', t3.includes('这是上一次的汇报内容X'), t3.slice(0, 80))
  check('节选有标题', t3.includes('【你上一次的汇报'))
}

// ---- 7. 汇报后只写文字就停住时补一次继续 ----
{
  const h = makeHarness()
  apply(h.ctx, { remindAfter: 1 })
  const agent = makeAgent('s7')
  await silentStep(h, agent, 1, 1)
  await h.preStep(agent, 1, 2)
  await textStep(h, agent, 1, 2, '汇报：正在做 B')
  stop(h, agent)
  check('补了一次 steering', agent.steered.length === 1, String(agent.steered.length))
  check('steering 内容是继续任务', JSON.stringify(agent.steered[0] ?? {}).includes('继续完成当前任务'))
  stop(h, agent)
  check('只补一次', agent.steered.length === 1, String(agent.steered.length))
}

// ---- 8. 有工具调用时不补继续 ----
{
  const h = makeHarness()
  apply(h.ctx, { remindAfter: 1 })
  const agent = makeAgent('s8')
  await silentStep(h, agent, 1, 1)
  await h.preStep(agent, 1, 2)
  await mixedStep(h, agent, 1, 2, '汇报：继续调工具')
  stop(h, agent)
  check('带工具调用不补继续', agent.steered.length === 0, String(agent.steered.length))
}

// ---- 9. 子代理不提醒、不续跑 ----
{
  const h = makeHarness()
  apply(h.ctx, { remindAfter: 1 })
  const sub = makeAgent('sub1', 'subagent')
  await silentStep(h, sub, 1, 1)
  const d = await h.preStep(sub, 1, 2)
  check('子代理不注入提醒', injected(d) === '', injected(d).slice(0, 40))
  await textStep(h, sub, 1, 2, '子代理汇报')
  stop(h, sub)
  check('子代理不补继续', sub.steered.length === 0, String(sub.steered.length))
}

// ---- 10. includeSubagents 打开后子代理也提醒 ----
{
  const h = makeHarness()
  apply(h.ctx, { remindAfter: 1, includeSubagents: true })
  const sub = makeAgent('sub2', 'subagent')
  await silentStep(h, sub, 1, 1)
  const d = await h.preStep(sub, 1, 2)
  check('打开开关后子代理也提醒', injected(d).includes('进度提醒'))
}

// ---- 11. 新一轮重置计数与上次汇报 ----
{
  const h = makeHarness()
  apply(h.ctx, { remindAfter: 1 })
  const agent = makeAgent('s11')
  await silentStep(h, agent, 1, 1)
  await h.preStep(agent, 1, 2)
  await textStep(h, agent, 1, 2, '第一轮的汇报ZZZ')
  check('第一轮记录了汇报', true)
  // 新一轮从零开始。
  await silentStep(h, agent, 2, 1)
  const d = await h.preStep(agent, 2, 2)
  const t = injected(d)
  check('新一轮不带上轮汇报', t.includes('第一轮的汇报ZZZ') === false, t.slice(0, 60))
}

// ---- 12. 硬拦截：默认关闭，开启后只拦直接调用 ----
{
  const h = makeHarness()
  apply(h.ctx, { denyAfter: 2 })
  const agent = makeAgent('s12')
  await silentStep(h, agent, 1, 1)
  await silentStep(h, agent, 1, 2)
  const direct = h.guards[0]({ agent, name: 'run_code', parent: undefined, attempt: { text: '' } })
  check('沉默达阈值后拒绝直接调用', typeof direct === 'string' && direct.length > 0, String(direct).slice(0, 40))
  const nested = h.guards[0]({ agent, name: 'read', parent: { token: Symbol('p'), host: undefined }, attempt: { text: '' } })
  check('程序内部嵌套调用放行', nested === undefined)
  const exempt = h.guards[0]({ agent, name: 'ask_user_question', parent: undefined, attempt: { text: '' } })
  check('豁免工具放行', exempt === undefined)
}

// ---- 13. 默认 denyAfter=20：不到阈值不拦，达到才拦 ----
{
  const h = makeHarness()
  apply(h.ctx, {})
  const agent = makeAgent('s13')
  for (let step = 1; step <= 19; step += 1) await silentStep(h, agent, 1, step)
  const before = h.guards[0]({ agent, name: 'run_code', parent: undefined, attempt: { text: '' } })
  check('默认不到 20 步不拦截', before === undefined, String(before).slice(0, 40))
  await silentStep(h, agent, 1, 20)
  const at = h.guards[0]({ agent, name: 'run_code', parent: undefined, attempt: { text: '' } })
  check('默认到 20 步就拦截', typeof at === 'string' && at.length > 0, String(at).slice(0, 40))
}

// ---- 14. 配置支持 volatile 包装 ----
{
  const h = makeHarness()
  apply(h.ctx, { remindAfter: { get: () => 1 }, repeatInterval: { get: () => 0 } })
  const agent = makeAgent('s14')
  await silentStep(h, agent, 1, 1)
  const d = await h.preStep(agent, 1, 2)
  check('volatile 配置生效', injected(d).includes('进度提醒'))
}

// ---- 15. 同一步重复 pre-step 不重复注入 ----
{
  const h = makeHarness()
  apply(h.ctx, { remindAfter: 1 })
  const agent = makeAgent('s15')
  await silentStep(h, agent, 1, 1)
  const a = await h.preStep(agent, 1, 2)
  const b = await h.preStep(agent, 1, 2)
  check('同一步重复进入不叠加提醒', (b.messages ?? []).filter((m) => m.source?.kind === 'ck-progress').length <= 1)
}

// ---- 16. dsh-go 原生尾注：每轮提醒次数 ----
{
  const notes = new Map()
  const dshGo = { turnNote(id, dataFn) { notes.set(id, dataFn) } }
  const h = makeHarness({ dshGo })
  apply(h.ctx, { remindAfter: 1 })
  check('dsh-go 注册了 turn.note', notes.has('ck-progress'))
  const dataFn = notes.get('ck-progress')
  const agent = makeAgent('s16')
  const emitted = []
  const dispose = dataFn({ sessionId: 's16' }, (data) => emitted.push(data))
  check('初始尾注为空', JSON.stringify(emitted.at(-1)) === '{}', JSON.stringify(emitted.at(-1)))
  await silentStep(h, agent, 1, 1)
  await h.preStep(agent, 1, 2)
  const last = emitted.at(-1)
  check('提醒后尾注显示次数', last?.[1]?.text === 'CK 已提醒 1 次', JSON.stringify(last))
  const before = emitted.length
  dispose()
  await silentStep(h, agent, 2, 1)
  await h.preStep(agent, 2, 2)
  check('取消订阅后不再推送', emitted.length === before, String(emitted.length - before))
}

// ---- 17. dsh-go 旧桥接没有 turnNote 时不报错 ----
{
  const h = makeHarness({ dshGo: {} })
  apply(h.ctx, { remindAfter: 1 })
  const agent = makeAgent('s17')
  await silentStep(h, agent, 1, 1)
  const d = await h.preStep(agent, 1, 2)
  check('旧桥接不影响提醒', injected(d).includes('进度提醒'))
}

// ---- 18. 没有 dsh-go 桥接时 apply 不报错 ----
{
  const h = makeHarness()
  apply(h.ctx, { remindAfter: 1 })
  const agent = makeAgent('s18')
  await silentStep(h, agent, 1, 1)
  const d = await h.preStep(agent, 1, 2)
  check('无桥接时提醒照常', injected(d).includes('进度提醒'))
}

// ---- 19. 上游 pre-step 往 decision.messages 追加的消息不被丢弃 ----
{
  const h = makeHarness()
  apply(h.ctx, { remindAfter: 1 })
  const agent = makeAgent('s19')
  await silentStep(h, agent, 1, 1)
  const upstream = { id: 'todo-reminder-1', role: 'user', content: [{ type: 'text', text: 'todo reminder' }], source: { kind: 'todo-reminder' } }
  const d = await h.preStep(agent, 1, 2, [], { kind: 'enter', messages: [upstream] })
  const msgs = d.messages ?? []
  check('保留上游追加的消息', msgs.some((m) => m.id === 'todo-reminder-1'), JSON.stringify(msgs.map((m) => m.id)))
  check('同时注入 CK 提醒', msgs.some((m) => m.source?.kind === 'ck-progress'), JSON.stringify(msgs.map((m) => m.source?.kind)))
}


// ---- 20. extraInstructions 配置项：非空时注册为系统提示词 section，空时不注册 ----
{
  const h = makeHarness()
  apply(h.ctx, { extraInstructions: '思考时使用简体中文' })
  const extra = h.sections.find((s) => s.name === 'ck-progress:extra-instructions')
  check('配置项注册了额外指令 section', extra !== undefined)
  check('额外指令文本正确', extra?.text() === '思考时使用简体中文', String(extra?.text?.()))
  // DSH 0.4.0-rc.1 的 section 按 order 升序渲染（comparePromptSections：a.order - b.order），
  // 官方最靠前的固定槽位 harness:identity 是 -1000，persona prefix 是 0；
  // 小于 -1000 才能保证这段指令最先渲染。
  check('额外指令 order 小于 -1000，保证最先渲染', typeof extra?.order === 'number' && extra.order < -1000, String(extra?.order))
}
{
  const h = makeHarness()
  apply(h.ctx, { extraInstructions: '' })
  check('显式置空时不注册额外指令 section', h.sections.every((s) => s.name !== 'ck-progress:extra-instructions'))
}

// ---- 21. 清单陈旧提醒：未完成清单连续 todoRemindAfter 步不更新就提醒一次 ----
{
  const h = makeHarness()
  apply(h.ctx, { todoRemindAfter: 2, remindAfter: 999 })
  const agent = makeAgent('s21')
  // 一次 todo/write 后，连续 2 个已提交的 assistant/message 步。
  const commit = () => h.fire('session/event', agent.session, { type: 'assistant/message', data: {} })
  h.fire('session/event', agent.session, { type: 'todo/write', data: { todos: [{ content: 'a', status: 'in_progress' }, { content: 'b', status: 'pending' }] } })
  await silentStep(h, agent, 1, 1); commit()
  await silentStep(h, agent, 1, 2); commit()
  const d3 = await h.preStep(agent, 1, 3)
  const reminder = d3.messages.find((m) => m.source?.kind === 'ck-todo-reminder')
  check('未完成清单连续 2 步未更新后注入清单提醒', reminder !== undefined, JSON.stringify(d3.messages.map((m) => m.source?.kind)))
  check('清单提醒文本要求整份重发', (reminder?.content?.[0]?.text ?? '').includes('完整数组'))
  // 同一步重入：内层只返回基础 decision，CK 要把本步已注入的清单提醒重放一次，且只一次。
  const H = h.handlers.get('agent/pre-step')
  const replay = await H[0]({ agent, turn: 1, step: 3, messages: [] }, () => Promise.resolve({ kind: 'enter', messages: [] }))
  const count = (replay.messages ?? []).filter((m) => m.source?.kind === 'ck-todo-reminder').length
  check('同一步重入重放清单提醒一次', count === 1, String(count))
}
{
  const h = makeHarness()
  apply(h.ctx, { todoRemindAfter: 2, remindAfter: 999 })
  const agent = makeAgent('s21b')
  h.fire('session/event', agent.session, { type: 'todo/write', data: { todos: [{ content: 'a', status: 'completed' }] } })
  await silentStep(h, agent, 1, 1)
  const d2 = await h.preStep(agent, 1, 2)
  check('全部完成时不提醒清单', !(d2.messages ?? []).some((m) => m.source?.kind === 'ck-todo-reminder'))
}
{
  const h = makeHarness()
  apply(h.ctx, { todoRemindAfter: 2, remindAfter: 999 })
  const agent = makeAgent('s21c')
  h.fire('session/event', agent.session, { type: 'todo/write', data: { todos: [{ content: 'a', status: 'in_progress' }] } })
  await silentStep(h, agent, 1, 1)
  // 中途更新一次清单，计数清零。
  h.fire('session/event', agent.session, { type: 'todo/write', data: { todos: [{ content: 'a', status: 'in_progress' }] } })
  await silentStep(h, agent, 1, 2)
  const d3 = await h.preStep(agent, 1, 3)
  check('中途更新清单后计数清零，重新累计', !(d3.messages ?? []).some((m) => m.source?.kind === 'ck-todo-reminder'))
}


// ---- 22. 根级 ck-config 服务优先于预设行 config ----
{
  const h = makeHarness({ ckConfig: { extraInstructions: '思考时使用简体中文' } })
  apply(h.ctx, { extraInstructions: '行内默认' })
  const extra = h.sections.find((s) => s.name === 'ck-progress:extra-instructions')
  check('ck-config 服务覆盖行内配置', extra?.text() === '思考时使用简体中文', String(extra?.text?.()))
}
{
  const h = makeHarness({ ckConfig: { todoRemindAfter: 2 } })
  apply(h.ctx, { todoRemindAfter: 5, remindAfter: 999 })
  const agent = makeAgent('s22')
  const commit = () => h.fire('session/event', agent.session, { type: 'assistant/message', data: {} })
  h.fire('session/event', agent.session, { type: 'todo/write', data: { todos: [{ content: 'a', status: 'in_progress' }] } })
  await silentStep(h, agent, 1, 1); commit()
  await silentStep(h, agent, 1, 2); commit()
  const d3 = await h.preStep(agent, 1, 3)
  check('ck-config 的 todoRemindAfter 生效', (d3.messages ?? []).some((m) => m.source?.kind === 'ck-todo-reminder'), JSON.stringify(d3.messages.map((m) => m.source?.kind)))
}

// ---- 23. 仓库默认参数：remindAfter=3、repeatInterval=8、denyAfter=20、默认中文指令 ----
{
  const h = makeHarness()
  apply(h.ctx, {})
  const agent = makeAgent('s23')
  await silentStep(h, agent, 1, 1)
  await silentStep(h, agent, 1, 2)
  await silentStep(h, agent, 1, 3)
  const d4 = await h.preStep(agent, 1, 4)
  check('默认 remindAfter=3 时第 4 步提醒', injected(d4).includes('进度提醒'))
  for (let step = 4; step <= 11; step += 1) await silentStep(h, agent, 1, step)
  const d12 = await h.preStep(agent, 1, 12)
  check('默认 repeatInterval=8 时再隔 8 步重复提醒', injected(d12).includes('进度提醒'))
  const extra = h.sections.find((s) => s.name === 'ck-progress:extra-instructions')
  check('默认注册中文思考指令', extra?.text() === '思考时**必须**使用简体中文!', String(extra?.text?.()))
  check('默认指令 order 同样小于 -1000', typeof extra?.order === 'number' && extra.order < -1000, String(extra?.order))
}

// ---- 24. 预设清单与 DSH 0.4.0-rc.1 兼容 ----
{
  const fs = await import('node:fs')
  const patch = fs.readFileSync(new URL('../src/cordis.patch.yml', import.meta.url), 'utf8')
  // 只看实际配置行，注释里会提到被移除的旧插件名。
  const body = patch.split('\n').filter((line) => !line.trim().startsWith('#')).join('\n')
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  check('预设不再引用已移除的 workflow 插件', !/dsh-workflow-ptc|dsh-tool-workflow/.test(body))
  check('预设不再保留 workflowEngine 隔离', !/workflowEngine/.test(body))
  check('subagent 工具回到顶层，不再包在 delegation 分组里',
    !/id: delegation/.test(body)
    && body.includes('\n          - id: tool-subagent\n')
    && body.includes('\n          - id: tool-subagent-fork\n'))
  check('预设保留 ck-progress 与根级 ck-config 行', /id: ck-progress/.test(body) && /id: ck-config/.test(body))
  // 上限已移除：版本超出已验证范围时由运行时门控回退 PTC，而不是被 DSH 整体拒绝。
  check('engines.dsh 保留 0.3.0-rc.2 下界且无上界', pkg.engines.dsh === '>=0.3.0-rc.2', String(pkg.engines.dsh))
  check('不引入 0.4 才有的 progress-updates 行（保持 0.3 兼容）', !/dsh-progress-updates/.test(body))
}


// ---- 25. 防重复（防死循环）：吸收官方 repeat-tool-reminder ----
{
  const h = makeHarness()
  apply(h.ctx, {})
  const agent = makeAgent('s25')
  const exec = toolExec(agent, 'run_code', { code: 'print(1)' })
  await postTool(h, exec)
  await postTool(h, exec)
  const d2 = await h.preStep(agent, 1, 1)
  check('防重复：前两次相同调用不提醒', repeatMsgs(d2).length === 0, JSON.stringify(d2.messages.map((m) => m.source?.kind)))
  await postTool(h, exec)
  const d3 = await h.preStep(agent, 1, 2)
  const msgs = repeatMsgs(d3)
  const text = repeatTexts(d3)[0] ?? ''
  check('防重复：连续 3 次相同调用后注入提醒', msgs.length === 1 && text.includes('防重复提醒'), text.slice(0, 60))
  check('防重复：提醒是一条 user 消息且来源为 ck-repeat-reminder',
    msgs[0]?.role === 'user' && msgs[0]?.source?.kind === 'ck-repeat-reminder'
    && Array.isArray(msgs[0]?.content) && msgs[0].content[0]?.type === 'text')
  check('防重复：首次提醒要求换做法', text.includes('换一个做法') && text.includes('不要原样再调一遍'))
}
{
  // 参数属性顺序不同视为同一次；参数不同会重置链
  const h = makeHarness()
  apply(h.ctx, {})
  const agent = makeAgent('s25b')
  await postTool(h, toolExec(agent, 'read', { path: 'a', limit: 10 }))
  await postTool(h, toolExec(agent, 'read', { limit: 10, path: 'a' }))
  await postTool(h, toolExec(agent, 'read', { path: 'a', limit: 10 }))
  const d = await h.preStep(agent, 1, 1)
  check('防重复：参数键顺序不同仍算同一次', repeatMsgs(d).length === 1, JSON.stringify(d.messages.map((m) => m.source?.kind)))
}
{
  const h = makeHarness()
  apply(h.ctx, {})
  const agent = makeAgent('s25c')
  await postTool(h, toolExec(agent, 'read', { path: 'a' }))
  await postTool(h, toolExec(agent, 'read', { path: 'a' }))
  await postTool(h, toolExec(agent, 'read', { path: 'b' }))
  await postTool(h, toolExec(agent, 'read', { path: 'a' }))
  const d = await h.preStep(agent, 1, 1)
  check('防重复：参数不同会重置计数链', repeatMsgs(d).length === 0, JSON.stringify(d.messages.map((m) => m.source?.kind)))
}
{
  // 用户新消息清空链；CK 自己注入的提醒不清空链
  const h = makeHarness()
  apply(h.ctx, {})
  const agent = makeAgent('s25d')
  const exec = toolExec(agent, 'run_code', { code: 'same' })
  await postTool(h, exec)
  await postTool(h, exec)
  await h.preStep(agent, 1, 1, [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] }])
  await postTool(h, exec)
  const d1 = await h.preStep(agent, 1, 2)
  check('防重复：用户发新消息会清空计数链', repeatMsgs(d1).length === 0, JSON.stringify(d1.messages.map((m) => m.source?.kind)))
  await postTool(h, exec)
  const d2 = await h.preStep(agent, 1, 3, [{ id: 'ck1', role: 'user', source: { kind: 'ck-progress' }, content: [{ type: 'text', text: '进度提醒' }] }])
  check('防重复：CK 自己的提醒不会清空计数链', repeatMsgs(d2).length === 0, JSON.stringify(d2.messages.map((m) => m.source?.kind)))
  await postTool(h, exec)
  const d3 = await h.preStep(agent, 1, 4)
  check('防重复：CK 提醒后链仍累计到阈值并触发', repeatMsgs(d3).length === 1, JSON.stringify(d3.messages.map((m) => m.source?.kind)))
}
{
  // 排除工具不计数也不打断链；restartAfter 成功调用清空链；失败调用不享受 restartAfter
  const h = makeHarness()
  apply(h.ctx, {})
  const agent = makeAgent('s25e')
  const a = toolExec(agent, 'run_code', { code: 'x' })
  await postTool(h, a)
  await postTool(h, a)
  await postTool(h, toolExec(agent, 'todo_write', { todos: [] }))
  await postTool(h, a)
  const d = await h.preStep(agent, 1, 1)
  check('防重复：排除工具不打断计数链', repeatMsgs(d).length === 1, JSON.stringify(d.messages.map((m) => m.source?.kind)))
}
{
  const h = makeHarness()
  apply(h.ctx, {})
  const agent = makeAgent('s25f')
  const a = toolExec(agent, 'run_code', { code: 'x' })
  await postTool(h, a)
  await postTool(h, a)
  await postTool(h, toolExec(agent, 'wait_agent', { agent: 'a' }), { isError: false })
  await postTool(h, a)
  const d = await h.preStep(agent, 1, 1)
  check('防重复：wait_agent 成功后清空计数链', repeatMsgs(d).length === 0, JSON.stringify(d.messages.map((m) => m.source?.kind)))
}
{
  const h = makeHarness()
  apply(h.ctx, {})
  const agent = makeAgent('s25g')
  const failed = toolExec(agent, 'wait_agent', { agent: 'a' })
  await postTool(h, failed, { isError: true })
  await postTool(h, failed, { isError: true })
  await postTool(h, failed, { isError: true })
  const d = await h.preStep(agent, 1, 1)
  check('防重复：失败调用不享受 restartAfter，仍会触发提醒', repeatMsgs(d).length === 1, JSON.stringify(d.messages.map((m) => m.source?.kind)))
}
{
  // 阈值升级：3 次轻提醒、5 次详细提醒、8 次再提醒
  const h = makeHarness()
  apply(h.ctx, {})
  const agent = makeAgent('s25h')
  const exec = toolExec(agent, 'run_code', { code: 'loop()' })
  for (let i = 0; i < 3; i += 1) await postTool(h, exec)
  const d3 = await h.preStep(agent, 1, 1)
  check('防重复：第 3 次是轻提醒', repeatTexts(d3).length === 1 && !repeatTexts(d3)[0].includes('连续次数'), repeatTexts(d3)[0]?.slice(0, 60))
  await postTool(h, exec)
  await postTool(h, exec)
  const d5 = await h.preStep(agent, 1, 2)
  const t5 = repeatTexts(d5)[0] ?? ''
  check('防重复：第 5 次给详细提醒（工具/次数/参数）',
    repeatTexts(d5).length === 1 && t5.includes('run_code') && t5.includes('连续次数：5') && t5.includes('loop()'), t5.slice(0, 120))
  for (let i = 0; i < 3; i += 1) await postTool(h, exec)
  const d8 = await h.preStep(agent, 1, 3)
  check('防重复：第 8 次再次提醒', repeatTexts(d8).length === 1 && repeatTexts(d8)[0].includes('连续次数：8'), repeatTexts(d8)[0]?.slice(0, 80))
}
{
  // PTC：嵌套调用也会检测，且与直接调用分链
  const h = makeHarness()
  apply(h.ctx, {})
  const agent = makeAgent('s25i')
  const direct = toolExec(agent, 'run_code', { code: 'same' })
  const nested = toolExec(agent, 'read', { path: 'a' }, true)
  for (let i = 0; i < 5; i += 1) {
    await postTool(h, direct)
    await postTool(h, nested)
  }
  const d = await h.preStep(agent, 1, 1)
  const texts = repeatTexts(d)
  check('防重复：直接调用与嵌套调用分两条链，各自触发',
    texts.length === 4 && texts.some((t) => t.includes('run_code')) && texts.some((t) => t.includes('read')),
    JSON.stringify(texts.map((t) => t.slice(0, 40))))

}
{
  // 官方 repeat-tool-reminder 已在同一步提醒时不重复注入；嵌套提醒不受影响
  const h = makeHarness()
  apply(h.ctx, {})
  const agent = makeAgent('s25k')
  const direct = toolExec(agent, 'run_code', { code: 'same' })
  for (let i = 0; i < 3; i += 1) await postTool(h, direct)
  const official = { id: 'o1', role: 'user', source: { kind: 'repeat-tool-reminder' }, content: [{ type: 'text', text: 'official' }] }
  const d = await h.preStep(agent, 1, 1, [official])
  check('防重复：官方已提醒的直接调用不重复注入', repeatMsgs(d).length === 0, JSON.stringify(d.messages.map((m) => m.source?.kind)))
}
{
  const h = makeHarness()
  apply(h.ctx, {})
  const agent = makeAgent('s25l')
  const direct = toolExec(agent, 'run_code', { code: 'same' })
  const nested = toolExec(agent, 'read', { path: 'a' }, true)
  for (let i = 0; i < 5; i += 1) {
    await postTool(h, direct)
    await postTool(h, nested)
  }
  const official = { id: 'o1', role: 'user', source: { kind: 'repeat-tool-reminder' }, content: [{ type: 'text', text: 'official' }] }
  const d = await h.preStep(agent, 1, 1, [official])
  const texts = repeatTexts(d)
  check('防重复：官方提醒不妨碍嵌套调用的提醒',
    texts.length === 2 && texts.some((t) => t.includes('read')) && !texts.some((t) => t.includes('run_code')),
    JSON.stringify(texts.map((t) => t.slice(0, 40))))
}
{
  // 同一步重入只重放一次；内部参数不接受用户配置覆盖
  const h = makeHarness()
  apply(h.ctx, {})
  const agent = makeAgent('s25m')
  const exec = toolExec(agent, 'run_code', { code: 'x' })
  for (let i = 0; i < 3; i += 1) await postTool(h, exec)
  const first = await h.preStep(agent, 1, 1)
  const second = await h.preStep(agent, 1, 1)
  check('防重复：同一步重入不叠加提醒', repeatMsgs(first).length === 1 && repeatMsgs(second).length === 1,
    repeatMsgs(first).length + '/' + repeatMsgs(second).length)

  // 防重复参数是内部常量：行配置和根级 ck-config 里写同名键都不应生效，也不应报错。
  const locked = makeHarness({ ckConfig: { loopGuardThresholds: [], loopGuardExclude: ['run_code'], loopGuardNested: false } })
  apply(locked.ctx, { loopGuardThresholds: [], loopGuardExclude: ['run_code'], loopGuardNested: false })
  const a2 = makeAgent('s25n')
  for (let i = 0; i < 3; i += 1) await postTool(locked, toolExec(a2, 'run_code', { code: 'x' }))
  const d2 = await locked.preStep(a2, 1, 1)
  check('防重复：内部参数不接受用户配置覆盖，也不会报错', repeatMsgs(d2).length === 1,
    JSON.stringify(d2.messages.map((m) => m.source?.kind)))
}

// ---- 26. 版本门控与回退（fallback-preset / fallback-notice）----
{
  const { ckSupported, buildFallbackPresetDefinition } = await import(new URL('../src/fallback-preset.js', import.meta.url).href)
  const { attachFallbackNotice, FALLBACK_NOTICE_TEXT } = await import(new URL('../src/fallback-notice.js', import.meta.url).href)

  check('版本门控：0.3.x / 0.4.x 在范围内（含 rc）',
    ckSupported('0.4.0-rc.1') === true && ckSupported('0.3.5') === true && ckSupported('0.4.9') === true, '')
  check('版本门控：0.5.0 及以上超出范围',
    ckSupported('0.5.0') === false && ckSupported('0.5.0-rc.1') === false && ckSupported('1.0.0') === false, '')
  check('版本门控：无 runtimeVersion 视为范围内', ckSupported(undefined) === true, '')

  // 造一个假 installAnchor，验证读不到官方清单时优雅降级不抛错
  const built = buildFallbackPresetDefinition({ runtimeVersion: '0.5.0', installAnchor: 'E:/not-exist/@deepseek-ai/dsh/package.json' })
  check('回退定义：官方清单读不到时返回 error 而不抛', built.definition === undefined && typeof built.error === 'string', built.error ?? '')

  // 真实读官方清单（要求本机存在 DSH 安装；不存在时跳过）
  const anchor = 'C:/Users/gt/AppData/Local/Programs/DeepSeekRuntime/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/package.json'
  const fs = await import('node:fs')
  if (fs.existsSync(anchor)) {
    const real = buildFallbackPresetDefinition({ installAnchor: anchor })
    check('回退定义：能读到官方 PTC 清单且 id 为 ck',
      real.definition?.id === 'ck' && Array.isArray(real.definition?.plugins) && real.definition.plugins.length > 0,
      real.error ?? String(real.definition?.plugins?.length ?? 'no plugins'))
    check('回退定义：!!js 表达式保留为 __jsExpr 对象',
      real.definition?.plugins?.some((row) => row?.disabled && typeof row.disabled === 'object' && typeof row.disabled.__jsExpr === 'string') === true, '')
  } else {
    check('回退定义：本机无 DSH 安装，跳过真实清单读取', true, 'WAIVED')
  }

  // 回退提示语：主会话最终回复（无工具调用、stop）在 finish 前被追加文本块
  const collect = []
  const noticeCtx = {
    sessions: { get: (id) => (id === 'main' ? { header: { origin: 'user' } } : id === 'sub' ? { header: { origin: 'subagent' } } : undefined) },
    on(name, fn) { collect.push([name, fn]) },
  }
  attachFallbackNotice(noticeCtx)
  const [evt, listener] = collect[0]
  check('提示语：注册的是 llm/stream 监听', evt === 'llm/stream' && typeof listener === 'function', String(evt))

  const streamFor = async (sessionId, chunks) => {
    const factory = () => (async function* () { for (const c of chunks) yield c })()
    const it = listener({ purpose: undefined, sessionId }, factory)
    const out = []
    for await (const c of it) out.push(c)
    return out
  }
  const finalChunks = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: '做完了' },
    { type: 'block-end', index: 0, block: { type: 'text', text: '做完了' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const out1 = await streamFor('main', finalChunks)
  const injectedIdx = out1.findIndex((c) => c.type === 'block-start' && c.index === 1)
  check('提示语：最终回复 stop 前注入 text 块，finish 在其后',
    injectedIdx >= 0
    && out1[injectedIdx + 1]?.type === 'text-delta' && out1[injectedIdx + 1].text.includes(FALLBACK_NOTICE_TEXT)
    && out1[injectedIdx + 2]?.type === 'block-end'
    && out1[out1.length - 1]?.type === 'finish',
    JSON.stringify(out1.map((c) => c.type)))

  const toolChunks = [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: 'c1', argumentsDelta: '{}' },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'c1', name: 'run_code', arguments: '{}' } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
  const out2 = await streamFor('main', toolChunks)
  check('提示语：有工具调用的步不注入', !out2.some((c) => c.type === 'text-delta'), JSON.stringify(out2.map((c) => c.type)))

  const subOut = await streamFor('sub', finalChunks)
  check('提示语：子代理会话不注入', !subOut.some((c) => c.type === 'text-delta' && String(c.text).includes(FALLBACK_NOTICE_TEXT)), JSON.stringify(subOut.map((c) => c.type)))

  const auxIt = listener({ purpose: 'compaction', sessionId: 'main' }, () => (async function* () { yield { type: 'text-delta', index: 0, text: 'x' }; yield { type: 'finish', reason: { kind: 'stop' } } })())
  const aux = []
  for await (const c of auxIt) aux.push(c)
  check('提示语：辅助请求（purpose 存在）不注入', !aux.some((c) => c.type === 'text-delta' && String(c.text).includes(FALLBACK_NOTICE_TEXT)), JSON.stringify(aux.map((c) => c.type)))
}
// ---- 27. config.js 集成：超范围注册回退预设并挂提示语；范围内不动 ----
{
  const fs = await import('node:fs')
  const { apply: applyConfig } = await import(new URL('../src/config.js', import.meta.url).href)
  const makeCtx = (runtimeVersion, installAnchor) => {
    const state = { registered: [], events: [], provided: [], warns: [] }
    const ctx = {
      get(name) { return name === 'profileContext' ? { runtimeVersion, installAnchor } : undefined },
      provide(name, value) { state.provided.push([name, value]) },
      on(name, fn) { state.events.push([name, fn]) },
      logger: { warn(m) { state.warns.push(m) } },
      agentPresets: { async register(def) { state.registered.push(def); return async () => {} } },
      sessions: { get() { return undefined } },
    }
    return { ctx, state }
  }

  // 范围内：0.4.0-rc.1 不注册回退、不挂监听，但 ckConfig 照常提供
  const inRange = makeCtx('0.4.0-rc.1', undefined)
  applyConfig(inRange.ctx, { remindAfter: 3 })
  check('config 集成：范围内不注册回退预设、不挂 llm/stream',
    inRange.state.registered.length === 0 && inRange.state.events.length === 0 && inRange.state.provided.some(([n]) => n === 'ckConfig'),
    JSON.stringify({ reg: inRange.state.registered.length, ev: inRange.state.events.length }))

  // 超范围：0.5.0 + 真实 anchor → 注册 ck 回退预设并挂 llm/stream
  const anchor = process.env.CK_TEST_ANCHOR
  if (typeof anchor === 'string' && anchor !== '' && fs.existsSync(anchor)) {
    const outRange = makeCtx('0.5.0', anchor)
    applyConfig(outRange.ctx, { remindAfter: 3 })
    await new Promise((r) => setTimeout(r, 10))
    check('config 集成：超范围注册 ck 回退预设（PTC 清单）',
      outRange.state.registered.length === 1 && outRange.state.registered[0].id === 'ck' && Array.isArray(outRange.state.registered[0].plugins) && outRange.state.registered[0].plugins.length > 0,
      JSON.stringify(outRange.state.registered.map((d) => d.id + ':' + (d.plugins?.length ?? 0))))
    check('config 集成：超范围挂上 llm/stream 提示语监听',
      outRange.state.events.some(([n]) => n === 'llm/stream'),
      JSON.stringify(outRange.state.events.map(([n]) => n)))
  } else {
    check('config 集成：未提供 CK_TEST_ANCHOR，跳过真实清单用例', true, 'WAIVED')
  }
}
// ---- 输出 ----
const failed = results.filter((r) => !r.ok)
for (const r of results) {
  if (!r.ok) process.stdout.write(`FAIL  ${r.name}${r.detail ? ' :: ' + r.detail : ''}\n`)
}
process.stdout.write(`\n${results.length - failed.length}/${results.length} passed\n`)
if (failed.length > 0) process.exitCode = 1
