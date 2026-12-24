import type { LocalResult } from './localReader'

/** Recognition and arithmetic support are different: a confirmed x is readable even though the small
 * arithmetic parser cannot evaluate it. A placeholder/unknown symbol is never a usable transcription. */
export function canOfferLocalReading(read: LocalResult): boolean {
  return !!read.literal.trim() && !/[□�]/u.test(read.literal) && read.tokens.length > 0 &&
    read.tokens.every((t) => t.label !== 'unk' && t.label !== 'something else')
}

const compact = (text: string) => text.replace(/\s+/g, '').replace(/[−–]/g, '-').replace(/\*/g, '×')

/** True when every × / x / * in the cloud reading is structurally unambiguous (e.g. 2x+5=11, 2^x+3^x=5^x, or agreed 6×7=). */
function crossUnambiguous(localLiteral: string, cloudText: string): boolean {
  if (/[\^²³⁴⁵⁶⁷⁸⁹ˣⁿ]/.test(cloudText)) return true
  const c = compact(cloudText)
  const l = compact(localLiteral)
  // Cloud has only multiplication '×' (between operands) and local also read '×' (not letter 'x'): e.g. 6×7=, (4+6)×2=
  if (c.includes('×') && !/[a-z]/i.test(c) && l === c && !/×(?![\d(])|(?<![\d)])×/.test(c)) return true
  // Cloud has variable 'x' followed by an operator, relation, ')', or end (e.g. 2x+5=11): cannot be binary multiplication
  if (/[xX]/.test(c) && !/×/.test(c) && [...c.matchAll(/[xX]/g)].every((m) => {
    const nxt = c[m.index! + 1]
    return !nxt || /[+\-=<>^²³⁴⁵⁶⁷⁸⁹)]/.test(nxt)
  })) return true
  return false
}

/** A cloud answer is another reading, not proof that an unresolved local symbol question was answered.
 * These checks only request confirmation; they never substitute symbols or change the written maths. */
export function cloudReadingReview(local: LocalResult | undefined, cloudText: string) {
  const reasons: string[] = []
  if (/(^|[^\d.])0\d/.test(cloudText)) reasons.push('possible missing decimal point')
  if (local) {
    if (['.', ','].some((mark) => local.tokens.filter((t) => t.label === mark && t.p >= 0.5).length > cloudText.split(mark).length - 1))
      reasons.push('a handwritten punctuation mark is missing')
    const skipCross = crossUnambiguous(local.literal, cloudText)
    if (local.guards.length || local.clarify.some((q) =>
      (q.options.includes('1') && q.options.includes('/')) || (!skipCross && q.options.includes('x') && q.options.includes('×'))))
      reasons.push('a symbol question is still unresolved')
    const a = compact(local.literal), b = compact(cloudText)
    // Catch a confusable-only disagreement even if its runner-up fell below the model's option threshold.
    if (a && a !== b && a.replace(/[1/]/g, '§') === b.replace(/[1/]/g, '§')) reasons.push('the readings disagree about 1 or /')
    if (!skipCross && a && a !== b && a.replace(/[x×]/g, '§') === b.replace(/[x×]/g, '§')) reasons.push('the readings disagree about x or ×')
  }
  const alternative = local && canOfferLocalReading(local) && compact(local.literal) !== compact(cloudText) ? local.literal : undefined
  return { required: !!cloudText.trim() && reasons.length > 0, reasons, alternative }
}
