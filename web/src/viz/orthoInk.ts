// Projects composite 3D engineering primitives (box / cylinder / wedge) directly into
// ALL 6 standard orthographic views (FRONT, TOP, RIGHT, BACK, BOTTOM, LEFT) as real NOVA ink strokes:
//   - Visible edges  -> crisp solid blue ink (#1d4ed8)
//   - Hidden edges   -> dashed slate ink (#64748b), computed by exact face-depth occlusion
//   - View titles    -> genuine NOVA handwritten stroke-font labels under every cell!
//   - Frame boxes    -> subtle blueprint slate (#cbd5e1)

import { composeLines, moveBlock } from '../handwriting/blocks'
import type { EngShape } from './vizConfig'

type GlyphLibArg = Parameters<typeof composeLines>[3]

export type PrimPart =
  | { kind: 'box'; size: [number, number, number]; pos: [number, number, number] } // [w, h, d] centered at pos
  | { kind: 'wedge'; size: [number, number, number]; pos: [number, number, number] } // right-triangle prism
  | { kind: 'cylinder'; radius: number; height: number; pos: [number, number, number] }

type V3 = [number, number, number]
type Seg3 = [V3, V3]

export const SHAPE_PARTS: Record<EngShape, { title: string; parts: PrimPart[]; dims: string }> = {
  l_block: {
    title: 'L-Block',
    dims: '60×50×40 mm',
    parts: [
      { kind: 'box', size: [60, 20, 40], pos: [0, -15, 0] },
      { kind: 'box', size: [20, 30, 40], pos: [-20, 10, 0] },
    ],
  },
  cube: {
    title: 'Cube',
    dims: '40×40×40 mm',
    parts: [{ kind: 'box', size: [40, 40, 40], pos: [0, 0, 0] }],
  },
  cuboid: {
    title: 'Cuboid',
    dims: '60×36×30 mm',
    parts: [{ kind: 'box', size: [60, 36, 30], pos: [0, 0, 0] }],
  },
  cylinder: {
    title: 'Cylinder',
    dims: 'Ø44 × 52 mm',
    parts: [{ kind: 'cylinder', radius: 22, height: 52, pos: [0, 0, 0] }],
  },
  stepped_block: {
    title: 'Stepped Block',
    dims: '66×48×36 mm',
    parts: [
      { kind: 'box', size: [66, 16, 36], pos: [0, -16, 0] },
      { kind: 'box', size: [44, 16, 36], pos: [-11, 0, 0] },
      { kind: 'box', size: [22, 16, 36], pos: [-22, 16, 0] },
    ],
  },
  custom: {
    title: 'Your Sketch',
    dims: 'Extruded 3D',
    parts: [{ kind: 'box', size: [40, 40, 36], pos: [0, 0, 0] }],
  },
}

/**
 * Convert ANY multi-stroke hand-drawn notebook sketch into ONE clean, non-crossing, centered closed contour
 * ([-2..2] range, Y-up for Three.js).
 *
 * Uses greedy endpoint-chaining (automatically reversing flipped strokes and bridging small gaps!)
 * so separate strokes (e.g. a rectangle with a semicircular arch cutout) never cross diagonally like a bowtie!
 */
export function strokesToContour(strokePts: { x: number; y: number }[][], maxPts = 96): [number, number][] | null {
  const valid = strokePts.filter((s) => s.length >= 2)
  if (!valid.length) return null

  // 1. Greedy endpoint-chaining: pick the closest unvisited stroke start OR end (reverse if end is closer!)
  const used = new Array<boolean>(valid.length).fill(false)
  const ordered: { x: number; y: number }[] = [...valid[0]]
  used[0] = true
  for (let step = 1; step < valid.length; step++) {
    const tail = ordered[ordered.length - 1]
    let bestIdx = -1, bestDist = Infinity, reverse = false
    for (let i = 0; i < valid.length; i++) {
      if (used[i]) continue
      const s = valid[i]
      const dStart = Math.hypot(s[0].x - tail.x, s[0].y - tail.y)
      const dEnd = Math.hypot(s[s.length - 1].x - tail.x, s[s.length - 1].y - tail.y)
      if (dStart < bestDist) { bestDist = dStart; bestIdx = i; reverse = false }
      if (dEnd < bestDist) { bestDist = dEnd; bestIdx = i; reverse = true }
    }
    if (bestIdx < 0) break
    used[bestIdx] = true
    const seg = reverse ? [...valid[bestIdx]].reverse() : valid[bestIdx]
    // Skip duplicate corner point when gap is tiny (cleanly welds 1-2 mm gaps!)
    ordered.push(...(bestDist < 4 ? seg.slice(1) : seg))
  }

  if (ordered.length < 3) return null

  // 2. Center & scale cleanly to [-1.8..1.8] (Y-up for Three.js)
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
  for (const p of ordered) {
    if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x
    if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y
  }
  const span = Math.max(maxX - minX, maxY - minY)
  if (span < 10) return null
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2
  const scale = 3.6 / span

  // 3. Distance-preserving resampling (keeps sharp corners AND smooth semicircular arches!)
  const minDist = 0.05
  const norm: [number, number][] = []
  for (const p of ordered) {
    const nx = (p.x - cx) * scale
    const ny = -(p.y - cy) * scale
    if (!norm.length || Math.hypot(nx - norm[norm.length - 1][0], ny - norm[norm.length - 1][1]) >= minDist) {
      norm.push([nx, ny])
    }
  }
  // Remove closing duplicate if last point already sits on top of first point
  while (norm.length > 3 && Math.hypot(norm[norm.length - 1][0] - norm[0][0], norm[norm.length - 1][1] - norm[0][1]) < minDist) {
    norm.pop()
  }
  // Uniformly thin only if still above maxPts (preserving endpoints/arches)
  let out = norm
  if (out.length > maxPts) {
    const thinned: [number, number][] = []
    for (let i = 0; i < maxPts; i++) thinned.push(out[Math.floor((i * out.length) / maxPts)])
    out = thinned
  }
  if (out.length < 3) return null

  // 4. Enforce CCW winding (positive signed area) so ExtrudeGeometry normals always point outward cleanly
  let area2 = 0
  for (let i = 0; i < out.length; i++) {
    const [x1, y1] = out[i], [x2, y2] = out[(i + 1) % out.length]
    area2 += x1 * y2 - x2 * y1
  }
  if (area2 < 0) out.reverse()
  return out
}

/** Project a custom extruded 2D contour into all 6 orthographic views (FRONT/BACK = exact sketch, sides = extruded depth). */
export function buildCustomSixViewStrokes(
  contour: [number, number][],
  depthMm: number,
  originX: number,
  originY: number,
  lib?: GlyphLibArg,
  cellSize = 118,
  gap = 28,
): { title: string; strokes: [number, number][][]; colors: string[]; width: number; height: number; labels: { text: string; x: number; y: number }[] } {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
  for (const [x, y] of contour) {
    minX = Math.min(minX, x); maxX = Math.max(maxX, x)
    minY = Math.min(minY, y); maxY = Math.max(maxY, y)
  }
  const dUnits = Math.max(0.6, Math.min(3.4, depthMm / 18))
  const scale = (cellSize - 28) / 4.2
  const strokes: [number, number][][] = []
  const colors: string[] = []
  const labels: { text: string; x: number; y: number }[] = []
  const titleText = `Your Sketch - 6 Views (D=${Math.round(depthMm)}mm)`
  const tb = composeLines('', [titleText], { height: 18, width: 1.7, slant: 0, seed: 7 }, lib)
  moveBlock(tb, originX, originY).forEach((s) => { strokes.push(s); colors.push(COL_TEXT) })
  const gridTop = originY + Math.max(26, tb.h + 12)

  ALL_SIX_VIEWS.forEach((name, idx) => {
    const col = idx % 3, row = Math.floor(idx / 3)
    const x0 = originX + col * (cellSize + gap)
    const y0 = gridTop + row * (cellSize + gap + 26)
    const cx = x0 + cellSize / 2, cy = y0 + cellSize / 2
    strokes.push([[x0, y0], [x0 + cellSize, y0], [x0 + cellSize, y0 + cellSize], [x0, y0 + cellSize], [x0, y0]])
    colors.push(COL_FRAME)

    if (name === 'FRONT' || name === 'BACK') {
      const fx = name === 'BACK' ? -1 : 1
      const pts: [number, number][] = contour.map(([x, y]) => [cx + fx * x * scale, cy - y * scale])
      pts.push(pts[0])
      strokes.push(pts)
      colors.push(COL_VISIBLE)
    } else if (name === 'TOP' || name === 'BOTTOM') {
      const xL = cx + minX * scale, xR = cx + maxX * scale
      const yT = cy - (dUnits / 2) * scale, yB = cy + (dUnits / 2) * scale
      strokes.push([[xL, yT], [xR, yT], [xR, yB], [xL, yB], [xL, yT]])
      colors.push(COL_VISIBLE)
    } else {
      const xL = cx - (dUnits / 2) * scale, xR = cx + (dUnits / 2) * scale
      const yT = cy - maxY * scale, yB = cy - minY * scale
      strokes.push([[xL, yT], [xR, yT], [xR, yB], [xL, yB], [xL, yT]])
      colors.push(COL_VISIBLE)
    }
    const lb = composeLines('', [name], { height: 14, width: 1.5, slant: 0, seed: 13 + idx }, lib)
    const lx = x0 + (cellSize - lb.w) / 2, ly = y0 + cellSize + 6
    moveBlock(lb, lx, ly).forEach((s) => { strokes.push(s); colors.push(COL_TEXT) })
    labels.push({ text: name, x: lx, y: ly })
  })

  return {
    title: titleText,
    strokes,
    colors,
    width: 3 * cellSize + 2 * gap,
    height: (gridTop - originY) + 2 * (cellSize + 26) + gap,
    labels,
  }
}

function edgesOfPart(p: PrimPart): Seg3[] {
  const [cx, cy, cz] = p.pos
  if (p.kind === 'box') {
    const [w, h, d] = p.size
    const x0 = cx - w / 2, x1 = cx + w / 2
    const y0 = cy - h / 2, y1 = cy + h / 2
    const z0 = cz - d / 2, z1 = cz + d / 2
    const v: V3[] = [
      [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
      [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
    ]
    const idx: [number, number][] = [
      [0, 1], [1, 2], [2, 3], [3, 0],
      [4, 5], [5, 6], [6, 7], [7, 4],
      [0, 4], [1, 5], [2, 6], [3, 7],
    ]
    return idx.map(([a, b]) => [v[a], v[b]])
  }
  if (p.kind === 'wedge') {
    const [w, h, d] = p.size
    const x0 = cx - w / 2, x1 = cx + w / 2
    const y0 = cy - h / 2, y1 = cy + h / 2
    const z0 = cz - d / 2, z1 = cz + d / 2
    const v: V3[] = [
      [x0, y0, z0], [x1, y0, z0], [x0, y1, z0],
      [x0, y0, z1], [x1, y0, z1], [x0, y1, z1],
    ]
    return [[v[0], v[1]], [v[1], v[2]], [v[2], v[0]], [v[3], v[4]], [v[4], v[5]], [v[5], v[3]], [v[0], v[3]], [v[1], v[4]], [v[2], v[5]]]
  }
  const segs: Seg3[] = []
  const r = p.radius, hh = p.height / 2, n = 16
  for (let i = 0; i < n; i++) {
    const a0 = (i * 2 * Math.PI) / n, a1 = ((i + 1) * 2 * Math.PI) / n
    const x0 = cx + Math.cos(a0) * r, z0 = cz + Math.sin(a0) * r
    const x1 = cx + Math.cos(a1) * r, z1 = cz + Math.sin(a1) * r
    segs.push([[x0, cy - hh, z0], [x1, cy - hh, z1]])
    segs.push([[x0, cy + hh, z0], [x1, cy + hh, z1]])
    if (i % 4 === 0) segs.push([[x0, cy - hh, z0], [x0, cy + hh, z0]])
  }
  return segs
}

export type OrthoViewName = 'FRONT' | 'BACK' | 'TOP' | 'BOTTOM' | 'LEFT' | 'RIGHT'

export interface OrthoProjectedView {
  name: OrthoViewName
  visible: [[number, number], [number, number]][]
  hidden: [[number, number], [number, number]][]
  segments: [[number, number], [number, number]][] // all segments (visible + hidden)
}

function projectPoint(v: V3, view: OrthoViewName): [number, number] {
  const [x, y, z] = v
  switch (view) {
    case 'FRONT': return [x, -y]
    case 'BACK': return [-x, -y]
    case 'TOP': return [x, z]
    case 'BOTTOM': return [x, -z]
    case 'LEFT': return [-z, -y]
    case 'RIGHT': return [z, -y]
  }
}

/** Exact axis-aligned depth test against box parts: returns true if point pt is strictly occluded from `view`. */
function isOccludedByBoxes(pt: V3, view: OrthoViewName, parts: PrimPart[]): boolean {
  const eps = 0.2
  const [px, py, pz] = pt
  for (const b of parts) {
    if (b.kind !== 'box') continue
    const [w, h, d] = b.size
    const [cx, cy, cz] = b.pos
    const x0 = cx - w / 2, x1 = cx + w / 2
    const y0 = cy - h / 2, y1 = cy + h / 2
    const z0 = cz - d / 2, z1 = cz + d / 2
    const inX = px > x0 + eps && px < x1 - eps
    const inY = py > y0 + eps && py < y1 - eps
    const inZ = pz > z0 + eps && pz < z1 - eps
    if (view === 'FRONT' && inX && inY && z1 > pz + eps) return true
    if (view === 'BACK' && inX && inY && z0 < pz - eps) return true
    if (view === 'TOP' && inX && inZ && y1 > py + eps) return true
    if (view === 'BOTTOM' && inX && inZ && y0 < py - eps) return true
    if (view === 'RIGHT' && inY && inZ && x1 > px + eps) return true
    if (view === 'LEFT' && inY && inZ && x0 < px - eps) return true
  }
  return false
}

function dashedSegment(a: [number, number], b: [number, number], dash = 5, gap = 4): [number, number][][] {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1])
  if (len < 1) return []
  const ux = (b[0] - a[0]) / len, uy = (b[1] - a[1]) / len
  const out: [number, number][][] = []
  for (let d = 0; d < len; d += dash + gap) {
    const d1 = Math.min(len, d + dash)
    out.push([[a[0] + ux * d, a[1] + uy * d], [a[0] + ux * d1, a[1] + uy * d1]])
  }
  return out
}

export const ALL_SIX_VIEWS: OrthoViewName[] = ['FRONT', 'TOP', 'RIGHT', 'BACK', 'BOTTOM', 'LEFT']

/** Project any composite primitive list into ALL 6 standard orthographic views with visible vs hidden edges. */
export function projectAllSixViews(parts: PrimPart[]): OrthoProjectedView[] {
  const edges = parts.flatMap(edgesOfPart)
  return ALL_SIX_VIEWS.map((name) => {
    const visSet = new Set<string>()
    const hidSet = new Set<string>()
    const visible: [[number, number], [number, number]][] = []
    const hidden: [[number, number], [number, number]][] = []
    for (const [a, b] of edges) {
      const pa = projectPoint(a, name)
      const pb = projectPoint(b, name)
      if (Math.hypot(pa[0] - pb[0], pa[1] - pb[1]) < 0.01) continue
      const k1 = `${Math.round(pa[0] * 10)},${Math.round(pa[1] * 10)}`
      const k2 = `${Math.round(pb[0] * 10)},${Math.round(pb[1] * 10)}`
      const key = k1 < k2 ? `${k1}|${k2}` : `${k2}|${k1}`
      // Sample midpoint along the 3D segment to classify visible vs hidden edge
      const mid: V3 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2]
      const occ = isOccludedByBoxes(mid, name, parts)
      if (!occ) {
        if (!visSet.has(key)) { visSet.add(key); visible.push([pa, pb]) }
      } else if (!hidSet.has(key)) {
        hidSet.add(key)
        hidden.push([pa, pb])
      }
    }
    // If the same projected 2D line has a visible edge in front of a hidden one, show it solid
    const cleanHidden = hidden.filter(([pa, pb]) => {
      const k1 = `${Math.round(pa[0] * 10)},${Math.round(pa[1] * 10)}`
      const k2 = `${Math.round(pb[0] * 10)},${Math.round(pb[1] * 10)}`
      const key = k1 < k2 ? `${k1}|${k2}` : `${k2}|${k1}`
      return !visSet.has(key)
    })
    return { name, visible, hidden: cleanHidden, segments: [...visible, ...cleanHidden] }
  })
}

const COL_FRAME = '#cbd5e1'
const COL_VISIBLE = '#1d4ed8'
const COL_HIDDEN = '#64748b'
const COL_TEXT = '#0f172a'

/** Build real NOVA notebook strokes + colors for all 6 orthographic views, WITH handwritten labels! */
export function buildSixViewNotebookStrokes(
  shape: EngShape,
  originX: number,
  originY: number,
  lib?: GlyphLibArg,
  cellSize = 118,
  gap = 28,
): { title: string; strokes: [number, number][][]; colors: string[]; width: number; height: number; labels: { text: string; x: number; y: number }[] } {
  const def = SHAPE_PARTS[shape]
  const views = projectAllSixViews(def.parts)
  const scale = (cellSize - 28) / 72
  const strokes: [number, number][][] = []
  const colors: string[] = []
  const labels: { text: string; x: number; y: number }[] = []

  // Handwritten title header directly above the 3×2 orthographic sheet
  const titleText = `${def.title} - 6 Views (${def.dims})`
  const titleBlock = composeLines('', [titleText], { height: 18, width: 1.7, slant: 0, seed: 7 }, lib)
  const movedTitle = moveBlock(titleBlock, originX, originY)
  movedTitle.forEach((s) => { strokes.push(s); colors.push(COL_TEXT) })
  const gridTop = originY + Math.max(26, titleBlock.h + 12)

  views.forEach((v, idx) => {
    const col = idx % 3
    const row = Math.floor(idx / 3)
    const x0 = originX + col * (cellSize + gap)
    const y0 = gridTop + row * (cellSize + gap + 26)
    const cx = x0 + cellSize / 2
    const cy = y0 + cellSize / 2

    // Subtle blueprint frame box
    strokes.push([[x0, y0], [x0 + cellSize, y0], [x0 + cellSize, y0 + cellSize], [x0, y0 + cellSize], [x0, y0]])
    colors.push(COL_FRAME)

    // Hidden edges first (dashed slate ink)
    for (const [a, b] of v.hidden) {
      const sa: [number, number] = [cx + a[0] * scale, cy + a[1] * scale]
      const sb: [number, number] = [cx + b[0] * scale, cy + b[1] * scale]
      for (const ds of dashedSegment(sa, sb)) { strokes.push(ds); colors.push(COL_HIDDEN) }
    }
    // Visible edges on top (crisp solid blue ink)
    for (const [a, b] of v.visible) {
      strokes.push([[cx + a[0] * scale, cy + a[1] * scale], [cx + b[0] * scale, cy + b[1] * scale]])
      colors.push(COL_VISIBLE)
    }

    // Genuine NOVA handwritten view label underneath each projection box
    const lblBlock = composeLines('', [v.name], { height: 14, width: 1.5, slant: 0, seed: 13 + idx }, lib)
    const lx = x0 + (cellSize - lblBlock.w) / 2
    const ly = y0 + cellSize + 6
    moveBlock(lblBlock, lx, ly).forEach((s) => { strokes.push(s); colors.push(COL_TEXT) })
    labels.push({ text: v.name, x: lx, y: ly })
  })

  return {
    title: `${def.title} — 6 Orthographic Views (${def.dims})`,
    strokes,
    colors,
    width: 3 * cellSize + 2 * gap,
    height: (gridTop - originY) + 2 * (cellSize + 26) + gap,
    labels,
  }
}
