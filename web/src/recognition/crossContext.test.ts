import { describe, expect, it } from 'vitest'
import workerSrc from '../../public/reader/nova-reader-v3g.mjs?raw'
// @ts-expect-error ESM worker helper module
import { readLine } from '../../public/reader/nova-reader-v3g.mjs'

function runContextRule(tokens: { label: string; pCross?: number; p?: number }[]) {
  const src = String(workerSrc)
  const start = src.indexOf('const hasOtherVar =')
  const end = src.indexOf('for (const [i, t] of res.tokens.entries()) {')
  expect(start).toBeGreaterThan(0)
  expect(end).toBeGreaterThan(start)
  const snippet = src.slice(start, end)
  const fn = new Function('res', 'conf', 'DIGITS', `${snippet}\nreturn res.tokens`)
  const res = {
    tokens: tokens.map((t) => ({ label: t.label, p: t.p ?? 0.96, pCross: t.pCross ?? 0.97, resolvedBy: undefined as string | undefined, crossAmbiguous: false })),
  }
  return fn(res, 0.75, '0123456789') as { label: string; resolvedBy?: string; crossAmbiguous: boolean }[]
}

describe('local CNN × vs x context disambiguation (nova-reader-v3g.mjs)', () => {
  it('resolves unambiguous variable x without prompting (2x + 5 = 11, 3x = 16, x + 2 = 7)', () => {
    expect(typeof readLine).toBe('function')
    const t1 = runContextRule([{ label: '2' }, { label: '×' }, { label: '+' }, { label: '5' }, { label: '=' }, { label: '1' }, { label: '1' }])
    expect(t1[1]).toMatchObject({ label: 'x', resolvedBy: 'context', crossAmbiguous: false })

    const t2 = runContextRule([{ label: '3' }, { label: '×' }, { label: '=' }, { label: '1' }, { label: '6' }])
    expect(t2[1]).toMatchObject({ label: 'x', resolvedBy: 'context', crossAmbiguous: false })

    const t3 = runContextRule([{ label: '×' }, { label: '+' }, { label: '2' }, { label: '=' }, { label: '7' }])
    expect(t3[0]).toMatchObject({ label: 'x', resolvedBy: 'context', crossAmbiguous: false })
  })

  it('resolves unambiguous plain multiplication with trailing = (6 × 7 =, (4 + 6) × 2 =)', () => {
    const t1 = runContextRule([{ label: '6' }, { label: 'x' }, { label: '7' }, { label: '=' }])
    expect(t1[1]).toMatchObject({ label: '×', resolvedBy: 'context', crossAmbiguous: false })

    const t2 = runContextRule([{ label: '(' }, { label: '4' }, { label: '+' }, { label: '6' }, { label: ')' }, { label: 'x' }, { label: '2' }, { label: '=' }])
    expect(t2[5]).toMatchObject({ label: '×', resolvedBy: 'context', crossAmbiguous: false })
  })

  it('keeps clarification prompt for genuinely ambiguous cross (2 x 3 without =)', () => {
    const t = runContextRule([{ label: '2' }, { label: 'x' }, { label: '3' }])
    expect(t[1].crossAmbiguous).toBe(true)
    expect(t[1].resolvedBy).toBeUndefined()
  })

  it('keeps clarification prompt when another variable is present (2 x y =)', () => {
    const t = runContextRule([{ label: '2' }, { label: 'x' }, { label: 'y' }, { label: '=' }])
    expect(t[1].crossAmbiguous).toBe(true)
  })
})
