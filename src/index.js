/**
 * CK 模式的进度反馈插件。
 *
 * 解决的问题：模型闷头连续调工具，不对用户说明进展。第二版的四条机制：
 *
 * 1. 提醒是**对话里看得见的一条用户消息**，不再是一段看不见的系统上下文。
 *    在 `agent/pre-step` 里把提醒前置进 `decision.messages`，内核照常把它作为
 *    `user/message` 写进会话：用户看得到、日志可回放、下一次请求必然带上。
 * 2. 沉默判定改用**已提交的助手响应**。`agent/assistant-stream` 的 end 帧带
 *    `outcome.kind === 'committed'` 与 `eventType`，只有落库成 `assistant/message`
 *    的那一次才算一步；`abandoned` 与 `assistant/attempt`（失败重试、未产生可见
 *    历史）都不计。判定内容只认非空 `text` 块，`reasoning` 与 `tool-call` 都不算
 *    「对用户说了话」——思考用户看不见，把它算作已汇报会让提醒永远不触发。
 * 3. 提醒节奏**累积**而不是每步都提醒：连续沉默达到 `remindAfter` 才提醒；
 *    `repeatInterval` 控制再累积多少步重复一次；`0` 表示一段沉默只提醒一次。
 *    任何一条含文字的响应都会把计数清零。
 * 4. 提醒里带上**上一次汇报的节选**并要求只讲增量；模型被提醒后只写文字、
 *    没调工具时，在 `agent/turn-stopping` 补一次 steering 让本轮继续跑，只补一次。
 *
 * 子代理会话不提醒：子代理的产出由父代理转述，向它要「给用户看的汇报」只会
 * 浪费 token。当前 DSH 版本里团队成员就是子代理，这条过滤同时覆盖团队场景。
 *
 * 可选硬拦截：提醒仍无效时直接拒绝模型本次直接发起的工具调用。默认关闭。
 *
 * 状态按 Agent 保存在 WeakMap 里：同一个模式的会话共享同一个插件实例，
 * 不能放成模块级单例。
 *
 * 配置从 Loader 行传入的 `config` 读取，字段都有默认值。本插件不静态导入任何
 * 宿主包，只使用 Node 内置模块，因此不依赖 profile 的模块解析层。
 *
 * @module dsh-ck-mode
 */

import { randomUUID } from 'node:crypto'

/** Loader 行里的插件名，用于诊断。 */
export const name = 'ck-progress'

/** 依赖的系统提示与工具服务。 */
export const inject = ['systemPrompt', 'tools']

/** 默认配置。 */
const DEFAULTS = {
  /** 连续多少步没有说明就提醒。 */
  remindAfter: 3,
  /** 提醒过一次后，再积累多少步沉默重复提醒；0 表示一段沉默只提醒一次。 */
  repeatInterval: 8,
  /** 连续多少步没有说明就拒绝工具调用；0 表示关闭。 */
  denyAfter: 20,
  /** 是否也提醒子代理会话；默认不提醒。 */
  includeSubagents: false,
  /** 被提醒后只写了汇报就停住时，是否补一次继续执行。 */
  continueAfterReport: true,
  /** 提醒里引用的上一次汇报最多保留多少字符。 */
  excerptChars: 400,
  /** 额外的系统提示词指令，空串表示不追加。 */
  extraInstructions: '思考时**必须**使用简体中文!',
  /** 清单有未完成项且连续多少步没有更新就提醒；0 表示关闭。 */
  todoRemindAfter: 5,
}

/** 这些工具即使模型沉默也放行，拦下来只会挡住必要交互。 */
const EXEMPT_TOOLS = new Set([
  'ask_user_question',
  'wait_agent',
  'job_output',
  'job_list',
  'list_agents',
  'send_message',
  'update_goal',
])

/** 提醒正文的固定开头。 */
const REMINDER_HEAD = '【进度提醒 · 来自 Harness 的自动提醒，不是用户的新指令】'
  + '\n你已经连续几步只调用工具、没有向用户说明进展。'
  + '请用 1-2 句中文汇报「自上一次汇报之后的新增进展」：① 刚完成了什么；'
  + '② 当前结果或关键发现；③ 接下来准备做什么。上一次汇报已经讲过的内容不要重复。'

/** 有上一次汇报时追加的那一段。 */
const LAST_REPORT_LABEL = '\n【你上一次的汇报，下面这些内容不必再说】\n'

/** 提醒正文的固定结尾：明确要求继续做事，而不是停在汇报处。 */
const REMINDER_TAIL = '\n汇报完之后继续完成当前任务：该继续思考就继续思考，该调用工具就继续调用工具，'
  + '不要停在这里，也不要等用户确认。'

/** 汇报后补跑的 steering 文案。 */
const CONTINUATION_TEXT = '【进度提醒续 · 来自 Harness 的自动提醒，不是用户的新指令】'
  + '你刚才只写了进度汇报，当前任务还没有完成，这一轮不会因为这次汇报而结束。'
  + '请继续完成当前任务：该继续思考就继续思考，该调用工具就继续调用工具，不要停下来等用户确认。'

/** 清单久不更新的提醒正文。 */
const TODO_REMINDER_TEXT = '【清单提醒 · 来自 Harness 的自动提醒，不是用户的新指令】'
  + '\n当前任务清单还有未完成的项，但已经连续多步没有更新了。'
  + '请核对实际进展，用 todo_write 整份重发一次清单（必须包含完整数组）：'
  + '已经做完的标 completed，正在做的标 in_progress，还没做的保持 pending。'
  + '只有清单确实不需要跟踪时才传空数组；这一条维护提醒不要写进给用户的回复。'

/** 清单提醒消息的 source.kind。 */
const TODO_REMINDER_KIND = 'ck-todo-reminder'

/** 硬拦截时返回给模型的拒绝理由。 */
const DEFAULT_DENIAL_REASON = '先向用户汇报进度，再调用工具：用 1-2 句中文说明刚完成什么、'
  + '现在在做什么、下一步打算做什么。'

/**
 * 读取一个配置字段。Loader 传进来的可能是普通值，也可能是 `.volatile()` 惰性包装，
 * 两种形状都接受。
 * @param {object|undefined} config - 行配置。
 * @param {string} key - 字段名。
 * @param {unknown} fallback - 未设置时的取值。
 */
function readField(config, key, fallback) {
  if (config === undefined || config === null) return fallback
  const value = config[key]
  if (value === undefined || value === null) return fallback
  if (typeof value === 'object' && typeof value.get === 'function') {
    const resolved = value.get()
    return resolved === undefined || resolved === null ? fallback : resolved
  }
  return value
}

/**
 * 归一化一条汇报：统一换行、压缩空白、按上限截断。
 * @param {string} text - 模型写的汇报正文。
 * @param {number} limit - 最大字符数。
 */
function digestReport(text, limit) {
  const normalized = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (normalized.length === 0) return ''
  if (normalized.length <= limit) return normalized
  return `${normalized.slice(0, limit).trimEnd()}…`
}

/** 为一处助手响应的可见内容做判定结果。 */
function emptyAttempt() {
  return { text: '', toolCall: false }
}

/** 为一个 Agent 建立状态。 */
function createState() {
  return {
    /** 当前所属轮次与步号。 */
    turn: -1,
    step: -1,
    /** 当前模型尝试的 id，用于把流式增量归到同一次响应。 */
    attemptId: undefined,
    /** 本次尝试累积的正文，以及是否请求过工具。 */
    attempt: emptyAttempt(),
    /** 连续没有可见正文的步数。 */
    silent: 0,
    /** 上一次提醒发生时的沉默步数，用于控制重复节奏。 */
    remindedAt: -1,
    /** 一段沉默里是否已经提醒过（`repeatInterval === 0` 时用）。 */
    remindedInStreak: false,
    /** 已经发出提醒、正在等模型回应。 */
    pendingReport: false,
    /** 上一次被提醒后写出的汇报节选。 */
    lastReport: '',
    /** 被提醒后只写了汇报、本轮即将结束。 */
    awaitingContinuation: false,
    /** 本步要注入的提醒文本；空串表示不提醒。 */
    reminder: '',
    /** 本步是否已经决定过提醒，避免同一步重复计算。 */
    reminderDecidedFor: -1,
    /** 本步已经注入过清单提醒（用于同一步重入时重放）。 */
    todoReminderFor: -1,
  }
}

/**
 * 安装插件。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 该模式作用域的插件上下文。
 * @param {object} [config] - Loader 行配置。
 */
export function apply(ctx, config) {
  /**
   * 读一个配置字段：优先根级 ck-config 行提供的服务（profile 的 cordis.patch.yml 能覆盖它），
   * 其次本行 config，最后默认值。预设内部的 ck-progress 行本身无法被 profile patch 按 id 覆盖。
   */
  const setting = (key, fallback) => {
    const shared = typeof ctx.get === 'function' ? ctx.get('ckConfig') : undefined
    if (shared !== undefined && shared !== null) {
      const value = readField(shared, key, undefined)
      if (value !== undefined) return value
    }
    return readField(config, key, fallback)
  }
  const remindAfter = Math.max(1, Math.trunc(setting('remindAfter', DEFAULTS.remindAfter)))
  const repeatInterval = Math.max(0, Math.trunc(setting('repeatInterval', DEFAULTS.repeatInterval)))
  const denyAfter = Math.max(0, Math.trunc(setting('denyAfter', DEFAULTS.denyAfter)))
  const includeSubagents = setting('includeSubagents', DEFAULTS.includeSubagents) === true
  const continueAfterReport = setting('continueAfterReport', DEFAULTS.continueAfterReport) !== false
  const excerptChars = Math.max(40, Math.trunc(setting('excerptChars', DEFAULTS.excerptChars)))
  const denialReason = String(setting('denialReason', DEFAULT_DENIAL_REASON))
  const extraInstructions = String(setting('extraInstructions', DEFAULTS.extraInstructions)).trim()
  const todoRemindAfter = Math.max(0, Math.trunc(setting('todoRemindAfter', DEFAULTS.todoRemindAfter)))

  /** @type {WeakMap<object, ReturnType<typeof createState>>} */
  const states = new WeakMap()

  /** dsh-go 原生尾注：按会话记录每轮发出的进度提醒次数。 */
  /** @type {Map<string, { turns: Map<number, number>, listeners: Set<() => void> }>} */
  const sessionNotes = new Map()

  /**
   * 清单陈旧跟踪：按 session 记当前未完成清单与自上次 todo/write 以来的
   * 已提交 assistant/message 步数。PTC 根下 tool-todo 的官方提醒永远取不到
   * todo_write 工具（get 只返回 run_code 入口），所以 CK 自己数。
   * @type {WeakMap<object, { todos: unknown[] | null, steps: number }>}
   */
  const todoStates = new WeakMap()

  /** 取一个会话的清单跟踪状态。 */
  const todoStateOf = (session) => {
    let ts = todoStates.get(session)
    if (ts === undefined) {
      ts = { todos: null, steps: 0 }
      todoStates.set(session, ts)
    }
    return ts
  }

  /** 取一个会话的尾注记录。 */
  const noteOf = (sessionId) => {
    let note = sessionNotes.get(sessionId)
    if (note === undefined) {
      note = { turns: new Map(), listeners: new Set() }
      sessionNotes.set(sessionId, note)
    }
    return note
  }

  /** 通知订阅者：该会话的尾注数据变了。 */
  const notifyNote = (note) => {
    for (const push of note.listeners) push()
  }

  /** 取 agent 所属会话的 id；真实会话与自测 mock 两种形状都接受。 */
  const sessionIdOf = (agent) => {
    const id = agent?.session?.id ?? agent?.session?.header?.id
    return typeof id === 'string' && id !== '' ? id : undefined
  }

  /** 记一次提醒，并刷新该会话的尾注。 */
  const recordReminder = (agent, turn) => {
    const sessionId = sessionIdOf(agent)
    if (sessionId === undefined) return
    const note = noteOf(sessionId)
    note.turns.set(turn, (note.turns.get(turn) ?? 0) + 1)
    notifyNote(note)
  }

  /** 新一轮开始时清掉该轮旧的提醒计数。 */
  const resetNoteTurn = (agent, turn) => {
    const sessionId = sessionIdOf(agent)
    if (sessionId === undefined) return
    const note = sessionNotes.get(sessionId)
    if (note === undefined || !note.turns.has(turn)) return
    note.turns.delete(turn)
    notifyNote(note)
  }

  /** @param {object} agent */
  const stateOf = (agent) => {
    let state = states.get(agent)
    if (state === undefined) {
      state = createState()
      states.set(agent, state)
    }
    return state
  }

  /**
   * 是否为子代理会话。子代理不提醒。
   * @param {object} agent
   */
  const isSubagent = (agent) => agent?.session?.header?.origin === 'subagent'

  /**
   * 该 Agent 是否归本插件管。子代理默认放过。
   * @param {object} agent
   */
  const handled = (agent) => {
    if (agent === undefined || agent === null) return false
    if (isSubagent(agent) && !includeSubagents) return false
    return true
  }

  /**
   * 结算一次已提交的助手响应：更新沉默计数与上一次汇报。
   * 只在 `assistant/message` 落库时调用一次。
   * @param {object} state
   * @param {{ text: string, toolCall: boolean }} attempt
   */
  const settleResponse = (state, attempt) => {
    const text = attempt.text.trim()
    if (state.pendingReport) {
      if (text !== '') {
        state.lastReport = digestReport(text, excerptChars)
        // 只有文字、没有工具调用时，这一步之后本轮就要结束。
        state.awaitingContinuation = !attempt.toolCall
      }
      state.pendingReport = false
    }
    if (text !== '') {
      // 用户看到了文字：沉默清零，一段沉默结束。
      state.silent = 0
      state.remindedAt = -1
      state.remindedInStreak = false
      return
    }
    // 只有工具调用或什么都没写：算一步沉默。
    state.silent += 1
  }

  /** 新一轮开始时重置测量窗口。 */
  const beginTurn = (state) => {
    state.silent = 0
    state.remindedAt = -1
    state.remindedInStreak = false
    state.lastReport = ''
    state.pendingReport = false
    state.awaitingContinuation = false
    state.reminder = ''
    state.reminderDecidedFor = -1
    state.todoReminderFor = -1
  }

  /**
   * 判断本步是否该提醒，并生成提醒正文。
   * 只有该提醒时才返回非空串。
   * @param {object} state
   */
  const decideReminder = (state) => {
    if (state.silent < remindAfter) return ''
    if (repeatInterval > 0) {
      // 重复节奏：距上次提醒再积累满一个间隔才提醒。
      if (state.remindedAt >= 0 && state.silent - state.remindedAt < repeatInterval) return ''
    } else if (state.remindedInStreak) {
      // 一段沉默只提醒一次，模型开口之前不重复。
      return ''
    }
    state.remindedAt = state.silent
    state.remindedInStreak = true
    state.pendingReport = true
    const excerpt = state.lastReport
    return excerpt === ''
      ? REMINDER_HEAD + REMINDER_TAIL
      : REMINDER_HEAD + LAST_REPORT_LABEL + excerpt + REMINDER_TAIL
  }

  /**
   * 造一条用户可见的消息，供 pre-step 注入或 steering。
   * @param {string} text
   * @param {string} kind
   */
  const userMessage = (text, kind) => ({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind },
  })

  /** 生成一条清单陈旧提醒消息。 */
  const todoReminderMessage = () => userMessage(TODO_REMINDER_TEXT, TODO_REMINDER_KIND)

  // 步边界：决定本步要不要提醒，并把提醒前置进进入该步的消息。
  // 提醒因此是一条真实的 user/message，用户能看见、会话日志能查到，
  // 并且必然出现在紧接着的那一次模型请求里。
  ctx.on('agent/pre-step', async ({ agent, turn, step }, next) => {
    const decision = await next()
    if (!handled(agent)) return decision
    if (decision === undefined || decision.kind !== 'enter') return decision
    const state = stateOf(agent)
    if (state.turn !== turn) {
      beginTurn(state)
      state.turn = turn
      resetNoteTurn(agent, turn)
    }
    state.step = step
    if (state.reminderDecidedFor === step) {
      // 同一步已经注入过，不再重复计算；但要把本步已注入的提醒重放出来，
      // 否则重入时 decision.messages 里只剩内层的结果。
      let messages = decision.messages
      if (state.reminder !== '') messages = [...messages, userMessage(state.reminder, 'ck-progress')]
      if (state.todoReminderFor === step) messages = [...messages, todoReminderMessage()]
      if (messages === decision.messages) return decision
      return { ...decision, messages }
    }
    state.reminderDecidedFor = step
    state.reminder = decideReminder(state)
    if (state.reminder !== '') recordReminder(agent, state.turn)
    // 用 decision.messages 而不是入参 messages：更外层的 pre-step（如 tool-todo 的提醒）
    // 已经往 decision.messages 追加过消息，这里不能把它们丢掉。
    let messages = decision.messages
    if (state.reminder !== '') {
      messages = [...messages, userMessage(state.reminder, 'ck-progress')]
    }
    // 清单陈旧提醒：未完成清单连续 todoRemindAfter 步没更新就提醒一次。
    state.todoReminderFor = -1
    if (todoRemindAfter > 0) {
      const ts = todoStateOf(agent.session)
      if (ts.todos !== null && ts.steps >= todoRemindAfter) {
        messages = [...messages, todoReminderMessage()]
        ts.steps = 0
        state.todoReminderFor = step
      }
    }
    if (messages === decision.messages) return decision
    return { ...decision, messages }
  })

  // 听会话日志：todo/write 重置计数，assistant/message 累加。
  // PTC 根下 tool-todo 的官方提醒找不到 todo_write 工具（get 只返回 run_code），
  // 所以 CK 自己按会话计步数，在 pre-step 里注入清单提醒。
  ctx.on('session/event', (session, event) => {
    if (event === undefined || event === null) return
    const ts = todoStateOf(session)
    if (event.type === 'todo/write') {
      const todos = event.data?.todos ?? []
      ts.todos = Array.isArray(todos) && todos.some((todo) => todo?.status !== 'completed') ? todos : null
      ts.steps = 0
      return
    }
    if (event.type === 'assistant/message' && ts.todos !== null) {
      ts.steps += 1
    }
  })

  // 跟踪一步里模型的可见产出，但只在落库成 assistant/message 时才结算。
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (!handled(agent)) return
    const state = stateOf(agent)
    if (frame.type === 'start') {
      state.attemptId = frame.attemptId
      state.attempt = emptyAttempt()
      return
    }
    if (frame.type === 'chunk') {
      if (frame.attemptId !== state.attemptId) return
      const chunk = frame.chunk
      if (chunk?.type === 'text-delta') {
        if (typeof chunk.text === 'string' && chunk.text !== '') state.attempt.text += chunk.text
        return
      }
      if (chunk?.type === 'tool-call-delta') {
        state.attempt.toolCall = true
        return
      }
      if (chunk?.type === 'block-start' && chunk.blockType === 'tool-call') {
        state.attempt.toolCall = true
        return
      }
      if (chunk?.type === 'block-end' && chunk.block?.type === 'tool-call') {
        state.attempt.toolCall = true
      }
      return
    }
    if (frame.type !== 'end' || frame.attemptId !== state.attemptId) return
    state.attemptId = undefined
    const outcome = frame.outcome
    // 只有落库成普通助手消息的那一次响应才算「一步」；
    // 中断、失败重试（assistant/attempt）都不进沉默计数。
    if (outcome?.kind !== 'committed' || outcome.eventType !== 'assistant/message') {
      state.attempt = emptyAttempt()
      return
    }
    settleResponse(state, state.attempt)
    state.attempt = emptyAttempt()
  })

  // 动态上下文：带上本步的硬拦截提示。这里只读状态、不做副作用，
  // 因为 provider 会在组装与刷新时被多次调用。提醒正文本身走 pre-step 注入。
  ctx.systemPrompt.context({
    name: 'ck-progress',
    order: 150,
    required: true,
    interpolate: false,
    text: () => '',
  })

  // 配置项 extraInstructions：非空时作为 CK 模式系统提示词的一个 section 追加进去。
  // section 注册在 CK 预设自己的 scope 里，只影响 CK 模式；
  // 不改 src/cordis.patch.yml 的源码 persona，在 profile 里覆盖 ck-progress 行的 config 即可生效。
  if (extraInstructions !== '') {
    ctx.systemPrompt.section({
      name: 'ck-progress:extra-instructions',
      order: 100,
      interpolate: false,
      text: () => extraInstructions,
    })
  }

  // 汇报完不能就停住：模型只写了文字、没调工具时，本轮本来要结束。
  // 这里补一条 steering，内核会重新读 inbox，于是多跑一个 step。只补一次。
  ctx.on('agent/turn-stopping', ({ agent, signal }) => {
    if (!continueAfterReport) return
    if (signal?.aborted === true) return
    if (!handled(agent)) return
    const state = states.get(agent)
    if (state === undefined) return
    if (!state.awaitingContinuation) return
    state.awaitingContinuation = false
    try {
      agent.steer(userMessage(CONTINUATION_TEXT, 'ck-progress'))
    } catch {
      // Agent 已经在收尾时无法再 steering，本轮照原样结束。
    }
  })

  // 可选硬拦截：只在模型直接发起的调用上生效，程序内部的嵌套调用一律放行。
  ctx.tools.guard((exec) => {
    if (denyAfter <= 0) return undefined
    if (exec.parent !== undefined) return undefined
    if (!handled(exec.agent)) return undefined
    if (EXEMPT_TOOLS.has(exec.name)) return undefined
    const state = states.get(exec.agent)
    if (state === undefined) return undefined
    if (state.attempt.text.trim() !== '') return undefined
    if (state.silent < denyAfter) return undefined
    return denialReason
  })

  // Agent 销毁时清掉状态。
  ctx.on('agent/disposed', ({ agent }) => {
    states.delete(agent)
  })

  // dsh-go 原生尾注：每轮脚注显示 CK 模式在这一轮发过几次进度提醒。
  // 没有 dsh-go 桥接的主机上这段不会执行，CK 模式其余功能照常。
  ctx.inject(['dshGo'], (ctx) => {
    if (typeof ctx.dshGo.turnNote !== 'function') return
    ctx.dshGo.turnNote('ck-progress', (scope, emit) => {
      const sessionId = scope?.sessionId
      if (typeof sessionId !== 'string' || sessionId === '') return () => {}
      const note = noteOf(sessionId)
      const push = () => {
        /** @type {Record<string, { text: string }>} */
        const data = {}
        for (const [turn, count] of note.turns) {
          data[turn] = { text: `CK 已提醒 ${count} 次` }
        }
        emit(data)
      }
      note.listeners.add(push)
      push()
      return () => { note.listeners.delete(push) }
    })
  })
}
