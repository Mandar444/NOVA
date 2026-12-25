import { describe, expect, it } from 'vitest'
import { isRoughlyStraight, snapDraftingLine } from './snapLine'

describe('Draw & Hold straight-line + isometric snap', () => {
  it('snaps a slightly wobbly horizontal line straight with mm measurement', () => {
    const pts = [
      { x: 0, y: 0 }, { x: 40, y: 3 }, { x: 80, y: -2 }, { x: 120, y: 1 }, { x: 160, y: 2 },
    ]
    expect(isRoughlyStraight(pts)).toBe(true)
    const sn = snapDraftingLine(pts)
    expect(sn).not.toBeNull()
    expect(sn!.angleDeg).toBe(0)
    expect(sn!.snappedAngle).toBe(true)
    expect(sn!.lengthMm).toBe(40)
    expect(sn!.end.y).toBeCloseTo(0, 3)
  })

  it('snaps near 30 degrees to exact isometric 30° axis', () => {
    const rad = (32 * Math.PI) / 180
    const pts = [
      { x: 0, y: 0 },
      { x: 60 * Math.cos(rad), y: 60 * Math.sin(rad) + 1 },
      { x: 120 * Math.cos(rad), y: 120 * Math.sin(rad) },
    ]
    const sn = snapDraftingLine(pts)
    expect(sn?.angleDeg).toBe(30)
    expect(sn?.snappedAngle).toBe(true)
  })

  it('never snaps curved handwriting letters or tiny specks', () => {
    const curve = [
      { x: 0, y: 0 }, { x: 25, y: 35 }, { x: 50, y: 50 }, { x: 75, y: 35 }, { x: 100, y: 0 },
    ]
    expect(snapDraftingLine(curve)).toBeNull()
    expect(snapDraftingLine([{ x: 0, y: 0 }, { x: 5, y: 5 }, { x: 10, y: 5 }])).toBeNull()
  })
})
