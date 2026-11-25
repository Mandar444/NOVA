import { describe, expect, it } from 'vitest'
import { newPage } from '../notebook/doc'
import type { Page, Rect, Stroke, TutorAction } from '../notebook/types'
import { composeLines, placeInView, wrapLine } from './blocks'
import { placeBatch } from '../tutor/layout'

const inside = (r: Rect, v: Rect) => r.x >= v.x && r.y >= v.y && r.x + r.w <= v.x + v.w && r.y + r.h <= v.y + v.h
const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
const stroke = (x: number, y: number, w: number, h: number): Stroke => ({ id: `s${x}_${y}`, points: [{ x, y, t: 0, p: 0.5 }, { x: x + w, y: y + h, t: 1, p: 0.5 }], colour: '#000', width: 3 } as unknown as Stroke)
const page = (opts: Partial<Page> = {}): Page => ({ ...newPage('nb', 'p'), width: 6000, height: 6000, ...opts })

describe('placement in the visible notebook area', () => {
  it('writes where the student is looking, even far from the page origin', () => {
    const view = { x: 3000, y: 2500, w: 700, h: 500 }
    const at = placeInView(page(), 300, 120, view)!
    expect(inside({ ...at, w: 300, h: 120 }, view)).toBe(true)
  })

  it('works at any zoom (the view rectangle is already in notebook units)', () => {
    for (const scale of [0.5, 1, 2]) {
      const view = { x: 1000, y: 800, w: 900 / scale, h: 600 / scale }
      const at = placeInView(page(), 300, 120, view)!
      expect(inside({ ...at, w: 300, h: 120 }, view)).toBe(true)
    }
  })

  it('avoids the student ink and goes beside or below a visible source', () => {
    const view = { x: 0, y: 0, w: 900, h: 700 }
    const ink = stroke(60, 60, 300, 50)
    const at = placeInView(page({ strokes: [ink] }), 260, 100, view, { x: 60, y: 60, w: 300, h: 50 })!
    expect(overlaps({ ...at, w: 260, h: 100 }, { x: 50, y: 50, w: 320, h: 70 })).toBe(false)
    expect(at.x >= 360 || at.y >= 110).toBe(true)
  })

  it('stacks a second block under the first instead of scattering sideways', () => {
    const view = { x: 0, y: 0, w: 900, h: 900 }
    const first = { x: 100, y: 100, w: 300, h: 150 }
    const at = placeInView(page(), 300, 150, view, first, 'below')!
    expect(at.x).toBe(100)
    expect(at.y).toBeGreaterThan(first.y + first.h)
  })

  it('reports no room instead of covering the student work', () => {
    const view = { x: 0, y: 0, w: 400, h: 300 }
    const full = page({ strokes: [stroke(10, 10, 400, 300)] })
    expect(placeInView(full, 300, 120, view)).toBeNull()
  })

  it('a narrow (phone) view wraps long lines so the block fits instead of always asking where to write', () => {
    const style = { height: 22, width: 2, slant: 0, seed: 3 } as unknown as Parameters<typeof composeLines>[2]
    const line = 'The square on the hypotenuse equals the sum of the squares on the other two sides'
    const wide = composeLines('Pythagoras', [line], style)
    const narrow = composeLines('Pythagoras', [line], style, undefined, undefined, 330)
    expect(wide.w).toBeGreaterThan(330)
    expect(narrow.w).toBeLessThanOrEqual(330)
    expect(narrow.h).toBeGreaterThan(wide.h)
    expect(placeInView(page(), narrow.w, narrow.h, { x: 1800, y: 1500, w: 358, h: 690 })).not.toBeNull()
  })

  describe('maths-aware wrapping', () => {
    const style = { height: 22, width: 2, slant: 0, seed: 3 }
    const w = (s: string) => composeLines('', [s], style).w
    it('wraps prose between words but keeps an expression whole', () => {
      const line = 'In a right-angled triangle the sides satisfy a^2 + b^2 = c^2'
      const maxW = w('a^2 + b^2 = c^2') + 10
      const parts = wrapLine(line, maxW, style)
      expect(parts.length).toBeGreaterThan(1)
      expect(parts.some((p) => p.text === 'a^2 + b^2 = c^2' || p.text.endsWith('a^2 + b^2 = c^2'))).toBe(true)
      for (const p of parts) expect(/(^|\s)(=|\+)$|^(=|\+)(\s|$)/.test(p.text) && p.dx === 0).toBe(false) // no dangling operator
    })
    it('breaks a too-wide expression only before an operator, aligned under the equals sign', () => {
      const expr = 'c^2 = 3^2 + 4^2 = 9 + 16 = 25'
      const maxW = w('c^2 = 3^2 + 4^2') + 4
      const parts = wrapLine(expr, maxW, style)
      expect(parts.length).toBeGreaterThan(1)
      expect(parts[0].text.startsWith('c^2 =')).toBe(true)
      const eqX = w('c^2 =') - w('=')
      for (const p of parts.slice(1)) {
        expect(/^(=|\+)/.test(p.text)).toBe(true)
        if (p.text.startsWith('=')) expect(Math.abs(p.dx - eqX)).toBeLessThan(1)
      }
      expect(parts.map((p) => p.text).join(' ')).toBe(expr) // nothing lost or reordered
    })
    it('wraps a long heading too, so a narrow view does not reject the whole block', () => {
      const head = 'Solving the quadratic x^2 - 5x + 6 = 0 by factorising'
      expect(composeLines(head, ['x = 2 or x = 3'], style).w).toBeGreaterThan(330)
      expect(composeLines(head, ['x = 2 or x = 3'], style, undefined, undefined, 330).w).toBeLessThanOrEqual(330)
    })
    it('keeps an expression with no break point intact (wider than the column: placement falls back), never shrunk', () => {
      const tight = '2x+3=7,x=2,check:2(2)+3=7'
      const parts = wrapLine(tight, 60, style)
      expect(parts).toEqual([{ text: tight, dx: 0 }])
      expect(composeLines('', [tight], style, undefined, undefined, 60).w).toBe(w(tight))
    })
  })

  it('cards stay in view; an off-screen source does not pull them out of view', () => {
    const view = { x: 2000, y: 2000, w: 800, h: 600 }
    const note: TutorAction = { id: 'n1', type: 'add_note', anchorRegionId: 'r1', text: 'Try subtracting 3 from both sides.' }
    const off = { x: 40, y: 40, w: 200, h: 40 } // the question, far away
    const lay = placeBatch(page(), [note], () => off, view)
    expect(lay.get('n1') && inside(lay.get('n1')!, view)).toBe(true)
  })
})
