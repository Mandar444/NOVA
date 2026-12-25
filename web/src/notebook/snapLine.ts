// Draw & Hold straight-line + isometric angle snap (iPad / Samsung Notes style).
// Only activates when a stroke is roughly straight AND the user holds still for HOLD_MS (~350ms),
// so normal fast handwriting (letters, digits, curves) is NEVER disturbed.

import type { Point } from '../notebook/types'

export const HOLD_SNAP_MS = 350
export const HOLD_MOVE_PX = 8
export const STRAIGHTNESS_MAX = 0.14 // max perpendicular deviation / line length
export const MIN_SNAP_LEN_PX = 36
export const PX_PER_MM = 4 // ~1 grid box (24-32px) ≈ 6-8 mm; consistent for student-editable labels

export const DRAFTING_ANGLES = [0, 30, 45, 60, 90, 120, 135, 150, 180]
export const ANGLE_SNAP_TOL_DEG = 7

export interface SnappedLine {
  start: Point
  end: Point
  lengthPx: number
  lengthMm: number
  angleDeg: number // normalized 0..180
  snappedAngle: boolean
  label: string
}

/** Check if a polyline is straight enough to snap into a clean drafting line. */
export function isRoughlyStraight(points: Point[], maxRatio = STRAIGHTNESS_MAX): boolean {
  if (points.length < 3) return false
  const a = points[0], b = points[points.length - 1]
  const dx = b.x - a.x, dy = b.y - a.y
  const len = Math.hypot(dx, dy)
  if (len < MIN_SNAP_LEN_PX) return false
  let maxDev = 0
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i]
    const d = Math.abs(dy * p.x - dx * p.y + b.x * a.y - b.y * a.x) / len
    if (d > maxDev) maxDev = d
  }
  return maxDev / len <= maxRatio
}

/** Snap a roughly straight stroke to an exact line + nearest drafting/isometric angle (0/30/45/60/90/120/135/150°). */
export function snapDraftingLine(points: Point[], pxPerMm = PX_PER_MM): SnappedLine | null {
  if (!isRoughlyStraight(points)) return null
  const start = points[0]
  const rawEnd = points[points.length - 1]
  const dx = rawEnd.x - start.x
  const dy = rawEnd.y - start.y
  const len = Math.hypot(dx, dy)
  if (len < MIN_SNAP_LEN_PX) return null

  let rad = Math.atan2(dy, dx)
  let deg = (rad * 180) / Math.PI
  const sign = deg < 0 ? -1 : 1
  const absDeg = Math.abs(deg)

  let snappedAngle = false
  let finalAbs = absDeg
  for (const target of DRAFTING_ANGLES) {
    if (Math.abs(absDeg - target) <= ANGLE_SNAP_TOL_DEG) {
      finalAbs = target
      snappedAngle = true
      break
    }
  }
  rad = (sign * finalAbs * Math.PI) / 180
  const end: Point = snappedAngle
    ? { x: start.x + Math.cos(rad) * len, y: start.y + Math.sin(rad) * len, pressure: rawEnd.pressure }
    : { x: rawEnd.x, y: rawEnd.y, pressure: rawEnd.pressure }

  const lengthMm = Math.round(len / pxPerMm)
  const angleDeg = Math.round(finalAbs)
  return {
    start,
    end,
    lengthPx: len,
    lengthMm,
    angleDeg,
    snappedAngle,
    label: snappedAngle ? `${lengthMm} mm · ${angleDeg}°` : `${lengthMm} mm`,
  }
}
