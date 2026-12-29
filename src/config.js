/**
 * CK 模式的根级配置行。
 *
 * 预设清单不再是 cordis.patch.yml 里的静态拷贝：本插件在运行时调用 ensureCkPreset，
 * 从当前 DSH 自带的官方 PTC 清单现场派生 CK 预设（见 src/preset-derive.js）：
 *   1. ctx.agentPresets.readDocument('ptc') 拿清单文本；
 *   2. 失败时读安装目录的 ptc.patch.yml（profileContext.installAnchor 推导）；
 *   3. 都失败只告警，不影响根级 ck-config 行的挂载。
 * 派生差异：persona 前缀替换为 CK 文案、移除 progress-updates、
 * tool-todo 关闭官方提醒、在 tool-registry-ptc 之后插入 ck-progress 行。
 *
 * 版本门控不变：DSH 版本超出 CK 已验证范围（0.3.x / 0.4.x）时，ensureCkPreset
 * 内部转用回退分支——把 PTC 清单原样注册成同 id 的 ck 预设（见 fallback-preset.js），
 * 并挂上回退提示语监听，让历史 CK 会话仍能打开，且每轮正式回复末尾机械性追加提示。
 *
 * 预设内部的 ck-progress 行不在 profile 的 Loader 树里：profile 的 cordis.patch.yml
 * 按 id 覆盖不到它（patch 组合只递归 group: true 的 config 数组）。所以可调参数放在
 * 根级的 ck-config 行，由本插件通过 ctx.provide('ckConfig', ...) 提供给预设内的
 * ck-progress 读取（ctx.get('ckConfig')）。
 *
 * @module dsh-ck-mode/config
 */

import { ckSupported } from './fallback-preset.js'
import { ensureCkPreset } from './preset-derive.js'
import { attachFallbackNotice } from './fallback-notice.js'

/** Loader 行里的插件名，用于诊断。 */
export const name = 'ck-config'

/** 依赖的宿主服务：agentPresets 用于注册 ck 预设。 */
export const inject = ['agentPresets', 'sessions']

/**
 * 安装根级配置行。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 根作用域的插件上下文。
 * @param {object} [config] - Loader 行配置。
 */
export function apply(ctx, config) {
  ctx.provide('ckConfig', { ...(config ?? {}) })
  const profileContext = typeof ctx.get === 'function' ? ctx.get('profileContext') : undefined
  if (!ckSupported(profileContext?.runtimeVersion)) {
    // 超范围：先挂上回退提示语监听（参数方案在 fallback-notice.js）。
    try {
      attachFallbackNotice(ctx, { text: config?.fallbackNotice })
    } catch (error) {
      ctx.logger?.warn?.(`ck-mode: 回退提示语挂载失败：${String(error?.message ?? error)}`)
    }
  }
  /** 启动预设注册并返回清理函数；失败已在 ensureCkPreset 内部告警。 */
  const launch = async () => {
    try {
      const result = await ensureCkPreset(ctx)
      return typeof result?.unregister === 'function' ? result.unregister : async () => {}
    } catch (error) {
      ctx.logger?.warn?.(`ck-mode: CK 预设注册失败：${String(error?.message ?? error)}`)
      return async () => {}
    }
  }
  if (typeof ctx.effect === 'function') {
    // 真实 cordis：登记清理 effect，插件卸载时自动 unregister ck 预设。
    ctx.effect(() => launch(), 'ck-config:preset')
  } else {
    // 测试 mock 或不带 effect 能力的旧宿主：直接启动，不登记清理。
    void launch()
  }
}
