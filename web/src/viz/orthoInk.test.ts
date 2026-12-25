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
})
