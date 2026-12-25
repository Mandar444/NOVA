import { describe, expect, it } from 'vitest'
import { ALL_SIX_VIEWS, SHAPE_PARTS, buildCustomSixViewStrokes, buildSixViewNotebookStrokes, projectAllSixViews, strokesToContour } from './orthoInk'

describe('6-view orthographic ink projector', () => {
  it('projects L-Block into all 6 standard orthographic views with deduplicated edges', () => {
    const views = projectAllSixViews(SHAPE_PARTS.l_block.parts)
    expect(views.map((v) => v.name)).toEqual(ALL_SIX_VIEWS)
    for (const v of views) expect(v.segments.length).toBeGreaterThanOrEqual(4)
  })

  it('builds real notebook strokes, colors, and handwritten labels for all 6 views', () => {
    const out = buildSixViewNotebookStrokes('l_block', 100, 200)
    expect(out.strokes.length).toBeGreaterThan(20)
    expect(out.colors).toHaveLength(out.strokes.length)
    expect(out.colors).toContain('#1d4ed8')
    expect(out.labels.map((l) => l.text)).toEqual(['FRONT', 'TOP', 'RIGHT', 'BACK', 'BOTTOM', 'LEFT'])
    expect(out.width).toBeGreaterThan(300)
    expect(out.height).toBeGreaterThan(200)
  })

  it('classifies hidden edges separately from visible edges on L-Block views', () => {
    const views = projectAllSixViews(SHAPE_PARTS.l_block.parts)
    const right = views.find((v) => v.name === 'RIGHT')!
    const front = views.find((v) => v.name === 'FRONT')!
    expect(front.visible.length).toBeGreaterThan(0)
    expect(right.visible.length).toBeGreaterThan(0)
    // Back/right faces contain occluded inner edges rendered as dashed lines
    const hasHidden = views.some((v) => v.hidden.length > 0)
    expect(hasHidden).toBe(true)
  })

  it('supports composite wedge/ramp primitives', () => {
    const views = projectAllSixViews([{ kind: 'wedge', size: [40, 30, 20], pos: [0, 0, 0] }])
    expect(views).toHaveLength(6)
    expect(views.find((v) => v.name === 'FRONT')!.segments).toHaveLength(3)
  })

  it('extrudes any arbitrary user-drawn sketch contour into 6 orthographic views', () => {
    const house = [[
      { x: 0, y: 100 }, { x: 100, y: 100 }, { x: 100, y: 40 }, { x: 50, y: 0 }, { x: 0, y: 40 },
    ]]
    const contour = strokesToContour(house)
    expect(contour).not.toBeNull()
    expect(contour!.length).toBeGreaterThanOrEqual(4)
    const out = buildCustomSixViewStrokes(contour!, 36, 40, 40)
    expect(out.strokes.length).toBeGreaterThan(10)
    expect(out.labels.map((l) => l.text)).toEqual(['FRONT', 'TOP', 'RIGHT', 'BACK', 'BOTTOM', 'LEFT'])
  })

  it('chains multi-stroke reversed arch-rectangle without bowtie crossing', () => {
    // Same shape as user's iPad Image 2: separate strokes drawn out of order + reversed, with 2px gaps!
    const strokes = [
      [{ x: 0, y: 0 }, { x: 100, y: 0 }],                                     // top (L->R)
      [{ x: 100, y: 98 }, { x: 68, y: 98 }],                                  // bottom-right (R->L)
      [{ x: 0, y: 100 }, { x: 0, y: 2 }],                                     // left side (REVERSED B->T!)
      [{ x: 100, y: 2 }, { x: 100, y: 98 }],                                  // right side (T->B)
      [{ x: 32, y: 99 }, { x: 2, y: 99 }],                                    // bottom-left
      [{ x: 68, y: 98 }, { x: 62, y: 74 }, { x: 50, y: 66 }, { x: 38, y: 74 }, { x: 32, y: 98 }], // semicircular arch
    ]
    const contour = strokesToContour(strokes)
    expect(contour).not.toBeNull()
    // Signed shoelace area must be large & positive (CCW, NOT collapsed/bowtie!)
    let area2 = 0
    for (let i = 0; i < contour!.length; i++) {
      const [x1, y1] = contour![i], [x2, y2] = contour![(i + 1) % contour!.length]
      area2 += x1 * y2 - x2 * y1
    }
    expect(area2 / 2).toBeGreaterThan(8.5) // ~3.6×3.6 = 12.96 minus arch cutout (~1.5) ≈ 11.4
    // No huge diagonal jump between consecutive points!
    for (let i = 0; i < contour!.length; i++) {
      const a = contour![i], b = contour![(i + 1) % contour!.length]
      expect(Math.hypot(b[0] - a[0], b[1] - a[1])).toBeLessThan(3.9)
    }
  })
})
