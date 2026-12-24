import { describe, expect, it } from 'vitest'
import type { LocalResult } from './localReader'
import { canOfferLocalReading, cloudReadingReview } from './readingSafety'
import { speakableMath } from '../ui/Readback'
import { compose } from '../handwriting/compose'
import { GLYPHS } from '../handwriting/glyphs'

const read = (literal: string, labels: string[], extra: Partial<LocalResult> = {}): LocalResult => ({
  literal, status: 'unsupported', result: null, verdict: null, reason: '', clarify: [], guards: [], reliable: false, gate: [],
  tokens: labels.map((label, i) => ({ label, p: 0.95, alternatives: [], bbox: { minx: i * 30, maxx: i * 30 + 10, miny: 0, maxy: 30, w: 10, h: 30 }, strokeIdx: [i] })), ...extra,
})

describe('recognition handoff safety', () => {
  it('keeps a recognized variable available for confirmation without claiming arithmetic support', () => {
    expect(canOfferLocalReading(read('2 x + 1', ['2', 'x', '+', '1']))).toBe(true)
  })
  it.each(['unk', 'something else'])('never offers an unknown %s as a usable reading', (label) => {
    expect(canOfferLocalReading(read('□ x', [label, 'x']))).toBe(false)
    expect(canOfferLocalReading(read('x', [label]))).toBe(false)
  })
  it('lets cloud recognition handle a symbol absent from the small model', () => {
    const r = cloudReadingReview(read('□', ['unk']), '∫ x dx')
    expect(r.required).toBe(false)
    expect(r.alternative).toBeUndefined()
  })
  it('requires confirmation when cloud agrees with an unanswered slash question', () => {
    const r = read('9 / - 23 =', ['9', '/', '-', '2', '3', '='], { status: 'clarify', guards: [{ index: 1, guard: 'G1 position' }], clarify: [{ index: 1, question: 'Is this 1 or / ?', options: ['1', '/', 'something else'] }] })
    expect(cloudReadingReview(r, '9/-23=').required).toBe(true)
  })
  it('preserves cross ambiguity instead of treating cloud confidence as a student answer', () => {
    const r = read('2 x 3', ['2', 'x', '3'], { status: 'clarify', clarify: [{ index: 1, question: 'Which cross?', options: ['×', 'x'] }] })
    expect(cloudReadingReview(r, '2*3')).toMatchObject({ required: true, alternative: '2 x 3' })
  })
  it.each([['91 - 23', '9/-23'], ['2x+1', '2×+1']])('asks about confusable-only disagreement %s / %s', (literal, cloud) => {
    expect(cloudReadingReview(read(literal, [...literal.replace(/\s/g, '')]), cloud).required).toBe(true)
  })
  it('retains punctuation checks and handles leading zeroes without a local result', () => {
    expect(cloudReadingReview(read('0.5', ['0', '.', '5']), '05').required).toBe(true)
    expect(cloudReadingReview(undefined, '05 + 2').required).toBe(true)
  })
  it('does not reject an ordinary consistent reading or invent an empty-cloud alternative', () => {
    expect(cloudReadingReview(read('3 + 2 =', ['3', '+', '2', '=']), '3+2=').required).toBe(false)
    expect(cloudReadingReview(read('/', ['/'], { guards: [{ index: 0, guard: 'G1' }] }), '').required).toBe(false)
  })
  it('skips false cross ambiguity when cloud reading has explicit exponents', () => {
    const r = read('2 × + 3 × = 5 ×', ['2', '×', '+', '3', '×', '=', '5', '×'], {
      status: 'clarify',
      clarify: [{ index: 1, question: 'Which cross?', options: ['×', 'x'] }],
    })
    expect(cloudReadingReview(r, '2^x + 3^x = 5^x').required).toBe(false)
  })
  it.each([
    ['6 × 7 =', '6×7='],
    ['(4 + 6) × 2 =', '(4+6)×2='],
    ['2 × + 5 = 11', '2x+5=11'],
  ])('skips false cross ambiguity for unambiguous context %s -> %s', (literal, cloud) => {
    const r = read(literal, [...literal.replace(/\s/g, '')], {
      status: 'clarify',
      clarify: [{ index: 1, question: 'Which cross?', options: ['×', 'x'] }],
    })
    expect(cloudReadingReview(r, cloud).required).toBe(false)
  })
})

describe('P1 accessibility & stroke glyphs', () => {
  it('keeps minus sign in aria-label text', () => {
    expect(speakableMath('52 - 18 =')).toBe('52 minus 18 =')
    expect(speakableMath('52 − 18 =')).toBe('52 minus 18 =')
  })
  it('defines dedicated glyphs for :, …, ô, *, and ^ and composes subscripts', () => {
    for (const ch of [':', '…', 'ô', '*', '^']) {
      expect(GLYPHS[ch]).toBeDefined()
      expect(GLYPHS[ch]).not.toBe(GLYPHS['·'])
    }
    const style = { height: 24, slant: 0, width: 2, seed: 1 }
    const out = compose("∫₀¹ x²: … L'Hôpital", style)
    expect(out.strokes.length).toBeGreaterThan(10)
  })
})
