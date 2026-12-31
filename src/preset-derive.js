/**
 * CK 预设的现场派生：不再静态拷贝官方 PTC 清单，而是在运行时从当前 DSH
 * 自带的官方 PTC 清单派生出 CK 预设，注册到 agentPresets 注册中心。
 *
 * 取数优先级（loadOfficialPtcPlugins）：
 *   1. ctx.agentPresets.readDocument('ptc') 拿清单文本（0.4 起可用）；
 *   2. 失败时读安装目录的 ptc.patch.yml（profileContext.installAnchor 推导，
 *      复用 fallback-preset.js 的 readOfficialPtcPlugins）；
 *   3. 都失败返回 { error }，每一步失败只记录原因不抛错。
 *
 * 派生规则（deriveCkPlugins，纯函数，不修改入参）：
 *   1. persona 行的 config.prefix 替换为 CK_PERSONA_PREFIX（保留行上其它字段）；
 *      官方没有 persona 行时在数组最前面补一行。
 *   2. 移除 progress-updates 行（CK persona 已覆盖；0.3 官方 PTC 没有该行时是 no-op）。
 *   3. tool-todo 行的 config 合并 reminder.enabled=false（保留 allowParallelInProgress
 *      等官方字段）；没有该行则跳过不补。
 *   4. 在 tool-registry-ptc 行之后插入 { id: 'ck-progress', name: 'dsh-ck-mode' }；
 *      找不到 tool-registry-ptc 就追加到数组末尾。
 *   5. 其余官方行与字段原样保留（含 disabled/__jsExpr、group/isolate 等）。
 *
 * 版本超范围或 CK 预设无法激活时，用未改动的 PTC 清单注册同 id 的 ck 预设。
 *
 * @module dsh-ck-mode/preset-derive
 */

import {
  ckSupported,
  readOfficialPtcPlugins,
  loadYaml,
} from './fallback-preset.js'
import { CK_PERSONA_PREFIX } from './persona.js'

/** CK 预设的元信息；plugins 由 deriveCkPlugins 现场派生后附上。 */
export const CK_PRESET_META = {
  id: 'ck',
  name: 'CK 模式',
  description: '干活时持续汇报进度，工具调用沿用 PTC 的程序方式（写一小段程序，程序里连续调用工具）。',
  order: 6,
}

/**
 * 深拷贝一个 YAML 解析值。普通对象与数组逐层复制；
 * { __jsExpr } 这类节点是普通对象，会被一并复制；
 * 其它非常规对象（带原型链的实例等）原样透传，避免 structuredClone 抛错。
 * @param {unknown} value
 */
function cloneValue(value) {
  if (Array.isArray(value)) return value.map(cloneValue)
  if (value !== null && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return value
    const out = {}
    for (const key of Object.keys(value)) out[key] = cloneValue(value[key])
    return out
  }
  return value
}

/**
 * 从官方 PTC 的 plugins 数组派生 CK 的 plugins 数组。纯函数：
 * 返回新数组，不修改入参。
 * @param {unknown[]} ptcPlugins - 官方 PTC 的 plugins 数组（元素可能含 { __jsExpr } 节点）
 * @returns {unknown[]}
 */
export function deriveCkPlugins(ptcPlugins) {
  if (!Array.isArray(ptcPlugins)) return []
  const rows = ptcPlugins.map(cloneValue)
  // (1) persona：替换 prefix，保留行上其它字段；官方没有时补到最前面。
  let persona = rows.find((row) => row?.id === 'persona')
  if (persona === undefined) {
    persona = { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: CK_PERSONA_PREFIX } }
    rows.unshift(persona)
  } else {
    persona.config = { ...(persona.config ?? {}), prefix: CK_PERSONA_PREFIX }
  }
  // (2) 移除 progress-updates：CK persona 已覆盖其职责。
  const kept = rows.filter((row) => row?.id !== 'progress-updates')
  // (3) tool-todo：关闭官方清单提醒，保留官方字段；没有该行则跳过。
  const todo = kept.find((row) => row?.id === 'tool-todo')
  if (todo !== undefined) {
    todo.config = { ...(todo.config ?? {}), reminder: { enabled: false } }
  }
  // (4) 在 tool-registry-ptc 之后插入 ck-progress；找不到就追加到末尾。
  const registryIndex = kept.findIndex((row) => row?.id === 'tool-registry-ptc')
  const ckRow = { id: 'ck-progress', name: 'dsh-ck-mode' }
  if (registryIndex >= 0) kept.splice(registryIndex + 1, 0, ckRow)
  else kept.push(ckRow)
  return kept
}

/**
 * 从 YAML 文档里取出官方 PTC 的 plugins 数组。同时处理两种形状：
 *   - readDocument 的 content：顶层就是 plugins 数组；
 *   - ptc.patch.yml 全文：顶层是 patch 列表，plugins 在
 *     insert[].config.id === 'ptc' 的条目里。
 * @param {unknown} doc - 解析后的 YAML 文档
 * @returns {unknown[] | undefined}
 */
function extractPtcPlugins(doc) {
  if (!Array.isArray(doc)) return undefined
  if (doc.some((row) => row !== null && typeof row === 'object' && row.insert !== undefined)) {
    for (const row of doc) {
      const list = Array.isArray(row.insert) ? row.insert : []
      for (const entry of list) {
        if (entry?.config?.id === 'ptc' && Array.isArray(entry.config.plugins)) return entry.config.plugins
      }
    }
    return undefined
  }
  return doc
}

/**
 * 解析 readDocument 返回的 YAML 文本（或 ptc.patch.yml 全文），返回 plugins 数组。
 * 用 js-yaml + 自定义 !!js 类型，把表达式标量解析成 { __jsExpr } 对象，
 * 与 fallback-preset.js 的 parsePtcYaml 一致；解析失败返回 { error }。
 * @param {string} text
 * @returns {unknown[] | { error: string }}
 */
export function parsePresetYaml(text) {
  try {
    const yaml = loadYaml()
    const JsExprType = new yaml.Type('tag:yaml.org,2002:js', {
      kind: 'scalar',
      resolve: (data) => ({ __jsExpr: data }),
      construct: (data) => ({ __jsExpr: data }),
    })
    const schema = yaml.DEFAULT_SCHEMA.extend([JsExprType])
    const doc = yaml.load(text, { schema })
    const plugins = extractPtcPlugins(doc)
    if (Array.isArray(plugins)) return plugins
    return { error: 'YAML 中未找到官方 PTC 的 plugins 数组' }
  } catch (error) {
    return { error: String(error?.message ?? error) }
  }
}

/**
 * 按优先级取官方 PTC 的 plugins 数组。每一步失败只记录原因不抛错：
 *   1. ctx.agentPresets.readDocument('ptc')；
 *   2. 安装目录 ptc.patch.yml（readOfficialPtcPlugins）；
 *   3. 都失败返回 { error }。
 * @param {object} ctx - 插件上下文
 * @returns {Promise<{ plugins: unknown[], source: string } | { error: string }>}
 */
export async function loadOfficialPtcPlugins(ctx) {
  const reasons = []
  const presets = ctx?.agentPresets
  if (typeof presets?.readDocument === 'function') {
    try {
      const doc = await presets.readDocument('ptc')
      const content = typeof doc?.content === 'string' ? doc.content : undefined
      if (typeof content !== 'string' || content === '') {
        reasons.push('readDocument 未返回内容')
      } else {
        const parsed = parsePresetYaml(content)
        if (Array.isArray(parsed) && parsed.length > 0) return { plugins: parsed, source: 'readDocument' }
        reasons.push(`readDocument 内容不可用：${parsed?.error ?? '插件数组为空'}`)
      }
    } catch (error) {
      reasons.push(`readDocument 失败：${String(error?.message ?? error)}`)
    }
  } else {
    reasons.push('ctx.agentPresets.readDocument 不可用')
  }
  try {
    const profileContext = typeof ctx?.get === 'function' ? ctx.get('profileContext') : undefined
    const plugins = readOfficialPtcPlugins(profileContext)
    if (Array.isArray(plugins)) return { plugins, source: 'file' }
    reasons.push(`读取安装目录官方清单失败：${plugins?.error ?? '文件不存在'}`)
  } catch (error) {
    reasons.push(`读取清单文件失败：${String(error?.message ?? error)}`)
  }
  return { error: reasons.join('；') }
}

/**
 * 向 agentPresets 注册一个预设定义；Duplicate 视为已存在不告警。
 * @param {object} ctx
 * @param {object} definition
 * @param {object} extra - 附加到返回值的字段（source / fallback）
 */
async function registerPreset(ctx, definition, extra) {
  try {
    const unregister = await ctx.agentPresets.register(definition)
    return { registered: true, ...extra, unregister }
  } catch (error) {
    const message = String(error?.message ?? error)
    if (/Duplicate agent preset/i.test(message)) {
      // 已注册过（例如宿主重入）：视为已存在，不告警。
      return { registered: true, duplicate: true }
    }
    return { registered: false, error: message }
  }
}

/**
 * 确保 id 为 ck 的预设已注册。
 * 范围内优先用 CK；超范围或 CK 不可用时，同一预设 id 改用 PTC。
 * @param {object} ctx - 插件上下文
 * @param {{ loadPlugins?: (ctx: object) => Promise<{ plugins: unknown[], source?: string } | { error: string }> }} [options]
 *        测试可注入自定义 loader 覆盖 loadOfficialPtcPlugins。
 * @returns {Promise<object>} { registered, source?/fallback?, duplicate?, unregister?, error? }
 */
export async function ensureCkPreset(ctx, options = {}) {
  const profileContext = typeof ctx?.get === 'function' ? ctx.get('profileContext') : undefined
  let loaded
  try {
    loaded = typeof options.loadPlugins === 'function'
      ? await options.loadPlugins(ctx)
      : await loadOfficialPtcPlugins(ctx)
  } catch (error) {
    loaded = { error: String(error?.message ?? error) }
  }
  if (!Array.isArray(loaded?.plugins) || loaded.plugins.length === 0) {
    const message = loaded?.error ?? '官方 PTC 插件数组不可用'
    ctx?.logger?.warn?.(`ck-mode: 无法加载 PTC 清单：${message}`)
    return { registered: false, error: message }
  }

  const registry = ctx.agentPresets
  const loader = ctx.get?.('loader')
  // register 返回注销函数不代表挂载成功。没有挂载时诊断不等宿主；
  // 已挂载但仍等服务时，resolve 可能等整个 Loader，不能卡住宿主卸载。
  const canCheckNow = () => typeof loader?.await !== 'function'
    || registry.inspectCompositions?.().every(({ id }) => id !== CK_PRESET_META.id) === true
  const brokenReason = async () => {
    try {
      return (await registry.resolve?.(CK_PRESET_META.id))?.broken
    } catch (error) {
      ctx?.logger?.warn?.(`ck-mode: 无法读取预设诊断：${String(error?.message ?? error)}`)
    }
  }
  const usePtc = async (ckError, unregister) => {
    await unregister?.()
    let result = await registerPreset(ctx, {
      ...CK_PRESET_META,
      name: 'CK 模式（PTC 回退）',
      description: '当前 CK 模式不可用，使用 PTC 继续原会话。',
      plugins: loaded.plugins,
    }, { fallback: true, source: loaded.source })
    if (result.registered && !result.duplicate && canCheckNow()) {
      const broken = await brokenReason()
      if (broken) {
        await result.unregister?.()
        result = { registered: false, error: broken }
      }
    }
    if (!result.registered) ctx?.logger?.warn?.(`ck-mode: PTC 回退失败：${result.error}${ckError ? `；CK 错误：${ckError}` : ''}`)
    else if (ckError && !result.duplicate) ctx?.logger?.warn?.(`ck-mode: CK 预设不可用，已注册 PTC 回退：${ckError}`)
    return result
  }

  if (!ckSupported(profileContext?.runtimeVersion)) return await usePtc()
  let plugins
  try {
    plugins = deriveCkPlugins(loaded.plugins)
  } catch (error) {
    return await usePtc(String(error?.message ?? error))
  }
  const result = await registerPreset(ctx, { ...CK_PRESET_META, plugins }, { source: loaded.source })
  if (!result.registered) return await usePtc(result.error)
  if (result.duplicate || typeof registry.resolve !== 'function') return result
  if (canCheckNow()) {
    const broken = await brokenReason()
    return broken ? await usePtc(broken, result.unregister) : result
  }

  let disposed = false
  let replacement
  // 宿主等完之后再查待注入项；卸载不等待这次检查，只等待已开始的替换。
  void (async () => {
    await loader.await()
    if (disposed) return
    const broken = await brokenReason()
    if (broken && !disposed) await (replacement = usePtc(broken, result.unregister))
  })().catch((error) => {
    if (!disposed) ctx?.logger?.warn?.(`ck-mode: CK 预设检查失败：${String(error?.message ?? error)}`)
  })
  return {
    ...result,
    unregister: async () => {
      disposed = true
      const fallback = await replacement
      await (replacement ? fallback?.unregister : result.unregister)?.()
    },
  }
}
