/**
 * CK 模式的根级配置行。
 *
 * 预设内部的 ck-progress 行不在 profile 的 Loader 树里：profile 的 cordis.patch.yml
 * 按 id 覆盖不到它（patch 组合只递归 group: true 的 config 数组）。所以可调参数放在
 * 根级的 ck-config 行，由本插件通过 ctx.provide('ckConfig', ...) 提供给预设内的
 * ck-progress 读取（ctx.get('ckConfig')）。
 *
 * @module dsh-ck-mode/config
 */

/** Loader 行里的插件名，用于诊断。 */
export const name = 'ck-config'

/**
 * 安装根级配置行。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 根作用域的插件上下文。
 * @param {object} [config] - Loader 行配置。
 */
export function apply(ctx, config) {
  ctx.provide('ckConfig', { ...(config ?? {}) })
}
