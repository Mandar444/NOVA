import { describe, expect, it } from 'vitest'
import { NET_PRESETS, solveNetlist } from './mnaSolver'

describe('Universal MNA Kirchhoff circuit solver', () => {
  it('solves Bulb + Ammeter + Voltmeter + Switch ON/OFF', () => {
    const on = solveNetlist(NET_PRESETS[0].components)
    expect(on.valid).toBe(true)
    expect(on.totalCurrent).toBeCloseTo(2, 2)
    expect(Math.abs(on.branchCurrents.A1)).toBeCloseTo(2, 2)
    expect(Math.abs(on.componentVoltages.B1)).toBeCloseTo(4, 2)
    expect(on.bulbPower.B1).toBeCloseTo(8, 2)
    expect(on.equivalentResistance).toBeCloseTo(6, 2)

    // Open the switch -> current drops to ~0 A, bulb turns off!
    const offComps = NET_PRESETS[0].components.map((c) => (c.id === 'S1' ? { ...c, closed: false } : c))
    const off = solveNetlist(offComps)
    expect(off.valid).toBe(true)
    expect(off.totalCurrent).toBeLessThan(1e-5)
    expect(off.bulbPower.B1).toBeLessThan(1e-6)
  })

  it('solves Mixed Series-Parallel: 12V, 2Ω + (6Ω || 3Ω) -> Req=4Ω, I=3A, I2=1A, I3=2A', () => {
    const res = solveNetlist(NET_PRESETS[1].components)
    expect(res.valid).toBe(true)
    expect(res.equivalentResistance).toBeCloseTo(4, 2)
    expect(res.totalCurrent).toBeCloseTo(3, 2)
    expect(Math.abs(res.branchCurrents.R2)).toBeCloseTo(1, 2)
    expect(Math.abs(res.branchCurrents.R3)).toBeCloseTo(2, 2)
  })
})
