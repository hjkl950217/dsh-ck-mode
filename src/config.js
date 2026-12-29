/**
 * CK 模式的根级配置行。
 *
 * 预设内部的 ck-progress 行不在 profile 的 Loader 树里：profile 的 cordis.patch.yml
 * 按 id 覆盖不到它（patch 组合只递归 group: true 的 config 数组）。所以可调参数放在
 * 根级的 ck-config 行，由本插件通过 ctx.provide('ckConfig', ...) 提供给预设内的
 * ck-progress 读取（ctx.get('ckConfig')）。
 *
 * 这里还负责版本门控：DSH 版本超出 CK 已验证范围时，静态 preset-ck 行会被
 * cordis.patch.yml 的 disabled 表达式禁用，本行则注册一个 id 仍为 ck 的
 * 回退预设（内容取自当前 DSH 自带的官方 PTC 清单），并挂上回退提示语监听，
 * 让历史 CK 会话回退到 PTC 仍能打开，且每轮正式回复末尾机械性追加提示。
 *
 * @module dsh-ck-mode/config
 */

import { ensureFallbackPreset, ckSupported } from './fallback-preset.js'
import { attachFallbackNotice } from './fallback-notice.js'

/** Loader 行里的插件名，用于诊断。 */
export const name = 'ck-config'

/** 依赖的宿主服务：agentPresets 用于注册回退预设。 */
export const inject = ['agentPresets', 'sessions']

/**
 * 安装根级配置行。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 根作用域的插件上下文。
 * @param {object} [config] - Loader 行配置。
 */
export function apply(ctx, config) {
  ctx.provide('ckConfig', { ...(config ?? {}) })
  const profileContext = typeof ctx.get === 'function' ? ctx.get('profileContext') : undefined
  if (ckSupported(profileContext?.runtimeVersion)) return
  // 超范围：挂上回退提示语监听，再注册回退的 ck 预设（参数方案在 fallback-preset.js）。
  try {
    attachFallbackNotice(ctx, { text: config?.fallbackNotice })
  } catch (error) {
    ctx.logger?.warn?.(`ck-mode: 回退提示语挂载失败：${String(error?.message ?? error)}`)
  }
  void ensureFallbackPreset(ctx)
}
