/**
 * filler.js 的离线自测：验证反水话检测的判定口径。
 *
 * 覆盖：任务列出的全部中英文水话、长句与带结论的句子、空串与非字符串、
 * 28/29 字符边界、正则导出可用性，以及 isSubstantiveReport 与 stripFiller 的语义。
 *
 * 用法：node test/filler-selftest.mjs
 */

const {
  MAX_FILLER_CHARS,
  ZH_FILLER_RE,
  EN_FILLER_RE,
  isHollowFiller,
  stripFiller,
  isSubstantiveReport,
} = await import(new URL('../src/filler.js', import.meta.url).href)

const results = []
const check = (name, ok, detail) => results.push({ name, ok, detail: detail ?? '' })

// ---- 1. 导出可用性 ----
{
  check('MAX_FILLER_CHARS 为 28', MAX_FILLER_CHARS === 28, String(MAX_FILLER_CHARS))
  check('ZH_FILLER_RE 是 RegExp', ZH_FILLER_RE instanceof RegExp)
  check('EN_FILLER_RE 是 RegExp', EN_FILLER_RE instanceof RegExp)
  check('ZH_FILLER_RE.test 可用', ZH_FILLER_RE.test('让我看看') === true)
  check('EN_FILLER_RE.test 可用', EN_FILLER_RE.test('let me check') === true)
  check('正则大小写不敏感', EN_FILLER_RE.test('OK') === true && EN_FILLER_RE.test('LET ME CHECK') === true)
}

// ---- 2. 中文水话 ----
{
  const zhFillers = [
    '好的', '好', '行', '收到', '明白', '了解', '嗯',
    '让我看看', '让我再查一下', '我先看看', '让我检查一下', '我来看看', '让我试一下',
    '继续排查', '正在处理', '思考中', '稍等一下',
    '好的，我再查一下', '收到，让我先看看', '嗯，继续检查',
  ]
  for (const s of zhFillers) {
    check(`中文水话：「${s}」`, isHollowFiller(s) === true)
  }
}

// ---- 3. 英文水话 ----
{
  const enFillers = [
    'ok', 'okay', 'sure', 'got it', 'alright',
    'let me check', 'let me look', 'let me see', 'let me try',
    'checking', 'looking into it', 'investigating', 'continuing',
    'working on it', 'one moment', 'hold on', 'thinking',
    'let me check it', 'let me check that', 'let me see this', 'let me try again',
    'let me look into that', 'looking into this', 'ok let me check',
    'ok, let me check', 'sure, one moment', 'got it, hold on',
  ]
  for (const s of enFillers) {
    check(`英文水话：「${s}」`, isHollowFiller(s) === true)
  }
}

// ---- 4. 带实质内容的句子不判为水话 ----
{
  check('长句不是水话', isHollowFiller('让我看看这个报错的原因，然后修复它') === false)
  check('结论句不是水话', isHollowFiller('完成了，测试通过') === false)
  check('水话加结论不是水话', isHollowFiller('好的，测试通过了') === false)
  check('英文长句不是水话', isHollowFiller('let me check the logs and found a null pointer in auth.js') === false)
  check('英文水话加结论不是水话', isHollowFiller('ok, the tests pass now') === false)
}

// ---- 5. 空串与非字符串 ----
{
  check('空串不是水话', isHollowFiller('') === false)
  check('纯空白不是水话', isHollowFiller('   \n\t ') === false)
  check('null 不是水话', isHollowFiller(null) === false)
  check('undefined 不是水话', isHollowFiller(undefined) === false)
  check('数字不是水话', isHollowFiller(42) === false)
  check('对象不是水话', isHollowFiller({}) === false)
  check('数组不是水话', isHollowFiller([]) === false)
}

// ---- 6. 28/29 字符边界 ----
{
  // 连续空白会先被压缩、去首尾再量长度，所以用尾部空格补位不改变判定；
  // 用正则结尾允许的标点把规范化后的长度精确补到 28/29。
  const exactly28 = '好的' + '。'.repeat(MAX_FILLER_CHARS - 2)
  const tooLong = '好的' + '。'.repeat(MAX_FILLER_CHARS - 1)
  check('边界：恰好 28 字符是水话', exactly28.length === 28 && isHollowFiller(exactly28) === true, `len=${exactly28.length}`)
  check('边界：29 字符不是水话', tooLong.length === 29 && isHollowFiller(tooLong) === false, `len=${tooLong.length}`)
  const en28 = 'ok' + '!'.repeat(MAX_FILLER_CHARS - 2)
  const en29 = 'ok' + '!'.repeat(MAX_FILLER_CHARS - 1)
  check('边界：英文恰好 28 字符是水话', en28.length === 28 && isHollowFiller(en28) === true, `len=${en28.length}`)
  check('边界：英文 29 字符不是水话', en29.length === 29 && isHollowFiller(en29) === false, `len=${en29.length}`)
  check('边界：尾部空白压缩后再量', isHollowFiller('好的' + ' '.repeat(40)) === true)
  check('边界：词间空白不影响判定', isHollowFiller('好的，  我再查一下') === true)
  check('边界：换行压缩后判定', isHollowFiller('好的\n我再查一下') === true)
}

// ---- 7. isSubstantiveReport 语义 ----
{
  check('实质：空串不算实质', isSubstantiveReport('') === false)
  check('实质：纯空白不算实质', isSubstantiveReport('  \n ') === false)
  check('实质：水话不算实质', isSubstantiveReport('好的') === false)
  check('实质：英文水话不算实质', isSubstantiveReport('ok') === false)
  check('实质：结论句算实质', isSubstantiveReport('完成了，测试通过') === true)
  check('实质：长句算实质', isSubstantiveReport('让我看看这个报错的原因，然后修复它') === true)
  check('实质：水话加结论算实质', isSubstantiveReport('好的，测试通过了') === true)
  check('实质：非字符串不算实质', isSubstantiveReport(null) === false && isSubstantiveReport(42) === false)
}

// ---- 8. stripFiller ----
{
  check('剥离：纯水话返回空串', stripFiller('好的') === '')
  check('剥离：水话短语返回空串', stripFiller('收到，让我先看看') === '')
  check('剥离：去掉开头应答语', stripFiller('好的，测试通过了') === '测试通过了')
  check('剥离：英文开头应答语去掉', stripFiller('ok, the tests pass now') === 'the tests pass now')
  check('剥离：空串返回空串', stripFiller('') === '')
  check('剥离：非字符串返回空串', stripFiller(null) === '')
  check('剥离：实质句原样保留', stripFiller('让我看看这个报错的原因，然后修复它') === '让我看看这个报错的原因，然后修复它')
}

// ---- 输出 ----
const failed = results.filter((r) => !r.ok)
for (const r of results) {
  if (!r.ok) process.stdout.write(`FAIL  ${r.name}${r.detail ? ' :: ' + r.detail : ''}\n`)
}
process.stdout.write(`\n${results.length - failed.length}/${results.length} passed\n`)
if (failed.length > 0) process.exitCode = 1
