// Strict validated JSON config for NOVA interactive visualizations.
// AI may ONLY select from these whitelisted types/params — arbitrary AI-generated code is never executed.

export type VisualizationType = 'engineering_3d' | 'math_3d' | 'electrical_circuit'
export type EngShape = 'l_block' | 'cube' | 'cuboid' | 'cylinder' | 'stepped_block' | 'custom'
export type EngProjection = 'isometric' | 'front' | 'top' | 'side' | 'free'
export type MathSurfaceId = 'paraboloid' | 'saddle' | 'plane'
export type CircuitMode = 'series' | 'parallel'

export type VizConfig =
  | { visualizationType: 'engineering_3d'; shape: EngShape; projection: EngProjection; showEdges?: boolean; showDims?: boolean; customContour?: [number, number][]; customDepth?: number }
  | { visualizationType: 'math_3d'; functionId: MathSurfaceId; showAxes?: boolean }
  | { visualizationType: 'electrical_circuit'; mode: CircuitMode; voltage: number; r1: number; r2: number }

export const ENG_SHAPES: { id: EngShape; label: string; summary: string }[] = [
  { id: 'l_block', label: 'L-Block', summary: 'L-shaped mechanical bracket (60×50×40 mm)' },
  { id: 'cube', label: 'Cube', summary: 'Unit mechanical cube (40×40×40 mm)' },
  { id: 'cuboid', label: 'Cuboid', summary: 'Rectangular cuboid (60×36×30 mm)' },
  { id: 'cylinder', label: 'Cylinder', summary: 'Solid shaft cylinder (Ø44 × 52 mm)' },
  { id: 'stepped_block', label: 'Stepped Block', summary: 'Three-step machined block (66×48×36 mm)' },
]

export const ENG_PROJECTIONS: { id: EngProjection; label: string }[] = [
  { id: 'isometric', label: 'Isometric' },
  { id: 'front', label: 'Front' },
  { id: 'top', label: 'Top' },
  { id: 'side', label: 'Right Side' },
  { id: 'free', label: 'Free Orbit' },
]

export const MATH_SURFACES: { id: MathSurfaceId; label: string; equation: string; desc: string; fn: (x: number, y: number) => number; range: number; zScale: number }[] = [
  { id: 'paraboloid', label: 'Paraboloid', equation: 'z = x² + y²', desc: 'Bowl-shaped surface curving upward in every direction.', fn: (x, y) => x * x + y * y, range: 2, zScale: 0.45 },
  { id: 'saddle', label: 'Saddle', equation: 'z = x² − y²', desc: 'Hyperbolic paraboloid: curves up along x and down along y.', fn: (x, y) => x * x - y * y, range: 2, zScale: 0.4 },
  { id: 'plane', label: 'Plane', equation: 'z = 2x + y', desc: 'Flat tilted plane with slope 2 in x and slope 1 in y.', fn: (x, y) => 2 * x + y, range: 2, zScale: 0.35 },
]

const VALID_SHAPES = new Set<EngShape>(['l_block', 'cube', 'cuboid', 'cylinder', 'stepped_block'])
const VALID_PROJ = new Set<EngProjection>(['isometric', 'front', 'top', 'side', 'free'])
const VALID_SURFACES = new Set<MathSurfaceId>(['paraboloid', 'saddle', 'plane'])

/** Validate untrusted JSON from AI or URL/storage into a safe VizConfig (returns null if invalid). */
export function parseVizConfig(raw: unknown): VizConfig | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  if (o.visualizationType === 'engineering_3d') {
    const shape = VALID_SHAPES.has(o.shape as EngShape) ? (o.shape as EngShape) : 'l_block'
    const projection = VALID_PROJ.has(o.projection as EngProjection) ? (o.projection as EngProjection) : 'isometric'
    return {
      visualizationType: 'engineering_3d',
      shape,
      projection,
      showEdges: typeof o.showEdges === 'boolean' ? o.showEdges : true,
      showDims: typeof o.showDims === 'boolean' ? o.showDims : true,
    }
  }
  if (o.visualizationType === 'math_3d') {
    const functionId = VALID_SURFACES.has(o.functionId as MathSurfaceId) ? (o.functionId as MathSurfaceId) : 'paraboloid'
    return { visualizationType: 'math_3d', functionId, showAxes: typeof o.showAxes === 'boolean' ? o.showAxes : true }
  }
  if (o.visualizationType === 'electrical_circuit') {
    const mode: CircuitMode = o.mode === 'parallel' ? 'parallel' : 'series'
    const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(10000, v) : fallback)
    return {
      visualizationType: 'electrical_circuit',
      mode,
      voltage: num(o.voltage, 12),
      r1: num(o.r1, mode === 'parallel' ? 6 : 4),
      r2: num(o.r2, mode === 'parallel' ? 3 : 2),
    }
  }
  return null
}

/** Suggest a supported interactive visualization from selected math/question text (pure keyword/pattern matching). */
export function suggestVizFromText(text: string | null | undefined): { label: string; config: VizConfig } | null {
  const s = (text ?? '').toLowerCase().trim()
  if (!s) return null
  if (/z\s*=\s*x\s*(?:\^2|²)\s*\+\s*y\s*(?:\^2|²)|paraboloid/.test(s)) {
    return { label: 'Visualize z = x² + y² in 3D', config: { visualizationType: 'math_3d', functionId: 'paraboloid', showAxes: true } }
  }
  if (/z\s*=\s*x\s*(?:\^2|²)\s*[-−]\s*y\s*(?:\^2|²)|saddle|hyperbolic paraboloid/.test(s)) {
    return { label: 'Visualize z = x² − y² in 3D', config: { visualizationType: 'math_3d', functionId: 'saddle', showAxes: true } }
  }
  if (/z\s*=\s*2\s*\*?\s*x\s*\+\s*y/.test(s)) {
    return { label: 'Visualize plane z = 2x + y', config: { visualizationType: 'math_3d', functionId: 'plane', showAxes: true } }
  }
  if (/parallel\s+circuit|1\/r|r1\s*=.*r2\s*=.*parallel/.test(s)) {
    return { label: 'Open Parallel Circuit Lab', config: { visualizationType: 'electrical_circuit', mode: 'parallel', voltage: 12, r1: 6, r2: 3 } }
  }
  if (/series\s+circuit|ohm|resistor|circuit|\d+\s*Ω|\d+\s*v\b.*r1/.test(s)) {
    return { label: 'Open Series Circuit Lab', config: { visualizationType: 'electrical_circuit', mode: 'series', voltage: 12, r1: 4, r2: 2 } }
  }
  if (/l[\s-]*block|isometric|orthographic|front view|top view|side view|stepped block|engineering drawing/.test(s)) {
    const shape: EngShape = /stepped/.test(s) ? 'stepped_block' : /cylinder/.test(s) ? 'cylinder' : /cuboid/.test(s) ? 'cuboid' : /cube/.test(s) ? 'cube' : 'l_block'
    const projection: EngProjection = /front/.test(s) ? 'front' : /top/.test(s) ? 'top' : /side/.test(s) ? 'side' : 'isometric'
    return { label: `Open 3D ${shape.replace('_', ' ')}`, config: { visualizationType: 'engineering_3d', shape, projection, showEdges: true, showDims: true } }
  }
  return null
}

/** Deterministic electrical network calculation (Series / Parallel, strictly validated > 0). */
export interface CircuitResult {
  valid: boolean
  error?: string
  mode: CircuitMode
  voltage: number
  r1: number
  r2: number
  rTotal: number
  iTotal: number
  i1: number
  i2: number
  v1: number
  v2: number
  powerTotal: number
  formula: string
}

export function solveCircuit(mode: CircuitMode, voltage: number, r1: number, r2: number): CircuitResult {
  if (!Number.isFinite(voltage) || voltage <= 0) return { valid: false, error: 'Voltage must be greater than 0 V.', mode, voltage, r1, r2, rTotal: 0, iTotal: 0, i1: 0, i2: 0, v1: 0, v2: 0, powerTotal: 0, formula: '' }
  if (!Number.isFinite(r1) || r1 <= 0 || !Number.isFinite(r2) || r2 <= 0) return { valid: false, error: 'Both resistors must be greater than 0 Ω.', mode, voltage, r1, r2, rTotal: 0, iTotal: 0, i1: 0, i2: 0, v1: 0, v2: 0, powerTotal: 0, formula: '' }
  if (mode === 'series') {
    const rTotal = r1 + r2
    const iTotal = voltage / rTotal
    return {
      valid: true, mode, voltage, r1, r2,
      rTotal, iTotal, i1: iTotal, i2: iTotal,
      v1: iTotal * r1, v2: iTotal * r2,
      powerTotal: voltage * iTotal,
      formula: `R = R1 + R2 = ${r1} + ${r2} = ${fmtN(rTotal)} Ω;  I = V / R = ${voltage} / ${fmtN(rTotal)} = ${fmtN(iTotal)} A`,
    }
  }
  const rTotal = (r1 * r2) / (r1 + r2)
  const i1 = voltage / r1
  const i2 = voltage / r2
  const iTotal = i1 + i2
  return {
    valid: true, mode, voltage, r1, r2,
    rTotal, iTotal, i1, i2,
    v1: voltage, v2: voltage,
    powerTotal: voltage * iTotal,
    formula: `1/R = 1/${r1} + 1/${r2} ⇒ R = ${fmtN(rTotal)} Ω;  I1 = ${fmtN(i1)} A, I2 = ${fmtN(i2)} A, I = ${fmtN(iTotal)} A`,
  }
}

export const fmtN = (n: number) => (Number.isInteger(n) ? String(n) : String(+n.toFixed(2)))

export interface NaturalVizMatch {
  config: VizConfig
  summary: string
  steps?: { title: string; lines: string[]; notes: string[] }
  alsoAskTutor: boolean
}

/**
 * Parse natural student questions (typed or spoken) directly into a validated VizConfig
 * + optional deterministic step-by-step calculation for circuits!
 */
export function parseNaturalViz(text: string | null | undefined): NaturalVizMatch | null {
  const raw = (text ?? '').trim()
  const s = raw.toLowerCase()
  if (!s) return null

  // 1. 3D Math surfaces
  if (/z\s*=\s*x\s*(?:\^2|²)\s*\+\s*y\s*(?:\^2|²)|paraboloid/.test(s)) {
    return {
      config: { visualizationType: 'math_3d', functionId: 'paraboloid', showAxes: true },
      summary: 'Opened z = x² + y² (Paraboloid) in 3D. Drag to rotate or zoom to inspect how z grows in every direction.',
      alsoAskTutor: /explain|why|how|what/.test(s),
    }
  }
  if (/z\s*=\s*x\s*(?:\^2|²)\s*[-−]\s*y\s*(?:\^2|²)|saddle|hyperbolic paraboloid/.test(s)) {
    return {
      config: { visualizationType: 'math_3d', functionId: 'saddle', showAxes: true },
      summary: 'Opened z = x² − y² (Saddle surface) in 3D. Drag to orbit and see how it curves up along x and down along y.',
      alsoAskTutor: /explain|why|how|what/.test(s),
    }
  }
  if (/z\s*=\s*2\s*\*?\s*x\s*\+\s*y/.test(s)) {
    return {
      config: { visualizationType: 'math_3d', functionId: 'plane', showAxes: true },
      summary: 'Opened the plane z = 2x + y in 3D with X, Y, Z axes.',
      alsoAskTutor: /explain|why|how|what/.test(s),
    }
  }

  // 2. Electrical circuits (extract real V, R1, R2 values if present!)
  if (/\b(circuit|series|parallel|resistor|resistors|ohm|ohms|voltage|current)\b|\d+\s*Ω/.test(s)) {
    const mode: CircuitMode = /parallel/.test(s) ? 'parallel' : 'series'
    const vMatch = s.match(/(\d+(?:\.\d+)?)\s*(?:v|volt|volts)\b/)
    const rMatches = [...s.matchAll(/(\d+(?:\.\d+)?)\s*(?:Ω|ohm|ohms)\b/g)].map((m) => Number(m[1]))
    const voltage = vMatch ? Number(vMatch[1]) : 12
    const r1 = rMatches[0] ?? (mode === 'parallel' ? 6 : 4)
    const r2 = rMatches[1] ?? (mode === 'parallel' ? 3 : 2)
    const calc = solveCircuit(mode, voltage, r1, r2)
    const wantsCalc = /calc|solve|find|current|resistance|voltage|happen|step|work/.test(s)
    if (calc.valid) {
      const steps = mode === 'series'
        ? {
            title: `Series circuit (${fmtN(voltage)}V, ${fmtN(r1)}Ω, ${fmtN(r2)}Ω)`,
            lines: [
              `R = R1 + R2 = ${fmtN(r1)} + ${fmtN(r2)} = ${fmtN(calc.rTotal)} Ω`,
              `I = V / R = ${fmtN(voltage)} / ${fmtN(calc.rTotal)} = ${fmtN(calc.iTotal)} A`,
              `V1 = I × R1 = ${fmtN(calc.iTotal)} × ${fmtN(r1)} = ${fmtN(calc.v1)} V`,
              `V2 = I × R2 = ${fmtN(calc.iTotal)} × ${fmtN(r2)} = ${fmtN(calc.v2)} V`,
            ],
            notes: [
              'in series, resistances add directly',
              'use Ohm law to find total current (same everywhere)',
              'voltage drop across R1',
              'voltage drop across R2 (V1 + V2 = V)',
            ],
          }
        : {
            title: `Parallel circuit (${fmtN(voltage)}V, ${fmtN(r1)}Ω, ${fmtN(r2)}Ω)`,
            lines: [
              `1/R = 1/${fmtN(r1)} + 1/${fmtN(r2)} ⇒ R = ${fmtN(calc.rTotal)} Ω`,
              `I1 = V / R1 = ${fmtN(voltage)} / ${fmtN(r1)} = ${fmtN(calc.i1)} A`,
              `I2 = V / R2 = ${fmtN(voltage)} / ${fmtN(r2)} = ${fmtN(calc.i2)} A`,
              `I = I1 + I2 = ${fmtN(calc.i1)} + ${fmtN(calc.i2)} = ${fmtN(calc.iTotal)} A`,
            ],
            notes: [
              'in parallel, equivalent resistance drops below the smallest branch',
              'same full voltage sits across R1',
              'same full voltage sits across R2',
              'total current splits between the two branches',
            ],
          }
      return {
        config: { visualizationType: 'electrical_circuit', mode, voltage, r1, r2 },
        summary: `Opened live ${mode} circuit (${fmtN(voltage)}V, ${fmtN(r1)}Ω, ${fmtN(r2)}Ω) → Req = ${fmtN(calc.rTotal)}Ω, I = ${fmtN(calc.iTotal)}A.`,
        steps: wantsCalc ? steps : undefined,
        alsoAskTutor: /why|what happens|explain/.test(s),
      }
    }
  }

  // 3. Engineering 3D ("show this in 3D", "front view", "L-block", "cube", "cylinder", "stepped block")
  if (/\b(in 3d|3d view|make.*3d|show.*3d|isometric|orthographic|front view|top view|side view|l[\s-]*block|stepped block|cuboid|cylinder|engineering drawing)\b/.test(s)) {
    const shape: EngShape = /stepped/.test(s) ? 'stepped_block' : /cylinder/.test(s) ? 'cylinder' : /cuboid|rectangular/.test(s) ? 'cuboid' : /\bcube\b/.test(s) ? 'cube' : 'l_block'
    const projection: EngProjection = /front/.test(s) ? 'front' : /top/.test(s) ? 'top' : /side/.test(s) ? 'side' : /free|orbit|rotate/.test(s) ? 'free' : 'isometric'
    const shapeLabel = ENG_SHAPES.find((x) => x.id === shape)?.label ?? 'L-Block'
    return {
      config: { visualizationType: 'engineering_3d', shape, projection, showEdges: true, showDims: true },
      summary: `Opened ${shapeLabel} in ${projection} view (OrthographicCamera). Switch Front / Top / Right Side or drag in Free Orbit!`,
      alsoAskTutor: /explain|why|hidden|edge|surface/.test(s),
    }
  }

  return null
}
