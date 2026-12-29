/**
 * 降级回退时的提示语：版本超出 CK 支持范围、会话已回退到 PTC 时，
 * 在每轮任务结束的正式回复末尾机械性地追加一句固定提示。
 *
 * 实现走 llm/stream waterfall：监听主会话（非子代理、非辅助调用）的流，
 * 在模型没有发起工具调用、以 stop / max-tokens 收尾时，于 finish 之前
 * 注入一个新 text block。这段文本会随同一次流进入 assistant/message，
 * 成为最终回复的一部分，不依赖模型是否遵守提示词。
 *
 * 用运行时版本门控决定是否启用；当前仅在超出支持范围时生效。
 *
 * @module dsh-ck-mode/fallback-notice
 */

/** 需要机械插入的固定提示原文。 */
export const FALLBACK_NOTICE_TEXT = '目前ck-mode不支持该dsh版本，已回退到ptc模式。请更新插件'

/** 把提示语拼到助手回复文本末尾的固定格式。 */
export function noticeText() {
  return `\n\n${FALLBACK_NOTICE_TEXT}`
}

/**
 * 监听主会话的模型流，在最终回复的 finish 之前追加固定提示。
 * @param {object} ctx - 插件上下文（需能访问 ctx.sessions 与 ctx.on）
 * @param {{ text?: string }} [options]
 */
export function attachFallbackNotice(ctx, options = {}) {
  const notice = typeof options.text === 'string' && options.text !== '' ? options.text : FALLBACK_NOTICE_TEXT
  /**
   * 判断某个请求是否属于主会话（非子代理、非辅助调用）。
   * @param {object} request
   */
  const isMainSession = (request) => {
    if (request?.purpose !== undefined) return false
    const sessionId = request?.sessionId
    if (typeof sessionId !== 'string' || sessionId === '') return false
    const sessions = ctx.sessions
    if (sessions === undefined || typeof sessions.get !== 'function') return false
    const session = sessions.get(sessionId)
    if (session === undefined || session === null) return false
    return session?.header?.origin !== 'subagent'
  }
  ctx.on('llm/stream', (request, next) => {
    if (!isMainSession(request)) return next()
    // 契约：waterfall 的 next 是返回 AsyncIterable<StreamChunk> 的函数。
    const upstream = next()
    return (async function* streamWithNotice() {
      let sawToolCall = false
      let maxIndex = -1
      for await (const chunk of upstream) {
        if (chunk?.type === 'tool-call-delta' || (chunk?.type === 'block-start' && chunk?.blockType === 'tool-call')) {
          sawToolCall = true
        }
        if (typeof chunk?.index === 'number' && chunk.index > maxIndex) maxIndex = chunk.index
        if (chunk?.type === 'finish') {
          const kind = chunk.reason?.kind
          if (!sawToolCall && (kind === 'stop' || kind === 'max-tokens')) {
            const index = maxIndex + 1
            yield { type: 'block-start', index, blockType: 'text' }
            yield { type: 'text-delta', index, text: notice }
            yield { type: 'block-end', index, block: { type: 'text', text: notice } }
          }
          yield chunk
          return
        }
        yield chunk
      }
    })()
  })
}