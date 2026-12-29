/**
 * 水话检测（反水话检测）：纯函数模块，无宿主依赖。
 *
 * 吸收自 caseclose/dsh-whip-supervisor 的 ZH_FILLER_RE / EN_FILLER_RE / isHollowFiller：
 * 短过渡语（不超过 MAX_FILLER_CHARS 字符，中文或英文）没有实质汇报内容。ck-progress 的
 * settleResponse 用 isSubstantiveReport 决定是否清零沉默计数，避免模型用「好的」
 * 「let me check」这类水话顶替真实汇报。
 *
 * 判定口径：
 * 1. 非字符串返回 false；
 * 2. 先 trim 并压缩连续空白，再量长度；空串或长度 > MAX_FILLER_CHARS 返回 false；
 * 3. 整段文本匹配中文或英文水话正则之一即为 true。两条正则都首尾锚定、只允许
 *    少量结尾标点，因此带实质内容的句子不会命中。
 *
 * 与参考实现的差异（小幅修正）：
 * - 参考的「让?我」漏掉「我来看看」变体（「来」在「我」之后），改为「让?我(?:来)?」；
 * - 动词表补充「看一下」，与已有的「看看/看一看/看下」对齐。
 *
 * 本模块不静态导入任何宿主包，也不使用任何 Node 内置模块，0.3.x / 0.4.x 均可用。
 *
 * @module dsh-ck-mode/filler
 */

/** 水话的最大字符数：超过就视为带实质内容，不算水话。 */
export const MAX_FILLER_CHARS = 28

/**
 * 中文水话正则：整句只有短过渡语才算水话。
 * 第一分支是应答词（好/好的/行/收到/明白/了解/嗯）加可选续句「让我看看/继续排查/
 * 正在处理/稍等一下」等；其余分支是独立的「让我看看/继续排查/正在处理/思考中/稍等」。
 * 结尾的 [。！!，,、\.…~\s]* 允许少量收尾标点。
 */
export const ZH_FILLER_RE = /^(?:(?:好(?:的)?|行|收到|明白|了解|嗯)(?:[，,、\s]+(?:让?我(?:来)?(?:再|先|继续)?(?:看看|看一看|看一下|查一下|检查一下|排查一下|试一下|试试|处理一下|看下|查下|验证一下|确认一下)|继续(?:排查|检查|查看|处理|执行|分析)?|正在(?:处理|检查|查看|排查|分析|思考)|稍等(?:一下)?))?|让?我(?:来)?(?:再|先|继续)?(?:看看|看一看|看一下|查一下|检查一下|排查一下|试一下|试试|处理一下|看下|查下|验证一下|确认一下)|继续(?:排查|检查|查看|处理|执行|分析)?|正在(?:处理|检查|查看|排查|分析|思考)|思考中|稍等(?:一下)?)[。！!，,、\.…~\s]*$/i

/**
 * 英文水话正则：应答词（ok/okay/sure/got it/alright）加可选续句，或独立的
 * 「let me check/looking into it/working on it/one moment」等，带 that/this/it/again 变体。
 */
export const EN_FILLER_RE = /^(?:(?:ok(?:ay)?|sure|got it|alright)(?:[,\.\s]+(?:let me (?:check|look|see|try|inspect|continue|investigate|verify)(?: into)?(?: (?:that|this|it|again|further|more))?|checking|looking(?: into (?:this|that|it))?|investigating|continuing|working on it|one moment|hold on))?|let me (?:check|look|see|try|inspect|continue|investigate|verify)(?: into)?(?: (?:that|this|it|again|further|more))?|checking|looking(?: into (?:this|that|it))?|investigating|continuing|working on it|one moment|hold on|thinking)[.!…,\s]*$/i

/** 开头的水话短语：应答词加标点，供 stripFiller 去掉开头。 */
const LEAD_ACK_RE = /^(?:(?:好(?:的)?|行|收到|明白|了解|嗯|ok(?:ay)?|sure|got it|alright)[，,。、.\s]+)+/i

/**
 * 规范化空白：压缩连续空白为单个空格并去掉首尾。非字符串返回空串。
 * @param {unknown} text
 * @returns {string}
 */
function normalizeText(text) {
  if (typeof text !== 'string') return ''
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * 判断整段文本是否是水话（没有实质汇报内容）。
 * 非字符串、空串、超过 MAX_FILLER_CHARS 都返回 false；
 * 空白规范化后命中任一正则返回 true。
 * @param {unknown} text
 * @returns {boolean}
 */
export function isHollowFiller(text) {
  const trimmed = normalizeText(text)
  if (!trimmed || trimmed.length > MAX_FILLER_CHARS) return false
  return ZH_FILLER_RE.test(trimmed) || EN_FILLER_RE.test(trimmed)
}

/**
 * 去掉水话后返回剩余文本，供调用方判断是否还有实质内容。
 * 整段是水话返回空串；否则去掉开头的应答短语（如「好的，」「ok, 」），其余保留。
 * @param {unknown} text
 * @returns {string}
 */
export function stripFiller(text) {
  const trimmed = normalizeText(text)
  if (!trimmed || isHollowFiller(trimmed)) return ''
  return trimmed.replace(LEAD_ACK_RE, '').trim()
}

/**
 * 判断文本是否算实质汇报：trim 后非空且不是水话。
 * ck-progress 的 settleResponse 用它决定是否清零沉默计数。
 * @param {unknown} text
 * @returns {boolean}
 */
export function isSubstantiveReport(text) {
  const trimmed = normalizeText(text)
  return trimmed !== '' && !isHollowFiller(trimmed)
}
