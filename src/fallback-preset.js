/**
 * CK 模式的降级回退：DSH 版本超出 CK 已验证范围时，不加载 CK 功能，
 * 但注册一个 id 同为 ck、内容为当前 DSH 自带 PTC 预设清单的预设，
 * 让历史 CK 会话（header 里记录 agentPreset:"ck"）仍能打开并继续工作。
 *
 * 为什么需要：DSH 加载会话时按会话记录的 preset id 精确查找，找不到就抛
 * agent-preset/not-found，会话打不开。CK 的静态预设行在版本超出时被禁用，
 * 所以必须补一个同 id 的预设；用当前安装自带的官方 PTC 清单，能最大限度
 * 跟随宿主版本变化，而不是拷一份会过期的静态清单。
 *
 * 判据与 src/cordis.patch.yml 的版本门控保持一致（已适配 0.3.x / 0.4.x）。
 * 不使用 semver 包：profile 里不能保证解析得到它。
 *
 * @module dsh-ck-mode/fallback-preset
 */

import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

/** 已验证的 DSH 主次版本：0.3.x / 0.4.x。超出范围才触发回退。 */
const SUPPORTED_RELEASE = /^0[.](3|4)[.]/

/** 回退时展示的名称与描述。 */
const FALLBACK_NAME = 'CK 模式（PTC 回退）'
const FALLBACK_DESCRIPTION = '当前 DSH 版本超出 CK 模式支持范围，已回退为 PTC 模式；请更新插件。'

/**
 * 运行版本是否仍在 CK 已验证范围内。没有 runtimeVersion（非 profile 启动）时
 * 视为范围内，保持现有行为。
 * @param {string | undefined} runtimeVersion
 */
export function ckSupported(runtimeVersion) {
  if (typeof runtimeVersion !== 'string' || runtimeVersion === '') return true
  return SUPPORTED_RELEASE.test(runtimeVersion)
}

/**
 * 从当前 DSH 安装目录定位官方 PTC 预设文件。
 * @param {object} profileContext - 启动器提供的 profileContext 服务
 */
function ptcPresetFile(profileContext) {
  const anchor = profileContext?.installAnchor
  if (typeof anchor !== 'string' || anchor === '') return undefined
  // installAnchor 指向 <node_modules>/@deepseek-ai/dsh/package.json，向上三级是 node_modules。
  const nodeModules = path.dirname(path.dirname(path.dirname(anchor)))
  const file = path.join(nodeModules, '@deepseek-ai', 'dsh-web-app', 'presets', 'ptc.patch.yml')
  return fs.existsSync(file) ? file : undefined
}

/**
 * 解析 YAML 并保留 !!js 表达式对象，供预设子行激活时由加载器求值。
 * @param {string} text - 官方 ptc.patch.yml 全文
 */
export function parsePtcYaml(text) {
  const yaml = loadYaml()
  const JsExprType = new yaml.Type('tag:yaml.org,2002:js', {
    kind: 'scalar',
    resolve: (data) => ({ __jsExpr: data }),
    construct: (data) => ({ __jsExpr: data }),
  })
  const schema = yaml.DEFAULT_SCHEMA.extend([JsExprType])
  return yaml.load(text, { schema })
}

/**
 * 解析 yaml 模块；优先 profile 可解析的 js-yaml。
 * 候选基点依次是：本模块文件（生产环境插件位于 profile 的 node_modules 内，
 * 模块链即可命中）；开发自测时源文件不在 profile 里，模块链解析不到，
 * 补 profile 目录（环境变量 DSH_PROFILE_DIR 或 DSH_HOME/profiles/DSH_PROFILE）
 * 作为解析基点。生产环境第一个候选即命中，不会走到环境变量分支。
 */
export function loadYaml() {
  const candidates = [import.meta.url, fileURLToPath(import.meta.url)]
  const profileDir = process.env.DSH_PROFILE_DIR
  const dshHome = process.env.DSH_HOME
  const dshProfile = process.env.DSH_PROFILE
  if (typeof profileDir === 'string' && profileDir !== '') {
    candidates.push(path.join(profileDir, 'dsh-ck-mode-selftest.js'))
  } else if (typeof dshHome === 'string' && dshHome !== '' && typeof dshProfile === 'string' && dshProfile !== '') {
    candidates.push(path.join(dshHome, 'profiles', dshProfile, 'dsh-ck-mode-selftest.js'))
  }
  for (const base of candidates) {
    try {
      return createRequire(base)('js-yaml')
    } catch { /* 试下一个基点 */ }
  }
  throw new Error('js-yaml is not resolvable')
}

/**
 * 读官方 PTC 清单里的 plugins 数组。
 * @param {unknown} doc - 解析后的 YAML 文档
 */
function ptcPlugins(doc) {
  const rows = Array.isArray(doc) ? doc : []
  for (const row of rows) {
    const list = row?.insert
    if (!Array.isArray(list)) continue
    for (const entry of list) {
      if (entry?.config?.id === 'ptc' && Array.isArray(entry.config.plugins)) return entry.config.plugins
    }
  }
  return undefined
}

/**
 * 尝试加载官方 PTC 预设清单。失败时不抛错，返回 undefined 让调用方降级。
 * @param {object} profileContext - 启动器提供的 profileContext 服务
 */
export function readOfficialPtcPlugins(profileContext) {
  try {
    const file = ptcPresetFile(profileContext)
    if (file === undefined) return undefined
    const doc = parsePtcYaml(fs.readFileSync(file, 'utf8'))
    return ptcPlugins(doc)
  } catch (error) {
    return { error: String(error?.message ?? error) }
  }
}

/**
 * 把官方 PTC 清单包装成 id 仍为 ck 的回退预设定义。
 * @param {object} profileContext - 启动器提供的 profileContext 服务
 * @returns {{ definition?: object, error?: string }}
 */
export function buildFallbackPresetDefinition(profileContext) {
  const plugins = readOfficialPtcPlugins(profileContext)
  if (!Array.isArray(plugins)) {
    return { error: plugins?.error ?? 'official PTC preset file is unavailable' }
  }
  return {
    definition: {
      id: 'ck',
      name: FALLBACK_NAME,
      description: FALLBACK_DESCRIPTION,
      order: 6,
      plugins,
    },
  }
}

/**
 * 版本超出支持范围时，向注册中心注册回退的 ck 预设；已在范围内则什么都不做。
 * @param {object} ctx - 插件上下文
 * @returns {Promise<{ fallback: boolean, error?: string }>}
 */
export async function ensureFallbackPreset(ctx) {
  const profileContext = typeof ctx.get === 'function' ? ctx.get('profileContext') : undefined
  if (ckSupported(profileContext?.runtimeVersion)) return { fallback: false }
  const built = buildFallbackPresetDefinition(profileContext)
  if (built.definition === undefined) {
    ctx.logger?.warn?.(`ck-mode: 回退预设无法加载：${built.error}`)
    return { fallback: false, error: built.error }
  }
  try {
    await ctx.agentPresets.register(built.definition)
    return { fallback: true }
  } catch (error) {
    const message = String(error?.message ?? error)
    // 重复 id（比如调用方重入）不视为失败，静默让位。
    if (!/Duplicate agent preset/i.test(message)) {
      ctx.logger?.warn?.(`ck-mode: 回退预设注册失败：${message}`)
    }
    return { fallback: false, error: message }
  }
}