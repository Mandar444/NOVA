// Handwritten content blocks NOVA adds to the page: a titled list of lines, or a ruled table.
// Everything is composed in page units and placed in free space, never over the student's ink.

import { inflate, intersects, strokeBounds } from '../notebook/geometry'
import type { Page, Rect } from '../notebook/types'
import type { Pt } from './glyphs'
import { compose, type GlyphLibrary, type HandStyle } from './compose'

export interface Block {
  strokes: Pt[][]
  w: number
  h: number
  colors?: string[] // per stroke
}

export const INK = { blue: '#2b59c3', red: '#c8432c', black: '#1d2230' } as const

function shift(strokes: Pt[][], dx: number, dy: number): Pt[][] {
  return strokes.map((s) => s.map(([x, y]) => [x + dx, y + dy] as Pt))
}

/** A slightly wavering ruled line, like one drawn by hand with a ruler. */
function rule(x0: number, y0: number, x1: number, y1: number, seed: number): Pt[] {
  const n = 5
  const out: Pt[] = []
  for (let i = 0; i <= n; i++) {
    const t = i / n
    const wob = Math.sin((seed + i) * 2.3) * 0.6
    out.push([x0 + (x1 - x0) * t + (y0 === y1 ? 0 : wob), y0 + (y1 - y0) * t + (y0 === y1 ? wob : 0)])
  }
  return out
}

function title(text: string, style: HandStyle, lib?: GlyphLibrary, maxW?: number): Block | null {
  if (!text.trim()) return null
  const st = { ...style, height: style.height * 1.1, seed: style.seed + 99 }
  // a narrow view wraps the heading too (maths-aware, like the lines), underlined once beneath it
  const strokes: Pt[][] = []
  let y = 0, w = 0
  for (const part of maxW ? wrapLine(text, maxW, st, lib) : [{ text, dx: 0 }]) {
    const c = compose(part.text, st, lib)
    if (y) y += style.height * 0.35
    strokes.push(...shift(c.strokes, part.dx, y - c.top))
    y += c.bottom - c.top
    w = Math.max(w, part.dx + c.width)
  }
  strokes.push(rule(0, y + style.height * 0.18, w, y + style.height * 0.18, style.seed))
  return { strokes, w, h: y + style.height * 0.3 }
}

const OP = /^(=|\+|-|−|–|×|÷|\*|\/|<|>|≤|≥|≈|±|→|⇒)$/
const REL = /^(=|<|>|≤|≥|≈)$/

/** Words, with each maths expression kept as one piece: a line never breaks next to an operator. */
function units(line: string): string[] {
  const out: string[] = []
  for (const tok of line.split(' ').filter(Boolean)) {
    const prev = out[out.length - 1]
    if (prev !== undefined && (OP.test(tok) || OP.test(prev.slice(prev.lastIndexOf(' ') + 1)))) out[out.length - 1] = `${prev} ${tok}`
    else out.push(tok)
  }
  return out
}

/**
 * An expression too wide for maxW, broken only before a top-level operator, each continuation aligned under the
 * relation ("= …" under "=", "+ …" under the first term) or with a small hanging indent; null if no break fits.
 */
function breakExpression(expr: string, maxW: number, width: (s: string) => number, hang: number): WrapPart[] | null {
  const toks = expr.split(' ')
  let depth = 0
  const chunks: string[][] = []
  toks.forEach((t, i) => {
    if (i === 0 || (depth === 0 && OP.test(t))) chunks.push([t])
    else chunks[chunks.length - 1].push(t)
    for (const ch of t) depth += ch === '(' || ch === '[' ? 1 : ch === ')' || ch === ']' ? -1 : 0
  })
  if (chunks.length < 2) return null
  const eq = toks.findIndex((t, i) => i > 0 && REL.test(t))
  const left = eq > 0 ? toks.slice(0, eq).join(' ') : ''
  const relX = left ? width(`${left} =`) - width('=') : hang
  const termX = left ? width(`${left} = x`) - width('x') : hang
  const out: WrapPart[] = []
  let cur = chunks[0].join(' '), dx = 0
  for (const ch of chunks.slice(1)) {
    const piece = ch.join(' ')
    if (dx + width(`${cur} ${piece}`) <= maxW) { cur = `${cur} ${piece}`; continue }
    out.push({ text: cur, dx })
    const aligned = REL.test(ch[0]) ? relX : termX
    dx = aligned + width(piece) <= maxW ? aligned : hang
    cur = piece
    if (dx + width(cur) > maxW) return null
  }
  out.push({ text: cur, dx })
  return out.every((p) => p.dx + width(p.text) <= maxW) ? out : null
}

export interface WrapPart { text: string; dx: number }

/**
 * A line wrapped to maxW: prose between words; a maths expression kept whole, or (if it alone is too wide) broken
 * before an operator with an aligned continuation; failing that it stays intact (wider than maxW: the caller's
 * placement fallback applies). Never shrunk.
 */
export function wrapLine(line: string, maxW: number, style: HandStyle, lib?: GlyphLibrary): WrapPart[] {
  const width = (s: string) => (s ? compose(s, style, lib).width : 0)
  if (width(line) <= maxW) return [{ text: line, dx: 0 }]
  const out: WrapPart[] = []
  let cur = ''
  for (const u of units(line)) {
    const cand = cur ? `${cur} ${u}` : u
    if (width(cand) <= maxW) { cur = cand; continue }
    if (cur) out.push({ text: cur, dx: 0 })
    cur = ''
    if (width(u) <= maxW) { cur = u; continue }
    out.push(...(breakExpression(u, maxW, width, style.height * 1.2) ?? [{ text: u, dx: 0 }]))
  }
  if (cur) out.push({ text: cur, dx: 0 })
  return out
}

export function composeLines(head: string, lines: string[], style: HandStyle, lib?: GlyphLibrary, inks?: (keyof typeof INK)[], maxW?: number): Block {
  const strokes: Pt[][] = []
  const colors: string[] = []
  let y = 0
  let w = 0
  const t = title(head, style, lib, maxW)
  if (t) {
    strokes.push(...t.strokes)
    colors.push(...t.strokes.map(() => INK.black))
    y = t.h + style.height * 0.5
    w = t.w
  }
  lines.forEach((line, i) => {
    const st = { ...style, seed: style.seed + i * 7 }
    // a narrow view (a phone) wraps long lines instead of running off the screen
    for (const part of maxW ? wrapLine(line, maxW, st, lib) : [{ text: line, dx: 0 }]) {
      const c = compose(part.text, st, lib)
      const moved = shift(c.strokes, part.dx, y - c.top)
      strokes.push(...moved)
      colors.push(...moved.map(() => INK[inks?.[i] ?? 'blue']))
      y += c.bottom - c.top + style.height * 0.55
      w = Math.max(w, part.dx + c.width)
    }
  })
  return { strokes, w, h: y, colors }
}

export function composeTable(head: string, header: string[], rows: string[][], style: HandStyle, lib?: GlyphLibrary): Block {
  const cols = Math.max(header.length, ...rows.map((r) => r.length))
  const all = [header, ...rows]
  const cells = all.map((r, i) => Array.from({ length: cols }, (_, j) => compose(r[j] ?? '', { ...style, seed: style.seed + i * 31 + j }, lib)))
  const padX = style.height * 0.45, padY = style.height * 0.35
  const colW = Array.from({ length: cols }, (_, j) => Math.max(style.height * 1.2, ...cells.map((r) => r[j].width)) + 2 * padX)
  const rowH = cells.map((r) => Math.max(style.height, ...r.map((c) => c.bottom - c.top)) + 2 * padY)
  const strokes: Pt[][] = []
  let y0 = 0
  const t = title(head, style, lib)
  if (t) {
    strokes.push(...t.strokes)
    y0 = t.h + style.height * 0.45
  }
  const W = colW.reduce((a, b) => a + b, 0)
  const H = rowH.reduce((a, b) => a + b, 0)
  // grid: outer box, a heavier rule under the header, column separators
  let y = y0
  strokes.push(rule(0, y, W, y, 1))
  rowH.forEach((h, i) => {
    y += h
    strokes.push(rule(0, y, W, y, i + 2))
    if (i === 0) strokes.push(rule(0, y + 1.6, W, y + 1.6, 40)) // double rule under the header
  })
  let x = 0
  strokes.push(rule(0, y0, 0, y0 + H, 50))
  colW.forEach((w, j) => {
    x += w
    strokes.push(rule(x, y0, x, y0 + H, 60 + j))
  })
  // cell text, centred
  let cy = y0
  cells.forEach((r, i) => {
    let cx = 0
    r.forEach((c, j) => {
      const tx = cx + (colW[j] - c.width) / 2
      const ty = cy + (rowH[i] - (c.bottom - c.top)) / 2 - c.top
      strokes.push(...shift(c.strokes, tx, ty))
      cx += colW[j]
    })
    cy += rowH[i]
  })
  return { strokes, w: Math.max(W, t?.w ?? 0), h: y0 + H }
}

/** First free spot for a w×h block: beside the selected/last line if possible, else the first free band of the page. */
export function blockObstacles(page: Page): Rect[] {
  return [
    ...(page.bg ? [{ x: 0, y: 0, w: page.bg.w + 24, h: page.bg.h }] : []), // the printed sheet: write in the grid beside it
    ...page.strokes.map((s) => inflate(strokeBounds(s), 10)),
    ...page.regions.map((r) => ({ x: r.bounds.x - 4, y: r.bounds.y + r.bounds.h, w: Math.max(r.bounds.w, 340), h: 46 })),
    ...page.tutorObjects.filter((t) => t.status !== 'dismissed' && t.action.type !== 'highlight_region').map((t) => inflate(t.layout, 12)),
  ]
}

/**
 * Free space for a block INSIDE the area the student is looking at (notebook coordinates). Beside / below `near`
 * (the visible source question, or the block written just before) first, then the visible area top-down. A block
 * taller than the view starts at its top and continues downwards (never sideways out of view). null = no free space:
 * the caller asks the student where to put it instead of covering their work.
 */
export function placeInView(page: Page, w: number, h: number, view: Rect, near?: Rect, prefer: 'right' | 'below' = 'right'): { x: number; y: number } | null {
  const obstacles = blockObstacles(page)
  const fits = (x: number, y: number, allowTall = false) => {
    if (x < Math.max(24, view.x) || y < Math.max(24, view.y) || x + w > view.x + view.w) return false
    const needH = allowTall ? Math.min(h, Math.max(48, view.h * 0.5)) : Math.min(h, view.h)
    if (y + needH > view.y + view.h) return false
    const r = { x, y, w, h }
    return !obstacles.some((o) => intersects(o, r))
  }
  const search = (allowTall: boolean): { x: number; y: number } | null => {
    if (near) {
      const lx = Math.max(24, view.x, near.x)
      const right: [number, number] = [near.x + near.w + 60, Math.max(near.y, view.y)]
      const below: [number, number] = [lx, near.y + near.h + 52]
      const order = prefer === 'below' ? [below, right] : [right, below]
      for (const [x, y] of order) if (fits(x, y, allowTall)) return { x, y }
      for (let dy = 76; near.y + near.h + dy < view.y + view.h; dy += 24) if (fits(lx, near.y + near.h + dy, allowTall)) return { x: lx, y: near.y + near.h + dy }
    }
    for (let y = Math.max(24, view.y); y < view.y + view.h; y += 24) for (let x = Math.max(24, view.x); x + w <= view.x + view.w; x += 24) if (fits(x, y, allowTall)) return { x, y }
    return null
  }
  return search(false) ?? search(true)
}

export function placeBlock(page: Page, w: number, h: number, near?: Rect, prefer: 'right' | 'below' = 'right'): { x: number; y: number } {
  const obstacles = blockObstacles(page)
  // the grid is endless: only the left/top edges are hard limits (the page grows to fit what NOVA writes)
  const fits = (x: number, y: number) => {
    const r = { x, y, w, h }
    return x >= 24 && y >= 24 && !obstacles.some((o) => intersects(o, r))
  }
  if (page.bg) {
    // an imported sheet: write in the grid just right of it, level with the question
    const y0 = near ? near.y : 48
    for (let dy = 0; dy < 1600; dy += 24) {
      if (fits(page.bg.w + 60, y0 + dy)) return { x: page.bg.w + 60, y: y0 + dy }
      if (dy && y0 - dy >= 24 && fits(page.bg.w + 60, y0 - dy)) return { x: page.bg.w + 60, y: y0 - dy }
    }
  }
  if (near) {
    const lx = Math.max(24, near.x) // a line written right at the left edge still gets its working underneath
    const right = [near.x + near.w + 60, near.y] as const
    const below = [lx, near.y + near.h + 52] as const // under the line and its reading label
    const downwards = () => {
      for (let dy = 76; dy < 600; dy += 24) if (fits(lx, near.y + near.h + dy)) return { x: lx, y: near.y + near.h + dy }
      return null
    }
    if (prefer === 'below') {
      // worked solutions read top to bottom (and stay on a phone screen): go further down before going sideways
      if (fits(...below)) return { x: below[0], y: below[1] }
      const d = downwards()
      if (d) return d
      if (fits(...right)) return { x: right[0], y: right[1] }
    } else {
      for (const [x, y] of [right, below]) if (fits(x, y)) return { x, y }
      const d = downwards()
      if (d) return d
    }
  }
  for (let y = 48; y + h <= page.height - 24; y += 24) for (let x = 48; x + w <= Math.max(page.width, 1200) - 24; x += 48) if (fits(x, y)) return { x, y }
  const lowest = Math.max(0, ...obstacles.map((o) => o.y + o.h))
  return { x: 48, y: lowest + 40 }
}

export function moveBlock(b: Block, x: number, y: number): [number, number][][] {
  return b.strokes.map((s) => s.map(([a, c]) => [a + x, c + y] as [number, number]))
}

export function blockBounds(b: Block): Rect {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
  for (const s of b.strokes) for (const [x, y] of s) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y) }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}
