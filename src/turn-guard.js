/**
 * CK 模式的轮次收尾守卫（吸收自 58fly/dsh-stack 的 preset/st-loop.mjs）。
 *
 * 解决的问题：模型改完文件不验证就收尾，或者同一个修法连错两次还在试第三个变体。
 * 在 agent/turn-stopping（本轮即将结束、还没真正收口的串行钩子）里读会话日志，
 * 两条规则任一命中就 agent.steer(userMessage) 打回，让本轮多跑一步：
 *
 * 1. 改完没验证：本轮有成功的 mutation 工具调用（默认 write/edit），之后没有成功的
 *    check 工具调用（默认 bash/pwsh），且改动的文件不全是纯文档 → 打回，要求跑一个
 *    能证明改动的最小命令。纯文档（.md/.mdx/.txt/.rst/.adoc）没有命令可证明，豁免。
 * 2. 同一修法连错两次：本轮末尾连续失败的 tool 结果 >= failStreak（默认 2）→ 打回，
 *    要求停下验证前提，不要试第三个变体。两规则同时命中时优先 unstick（与参考实现一致）。
 *
 * CK 关键适配（不能照搬参考实现）：CK 是 PTC 根，真实文件写入与 shell 验证发生在
 * run_code 程序内部，顶层 tool/call 的名字只有 run_code。所以嵌套工具从会话日志的
 * tool/ptc-dispatch 事件识别（data: { rootCallId, parentCallId, subCallId, name,
 * arguments(对象), isError, content, meta }）；顶层 tool/call（data: { turn, step,
 * callId, name, arguments(JSON字符串) }）与 tool/result（data: { turn, step, message:
 * { toolCallId, isError, content } }）也照常识别。
 *
 * 本轮事件的归属（参考实现只按 data.turn 过滤，CK 必须兼容 dispatch 无 turn 字段）：
 * - 快照里完全没有 turn 信息时（snapshotEvents 可能只含当前轮），全部事件按原顺序视为本轮；
 * - 有 turn 信息时，带本轮 turn 的事件直接纳入；tool/ptc-dispatch 没有 turn 字段，
 *   采用「seq 区间」归属：本轮带 turn 事件的最小 seq 到最大 seq 之间落进来的 dispatch
 *   才算本轮的（dispatch 发生在 run_code 的 tool/call 与其 tool/result 之间，必然落在区间内），
 *   区间外的 dispatch 属于别的轮，排除。这样保证未验证判断只针对本轮。
 *
 * 连错计数去重：一次失败的嵌套调用会同时留下失败的 dispatch 和失败的顶层 run_code 结果，
 * 算连错时跳过「窗口内有失败 dispatch 的失败 run_code 结果」，避免一次失败被数成两次。
 *
 * 安全边界：读事件优先 session.snapshotEvents()，其次 session.events；取不到或抛错时
 * ctx.logger?.warn 一次然后放行，绝不让本轮因为守卫失败而结束不了。每轮 steer 上限
 * maxSteersPerTurn（默认 2）；本轮事件数没增长的重入不重复 steer；第二次打回措辞更硬。
 *
 * 默认关闭：settings.verifyGate 默认 false，不传或 false 时不注册监听。
 * verifyGate 为 true 时两条规则都开，各自也可用 evidence / unstick 单独关。
 *
 * 纯 ESM，不静态导入任何宿主包，只用 node 内置模块；0.3.x / 0.4.x 兼容。
 *
 * @module dsh-ck-mode/turn-guard
 */

import { randomUUID } from 'node:crypto'

/** Loader 行里的插件名，用于诊断。 */
export const name = 'ck-turn-guard'

/** steer 消息的 source.kind，用户与日志都能看出提醒的来源。 */
const SOURCE_KIND = 'ck-turn-guard'

/** 提醒正文的固定开头。 */
const GUARD_HEAD = '【收尾守卫 · 来自 Harness 的自动提醒，不是用户的新指令】'

/** 默认配置。verifyGate 是总开关，默认关闭。 */
const DEFAULTS = {
  /** 总开关：false 时不注册监听。 */
  verifyGate: false,
  /** 改完没验证规则；verifyGate 为 true 时默认开。 */
  evidence: true,
  /** 连错两次规则；verifyGate 为 true 时默认开。 */
  unstick: true,
  /** 本轮末尾连续失败多少次就触发 unstick。 */
  failStreak: 2,
  /** 每轮 steer 次数上限。 */
  maxSteersPerTurn: 2,
  /** 算「改文件」的工具名。 */
  mutationTools: ['write', 'edit'],
  /** 算「验证」的工具名。 */
  checkTools: ['bash', 'pwsh'],
  /** 这些后缀的文件改动豁免验证（没有命令能证明文档改动）。 */
  documentationSuffixes: ['.md', '.mdx', '.txt', '.rst', '.adoc'],
  /** 是否也处理子代理会话；默认不处理。 */
  includeSubagents: false,
}

/** claim 记录条数上限，超出丢最旧的，防止 Map 无限增长。 */
const CLAIM_LIMIT = 200

/** 目标路径可能出现在参数里的键名。 */
const TARGET_KEYS = ['file_path', 'filePath', 'path', 'file']

/**
 * 读一个配置字段。Loader 传进来的可能是普通值，也可能是 `.volatile()` 惰性包装，
 * 两种形状都接受；缺失或 null 时用默认值。
 * @param {object|undefined} settings - 传入的配置。
 * @param {string} key - 字段名。
 * @param {unknown} fallback - 未设置时的取值。
 */
function readField(settings, key, fallback) {
  if (settings === undefined || settings === null) return fallback
  const value = settings[key]
  if (value === undefined || value === null) return fallback
  if (typeof value === 'object' && typeof value.get === 'function') {
    const resolved = value.get()
    return resolved === undefined || resolved === null ? fallback : resolved
  }
  return value
}

/**
 * 读一个正整数字段；类型不对或小于 1 时用默认值（宽松回退，不抛错——
 * 守卫配置写错不应该弄坏插件加载）。
 */
function positiveInt(settings, key, fallback) {
  const value = readField(settings, key, fallback)
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) return fallback
  return value
}

/**
 * 读一个字符串数组字段；不是「全字符串数组」时用默认值。
 */
function stringList(settings, key, fallback) {
  const value = readField(settings, key, fallback)
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) return [...fallback]
  return [...value]
}

/**
 * 从工具调用参数里提取目标路径。参数可能是 JSON 字符串（顶层 tool/call）或对象
 * （tool/ptc-dispatch）；解析失败或没有路径键时返回空数组。
 * @param {unknown} rawArguments
 * @returns {string[]}
 */
function extractTargets(rawArguments) {
  let parsed = rawArguments
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed)
    } catch {
      return []
    }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return []
  const found = []
  for (const key of TARGET_KEYS) {
    const value = parsed[key]
    if (typeof value === 'string' && value !== '') found.push(value)
  }
  return [...new Set(found)]
}

/**
 * 路径是否全是纯文档：纯文档没有命令能证明改动，豁免验证门。
 * 空列表不算纯文档（改了什么都不知道时不能豁免）。
 * @param {string[]} paths
 * @param {string[]} suffixes
 */
function onlyDocumentation(paths, suffixes) {
  if (paths.length === 0) return false
  const lowered = suffixes.map((suffix) => suffix.toLowerCase())
  return paths.every((candidate) => {
    const lower = candidate.toLowerCase()
    return lowered.some((suffix) => lower.endsWith(suffix))
  })
}

/**
 * 读取会话的完整事件日志。优先 snapshotEvents()（一次性快照，含本轮），
 * 其次 events 数组；都拿不到时抛错，由调用方 catch 后放行。
 * @param {object} session
 * @returns {unknown[]}
 */
function readSessionEvents(session) {
  const events = typeof session.snapshotEvents === 'function'
    ? session.snapshotEvents()
    : session.events
  if (!Array.isArray(events)) throw new TypeError('ck-turn-guard: 会话事件必须是数组')
  return events
}

/**
 * 收集本轮事件（见文件头「本轮事件的归属」）。
 * @param {unknown[]} allEvents - 会话完整日志。
 * @param {number} turn - 本轮轮次。
 * @returns {unknown[]}
 */
function collectTurnEvents(allEvents, turn) {
  const events = allEvents.filter((e) => e !== null && typeof e === 'object')
  const hasTurnInfo = events.some((e) => typeof e?.data?.turn === 'number')
  if (!hasTurnInfo) {
    // 快照里没有任何 turn 信息：可能只含当前轮，全部按原顺序视为本轮。
    return events
  }
  const tagged = events.filter((e) => e?.data?.turn === turn)
  const seqs = tagged.map((e) => e?.seq).filter((s) => Number.isFinite(s))
  if (seqs.length === 0) return tagged
  const minSeq = Math.min(...seqs)
  const maxSeq = Math.max(...seqs)
  const result = [...tagged]
  for (const e of events) {
    // 带 turn 字段的事件已经过 tagged 分支；这里只认领没有 turn 字段的嵌套派发。
    if (e?.data?.turn !== undefined) continue
    if (e?.type !== 'tool/ptc-dispatch') continue
    const s = e?.seq
    // seq 落在本轮 tool 事件区间内的 dispatch 属于本轮；区间外的属于别的轮。
    if (Number.isFinite(s) && s >= minSeq && s <= maxSeq) result.push(e)
  }
  return result
}

/**
 * 把一个 turn 的事件归纳成两条规则需要的事实：按顺序排列的工具结果（顶层 result
 * 与嵌套 dispatch 都算）、最后一次成功改动、它之后有没有成功的验证、末尾连错次数。
 * @param {unknown[]} turnEvents - collectTurnEvents 的结果。
 * @param {object} cfg - 归一化后的配置。
 */
function analyzeTurn(turnEvents, cfg) {
  const mutationSet = new Set(cfg.mutationTools)
  const checkSet = new Set(cfg.checkTools)
  /** @type {Map<string, { name: string, targets: string[], seq: number }>} */
  const calls = new Map()
  /** @type {Array<{ name: string, isError: boolean, targets: string[], seq: number, callSeq: number, isDispatch: boolean }>} */
  const outcomes = []

  for (const event of turnEvents) {
    if (event?.type !== 'tool/call') continue
    const data = event.data
    if (typeof data?.name !== 'string' || typeof data?.callId !== 'string') continue
    calls.set(data.callId, {
      name: data.name,
      targets: extractTargets(data.arguments),
      seq: Number.isFinite(event?.seq) ? event.seq : -1,
    })
  }

  for (const event of turnEvents) {
    if (event?.type === 'tool/ptc-dispatch') {
      // 嵌套派发：事件自带结果（isError/content），本身就是一次完成的结果。
      const data = event.data
      outcomes.push({
        name: typeof data?.name === 'string' ? data.name : 'unknown',
        isError: data?.isError === true,
        targets: extractTargets(data?.arguments),
        seq: Number.isFinite(event?.seq) ? event.seq : -1,
        callSeq: Number.isFinite(event?.seq) ? event.seq : -1,
        isDispatch: true,
      })
      continue
    }
    if (event?.type !== 'tool/result') continue
    const message = event.data?.message
    const info = calls.get(message?.toolCallId)
    outcomes.push({
      name: info?.name ?? 'unknown',
      isError: message?.isError === true,
      targets: info?.targets ?? [],
      seq: Number.isFinite(event?.seq) ? event.seq : -1,
      callSeq: info?.seq ?? -1,
      isDispatch: false,
    })
  }

  // 按 seq 排序，还原真实执行顺序：dispatch 事件与顶层 tool/result 的收集顺序
  // 是按事件类型分批追加的，多步混合时必须重排，否则末尾连错与证据门都会看错。
  // seq 相同或缺失的保持原相对顺序（稳定排序）。
  outcomes.sort((a, b) => (a.seq === b.seq ? 0 : a.seq - b.seq))

  // 连错去重：一次失败的嵌套调用会同时留下失败的 dispatch 与失败的 run_code
  // 顶层结果（同属 callSeq..seq 窗口）。只把「该 run_code 窗口内最后一条失败
  // dispatch」对应的顶层结果压掉，避免把一次失败数成两次；如果窗口里最后一条
  // 失败 dispatch 之后还有别的成功 dispatch，说明 run_code 的失败另有原因，
  // 此时不压，按独立失败计入。
  for (const outcome of outcomes) {
    if (outcome.isDispatch || outcome.name !== 'run_code' || !outcome.isError) continue
    const inWindow = outcomes.filter((o) => o.isDispatch && o.isError && o.seq >= outcome.callSeq && o.seq <= outcome.seq)
    if (inWindow.length === 0) continue
    const lastFail = inWindow[inWindow.length - 1]
    const lastDispatchInWindow = outcomes.filter((o) => o.isDispatch && o.seq >= outcome.callSeq && o.seq <= outcome.seq).at(-1)
    // 只有最后一条 dispatch 就是失败的那条时，顶层失败才是它传上来的；
    // 若最后一条 dispatch 成功，顶层失败是程序自身抛错，属于独立失败。
    if (lastDispatchInWindow === lastFail) outcome.suppressStreak = true
  }

  let lastMutation = -1
  let lastCheck = -1
  for (let index = 0; index < outcomes.length; index += 1) {
    const outcome = outcomes[index]
    if (outcome.isError) continue
    // run_code 是 PTC 容器：参数里没有路径键（如 {code:...}）不算改动；
    // 真实改动在嵌套 dispatch 里，已经按工具名各归各的。
    if (mutationSet.has(outcome.name) && (outcome.name !== 'run_code' || outcome.targets.length > 0)) lastMutation = index
    else if (checkSet.has(outcome.name)) lastCheck = index
  }

  let failStreak = 0
  for (let index = outcomes.length - 1; index >= 0; index -= 1) {
    const outcome = outcomes[index]
    if (!outcome.isError) break
    if (outcome.suppressStreak === true) continue
    failStreak += 1
  }

  // 只有最后一次成功验证之后改的文件才算「没验证」；更早改的已被验证覆盖，
  // 点名它们只会让模型去改不需要改的文件。
  const mutatedFiles = []
  for (let index = lastCheck + 1; index <= lastMutation; index += 1) {
    const outcome = outcomes[index]
    if (outcome.isError) continue
    if (!mutationSet.has(outcome.name)) continue
    if (outcome.name === 'run_code' && outcome.targets.length === 0) continue
    mutatedFiles.push(...outcome.targets)
  }

  return {
    /** 有成功的改动，且其后没有成功的验证。 */
    evidenceMissing: lastMutation >= 0 && lastCheck < lastMutation,
    /** 本轮末尾连续失败的（去重后）工具结果数。 */
    failStreak,
    /** 最后一次成功验证之后改动的文件（已去重），供豁免判断与文案点名。 */
    mutatedFiles: [...new Set(mutatedFiles)],
  }
}

/**
 * 改完没验证的打回文案。第二次打回措辞更硬：第一次已经客气过了，模型还是没收口。
 * @param {string[]} mutatedFiles - 最多 3 个文件名。
 * @param {number} attempt - 第几次打回（1 起）。
 */
function evidenceText(mutatedFiles, attempt) {
  const where = mutatedFiles.length === 0
    ? '本轮改动了文件'
    : '本轮改动了 ' + mutatedFiles.map((file) => `「${file}」`).join('、') + ' 等文件'
  if (attempt > 1) {
    return GUARD_HEAD
      + '\n第二次提醒：' + where + '，到现在仍然没有任何一次成功的验证，你这是第二次想在没有证据的情况下结束本轮。'
      + '\n现在就跑一个验证命令——哪怕只是把改动后的文件读回来，或执行最小一段程序。'
      + '\n如果确实跑不了，用一句话写明什么挡住了验证、还有什么没验证到，然后停止。不要再空手收口。'
  }
  return GUARD_HEAD
    + '\n' + where + '，但之后没有跑过任何成功的验证命令。'
    + '\n结束本轮前，请跑一个能证明改动的最小命令：对应的测试、构建，或直接运行程序本身，并把结果和结论写在同一条消息里。'
    + '\n如果这里确实无法验证，用一句话说明是什么挡住了验证、还有什么没验证到，再结束。'
}

/**
 * 同一修法连错的打回文案（unstick）。第二次打回措辞更硬。
 * @param {number} streak - 本轮末尾连续失败次数。
 * @param {number} attempt - 第几次打回（1 起）。
 */
function unstickText(streak, attempt) {
  if (attempt > 1) {
    return GUARD_HEAD
      + '\n第二次提醒：本轮末尾仍有连续 ' + streak + ' 次工具调用失败。'
      + '\n停下。不要试第三个变体。先把这些失败共同依赖的前提单独验证一遍，再换做法；前提验证不了就把挡点写明白，结束本轮。'
  }
  return GUARD_HEAD
    + '\n本轮末尾已连续 ' + streak + ' 次工具调用失败，同一个修法没有奏效。'
    + '\n不要试第三个变体。先写出这些失败共同依赖的前提，用一个最小命令直接验证这个前提，再决定换什么做法；换做法后说明改了什么。'
}

/**
 * 给一个 agent 装轮次收尾守卫。settings.verifyGate 不为 true 时什么都不注册，
 * 直接返回 undefined；注册成功时返回 ctx.on 的取消订阅函数。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文。
 * @param {object} [settings] - 配置；字段都有默认值，见 DEFAULTS。
 * @returns {(() => void) | undefined}
 */
export function createTurnGuard(ctx, settings) {
  if (readField(settings, 'verifyGate', DEFAULTS.verifyGate) !== true) return undefined

  const evidenceOn = readField(settings, 'evidence', DEFAULTS.evidence) !== false
  const unstickOn = readField(settings, 'unstick', DEFAULTS.unstick) !== false
  const cfg = {
    failStreak: positiveInt(settings, 'failStreak', DEFAULTS.failStreak),
    maxSteersPerTurn: positiveInt(settings, 'maxSteersPerTurn', DEFAULTS.maxSteersPerTurn),
    mutationTools: stringList(settings, 'mutationTools', DEFAULTS.mutationTools),
    checkTools: stringList(settings, 'checkTools', DEFAULTS.checkTools),
    documentationSuffixes: stringList(settings, 'documentationSuffixes', DEFAULTS.documentationSuffixes),
  }
  const includeSubagents = readField(settings, 'includeSubagents', DEFAULTS.includeSubagents) === true

  /**
   * 每轮一次的 steer 预算。seen 是上次打回时本轮的事件数：重入时事件数没增长
   * 说明状态没变，不再重复打回。返回本次消耗的是第几次（1 起），预算用完返回 0。
   * @type {Map<string, { count: number, seen: number }>}
   */
  const claims = new Map()
  const claim = (key, seen) => {
    const entry = claims.get(key)
    if (entry !== undefined && (entry.count >= cfg.maxSteersPerTurn || seen <= entry.seen)) return 0
    const count = (entry?.count ?? 0) + 1
    claims.set(key, { count, seen })
    if (claims.size > CLAIM_LIMIT) claims.delete(claims.keys().next().value)
    return count
  }

  /** 守卫自身出错只 warn 一次，不刷屏、不影响本轮收口。 */
  let warned = false
  const warnOnce = (message) => {
    if (warned) return
    warned = true
    try {
      ctx.logger?.warn(message)
    } catch {
      // logger 不可用就算了：守卫只是提醒，不能因为它弄坏会话。
    }
  }

  const unsubscribe = ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
    try {
      if (signal?.aborted === true) return
      if (typeof agent?.steer !== 'function') return
      const session = agent?.session
      if (session === undefined || session === null) return
      // 子代理默认不处理：它的产出由父代理转述，打回只会浪费 token。
      if (!includeSubagents && session.header?.origin === 'subagent') return
      if (typeof turn !== 'number') return

      const events = readSessionEvents(session)
      const turnEvents = collectTurnEvents(events, turn)
      const analysis = analyzeTurn(turnEvents, cfg)

      // 两规则同时命中时优先 unstick：连错说明方向本身有问题，比缺验证更紧急。
      let rule
      if (unstickOn && analysis.failStreak >= cfg.failStreak) rule = 'unstick'
      else if (evidenceOn && analysis.evidenceMissing
        && !onlyDocumentation(analysis.mutatedFiles, cfg.documentationSuffixes)) rule = 'evidence'
      if (rule === undefined) return

      const sessionKey = typeof session.id === 'string' && session.id !== ''
        ? session.id
        : (typeof session.header?.id === 'string' ? session.header.id : 'unknown')
      const attempt = claim(`${sessionKey}:${turn}`, turnEvents.length)
      if (attempt === 0) return

      const text = rule === 'unstick'
        ? unstickText(analysis.failStreak, attempt)
        : evidenceText(analysis.mutatedFiles.slice(0, 3), attempt)

      // steer 消息形状与 CK 现有 userMessage 一致：真实的 user 消息，来源可追溯。
      agent.steer({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: SOURCE_KIND },
      })
    } catch (error) {
      // 守卫读日志或打回失败时只记一次警告，本轮照常结束。
      warnOnce(`ck-turn-guard: 轮次收尾检查失败，本轮按原样结束: ${String((error && error.message) || error)}`)
    }
  })

  // 返回 ctx.on 的取消订阅函数（cordis 返回函数形状），方便宿主卸载；
  // verifyGate 关闭时上面已直接返回 undefined。
  return typeof unsubscribe === 'function' ? unsubscribe : undefined
}

/** 别名：与 createTurnGuard 相同，方便宿主按习惯命名接线。 */
export const applyTurnGuard = createTurnGuard
