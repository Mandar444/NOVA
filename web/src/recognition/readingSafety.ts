import type { LocalResult } from './localReader'

/** Recognition and arithmetic support are different: a confirmed x is readable even though the small
 * arithmetic parser cannot evaluate it. A placeholder/unknown symbol is never a usable transcription. */
export function canOfferLocalReading(read: LocalResult): boolean {
  return !!read.literal.trim() && !/[□�]/u.test(read.literal) && read.tokens.length > 0 &&
    read.tokens.every((t) => t.label !== 'unk' && t.label !== 'something else')
}

const compact = (text: string) => text.replace(/\s+/g, '').replace(/[−–]/g, '-').replace(/\*/g, '×')

/** A cloud answer is another reading, not proof that an unresolved local symbol question was answered.
 * These checks only request confirmation; they never substitute symbols or change the written maths. */
export function cloudReadingReview(local: LocalResult | undefined, cloudText: string) {
  const reasons: string[] = []
  if (/(^|[^\d.])0\d/.test(cloudText)) reasons.push('possible missing decimal point')
  if (local) {
    if (['.', ','].some((mark) => local.tokens.filter((t) => t.label === mark && t.p >= 0.5).length > cloudText.split(mark).length - 1))
      reasons.push('a handwritten punctuation mark is missing')
    if (local.guards.length || local.clarify.some((q) =>
      (q.options.includes('1') && q.options.includes('/')) || (q.options.includes('x') && q.options.includes('×'))))
      reasons.push('a symbol question is still unresolved')
    const a = compact(local.literal), b = compact(cloudText)
    // Catch a confusable-only disagreement even if its runner-up fell below the model's option threshold.
    if (a && a !== b && a.replace(/[1/]/g, '§') === b.replace(/[1/]/g, '§')) reasons.push('the readings disagree about 1 or /')
    if (a && a !== b && a.replace(/[x×]/g, '§') === b.replace(/[x×]/g, '§')) reasons.push('the readings disagree about x or ×')
  }
  const alternative = local && canOfferLocalReading(local) && compact(local.literal) !== compact(cloudText) ? local.literal : undefined
  return { required: !!cloudText.trim() && reasons.length > 0, reasons, alternative }
}
