// Universal deterministic electrical circuit solver using Modified Nodal Analysis (MNA / Kirchhoff's Laws).
// Supports: battery, resistor, bulb, ammeter (series current meter), voltmeter (parallel voltage meter), switch (open/closed).
// Pure TypeScript, zero dependencies, zero LLM math guessing.

export type ComponentKind = 'battery' | 'resistor' | 'bulb' | 'ammeter' | 'voltmeter' | 'switch'

export interface NetComponent {
  id: string
  kind: ComponentKind
  label: string
  from: string // node name (e.g. 'n0' is ground reference)
  to: string
  value?: number // Volts for battery, Ohms for resistor/bulb
  closed?: boolean // for switch (default true)
}

export interface NetSolution {
  valid: boolean
  error?: string
  nodeVoltages: Record<string, number>
  branchCurrents: Record<string, number> // A (from -> to)
  componentVoltages: Record<string, number> // V (V_from - V_to)
  bulbPower: Record<string, number> // W (I²R)
  totalCurrent: number
  equivalentResistance: number | null
}

const R_AMMETER = 1e-4   // ~ideal short
const R_VOLTMETER = 1e9  // ~ideal open
const R_SWITCH_CLOSED = 1e-4
const R_SWITCH_OPEN = 1e9

function solveLinear(A: number[][], b: number[]): number[] | null {
  const n = A.length
  const M = A.map((row, i) => [...row, b[i]])
  for (let col = 0; col < n; col++) {
    let pivot = col
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r
    }
    if (Math.abs(M[pivot][col]) < 1e-12) return null
    if (pivot !== col) [M[col], M[pivot]] = [M[pivot], M[col]]
    const div = M[col][col]
    for (let j = col; j <= n; j++) M[col][j] /= div
    for (let r = 0; r < n; r++) {
      if (r === col) continue
      const f = M[r][col]
      for (let j = col; j <= n; j++) M[r][j] -= f * M[col][j]
    }
  }
  return M.map((row) => row[n])
}

export function solveNetlist(components: NetComponent[], groundNode = 'n0'): NetSolution {
  const empty: NetSolution = { valid: false, nodeVoltages: {}, branchCurrents: {}, componentVoltages: {}, bulbPower: {}, totalCurrent: 0, equivalentResistance: null }
  if (!components.length) return { ...empty, error: 'Circuit has no components.' }

  const nodesSet = new Set<string>()
  const batteries: NetComponent[] = []
  for (const c of components) {
    nodesSet.add(c.from)
    nodesSet.add(c.to)
    if (c.kind === 'battery') {
      if (!Number.isFinite(c.value) || (c.value ?? 0) <= 0) return { ...empty, error: `${c.label}: voltage must be > 0 V.` }
      batteries.push(c)
    }
    if ((c.kind === 'resistor' || c.kind === 'bulb') && (!Number.isFinite(c.value) || (c.value ?? 0) <= 0)) {
      return { ...empty, error: `${c.label}: resistance must be > 0 Ω.` }
    }
  }
  const ref = nodesSet.has(groundNode) ? groundNode : [...nodesSet][0]
  const nodes = [...nodesSet].filter((n) => n !== ref)
  const nIdx = new Map(nodes.map((n, i) => [n, i]))

  const N = nodes.length
  const M = batteries.length
  const dim = N + M
  if (dim === 0) return { ...empty, error: 'Need at least two nodes.' }

  const A = Array.from({ length: dim }, () => Array(dim).fill(0))
  const z = Array(dim).fill(0)

  const resistanceOf = (c: NetComponent): number => {
    if (c.kind === 'resistor' || c.kind === 'bulb') return c.value!
    if (c.kind === 'ammeter') return R_AMMETER
    if (c.kind === 'voltmeter') return R_VOLTMETER
    if (c.kind === 'switch') return (c.closed ?? true) ? R_SWITCH_CLOSED : R_SWITCH_OPEN
    return 0
  }

  // Stamp passive elements (G matrix)
  for (const c of components) {
    if (c.kind === 'battery') continue
    const r = resistanceOf(c)
    const g = 1 / r
    const i = nIdx.get(c.from)
    const j = nIdx.get(c.to)
    if (i !== undefined) A[i][i] += g
    if (j !== undefined) A[j][j] += g
    if (i !== undefined && j !== undefined) {
      A[i][j] -= g
      A[j][i] -= g
    }
  }

  // Stamp voltage sources (B, C matrices): V(to) - V(from) = +value
  batteries.forEach((b, k) => {
    const row = N + k
    const iFrom = nIdx.get(b.from)
    const iTo = nIdx.get(b.to)
    if (iTo !== undefined) { A[iTo][row] += 1; A[row][iTo] += 1 }
    if (iFrom !== undefined) { A[iFrom][row] -= 1; A[row][iFrom] -= 1 }
    z[row] = b.value!
  })

  // Tiny leak conductance on every node keeps disconnected open-switch islands non-singular
  for (let i = 0; i < N; i++) A[i][i] += 1e-11

  const x = solveLinear(A, z)
  if (!x) return { ...empty, error: 'Circuit could not be solved (check for short circuit or floating node).' }

  const nodeVoltages: Record<string, number> = { [ref]: 0 }
  nodes.forEach((n, i) => { nodeVoltages[n] = Math.abs(x[i]) < 1e-9 ? 0 : x[i] })

  const branchCurrents: Record<string, number> = {}
  const componentVoltages: Record<string, number> = {}
  const bulbPower: Record<string, number> = {}
  let totalCurrent = 0
  batteries.forEach((b, k) => {
    const ib = x[N + k]
    const cleanI = Math.abs(ib) < 1e-6 ? 0 : ib
    branchCurrents[b.id] = cleanI
    componentVoltages[b.id] = b.value!
    totalCurrent += Math.abs(cleanI)
  })
  for (const c of components) {
    if (c.kind === 'battery') continue
    const vDrop = nodeVoltages[c.from] - nodeVoltages[c.to]
    const r = resistanceOf(c)
    const curr = vDrop / r
    const cleanI = Math.abs(curr) < 1e-6 ? 0 : curr
    const cleanV = Math.abs(vDrop) < 1e-6 ? 0 : vDrop
    componentVoltages[c.id] = cleanV
    branchCurrents[c.id] = cleanI
    if (c.kind === 'bulb') bulbPower[c.id] = cleanI * cleanI * r
  }

  const eqR = batteries.length === 1 && totalCurrent > 1e-5 ? batteries[0].value! / totalCurrent : null
  return { valid: true, nodeVoltages, branchCurrents, componentVoltages, bulbPower, totalCurrent, equivalentResistance: eqR }
}

export interface NetPreset {
  id: 'bulb_meter' | 'mixed_sp'
  label: string
  description: string
  components: NetComponent[]
}

export const NET_PRESETS: NetPreset[] = [
  {
    id: 'bulb_meter',
    label: 'Bulb + Ammeter + Switch',
    description: '12V battery → Switch → Ammeter → 4Ω Resistor → 2Ω Bulb (with Voltmeter across Bulb)',
    components: [
      { id: 'V1', kind: 'battery', label: 'V1', from: 'n0', to: 'n1', value: 12 },
      { id: 'S1', kind: 'switch', label: 'S1', from: 'n1', to: 'n2', closed: true },
      { id: 'A1', kind: 'ammeter', label: 'A1', from: 'n2', to: 'n3' },
      { id: 'R1', kind: 'resistor', label: 'R1', from: 'n3', to: 'n4', value: 4 },
      { id: 'B1', kind: 'bulb', label: 'Bulb', from: 'n4', to: 'n0', value: 2 },
      { id: 'VM1', kind: 'voltmeter', label: 'VM1', from: 'n4', to: 'n0' },
    ],
  },
  {
    id: 'mixed_sp',
    label: 'Mixed Series-Parallel',
    description: '12V battery → 2Ω series + (6Ω || 3Ω) parallel bank + Ammeter',
    components: [
      { id: 'V1', kind: 'battery', label: 'V1', from: 'n0', to: 'n1', value: 12 },
      { id: 'A1', kind: 'ammeter', label: 'A1', from: 'n1', to: 'n2' },
      { id: 'R1', kind: 'resistor', label: 'R1', from: 'n2', to: 'n3', value: 2 },
      { id: 'R2', kind: 'resistor', label: 'R2', from: 'n3', to: 'n0', value: 6 },
      { id: 'R3', kind: 'resistor', label: 'R3', from: 'n3', to: 'n0', value: 3 },
    ],
  },
]
