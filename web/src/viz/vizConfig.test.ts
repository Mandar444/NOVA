import { describe, expect, it } from 'vitest'
import { MATH_SURFACES, parseNaturalViz, parseVizConfig, solveCircuit, suggestVizFromText } from './vizConfig'

describe('electrical circuit solver (deterministic)', () => {
  it('solves Series: 12V, R1=4Ω, R2=2Ω -> R=6Ω, I=2A', () => {
    const r = solveCircuit('series', 12, 4, 2)
    expect(r.valid).toBe(true)
    expect(r.rTotal).toBe(6)
    expect(r.iTotal).toBe(2)
    expect(r.v1).toBe(8)
    expect(r.v2).toBe(4)
  })

  it('solves Parallel: 12V, R1=6Ω, R2=3Ω -> R=2Ω, I=6A, I1=2A, I2=4A', () => {
    const r = solveCircuit('parallel', 12, 6, 3)
    expect(r.valid).toBe(true)
    expect(r.rTotal).toBe(2)
    expect(r.iTotal).toBe(6)
    expect(r.i1).toBe(2)
    expect(r.i2).toBe(4)
  })

  it('rejects non-positive voltage or resistance', () => {
    expect(solveCircuit('series', 0, 4, 2).valid).toBe(false)
    expect(solveCircuit('series', 12, -1, 2).valid).toBe(false)
    expect(solveCircuit('parallel', 12, 6, 0).valid).toBe(false)
  })
})

describe('validated visualization config & suggestions', () => {
  it('validates whitelisted configs and rejects arbitrary payloads', () => {
    expect(parseVizConfig({ visualizationType: 'engineering_3d', shape: 'l_block', projection: 'front' })).toEqual({
      visualizationType: 'engineering_3d',
      shape: 'l_block',
      projection: 'front',
      showEdges: true,
      showDims: true,
    })
    expect(parseVizConfig({ visualizationType: 'script', code: 'alert(1)' })).toBeNull()
    expect(parseVizConfig(null)).toBeNull()
    const badCirc = parseVizConfig({ visualizationType: 'electrical_circuit', mode: 'parallel', voltage: -5, r1: 0, r2: 3 })
    expect(badCirc?.visualizationType).toBe('electrical_circuit')
    if (badCirc?.visualizationType === 'electrical_circuit') {
      expect(badCirc.voltage).toBe(12)
      expect(badCirc.r1).toBe(6)
    }
  })

  it('suggests visualizations from supported math/engineering/circuit text', () => {
    expect(suggestVizFromText('z = x² + y²')?.config.visualizationType).toBe('math_3d')
    expect(suggestVizFromText('z = x^2 - y^2')?.config).toMatchObject({ visualizationType: 'math_3d', functionId: 'saddle' })
    expect(suggestVizFromText('z = 2x + y')?.config).toMatchObject({ visualizationType: 'math_3d', functionId: 'plane' })
    expect(suggestVizFromText('Find Req of parallel circuit R1=6Ω R2=3Ω')?.config).toMatchObject({ visualizationType: 'electrical_circuit', mode: 'parallel' })
    expect(suggestVizFromText('Draw front view of L-block')?.config).toMatchObject({ visualizationType: 'engineering_3d', shape: 'l_block', projection: 'front' })
    expect(suggestVizFromText('3 + 2 =')).toBeNull()
  })

  it('verifies predefined 3D math surface equations', () => {
    const p = MATH_SURFACES.find((m) => m.id === 'paraboloid')!
    const s = MATH_SURFACES.find((m) => m.id === 'saddle')!
    const pl = MATH_SURFACES.find((m) => m.id === 'plane')!
    expect(p.fn(2, 3)).toBe(13)
    expect(s.fn(2, 3)).toBe(-5)
    expect(pl.fn(2, 3)).toBe(7)
  })

  it('parses natural chat/voice requests with real circuit values and 3D views', () => {
    const p = parseNaturalViz('calculate this parallel circuit 10V 5 ohm and 5 ohm')
    expect(p?.config).toEqual({ visualizationType: 'electrical_circuit', mode: 'parallel', voltage: 10, r1: 5, r2: 5 })
    expect(p?.steps?.lines).toHaveLength(4)
    expect(p?.steps?.lines[0]).toContain('2.5 Ω')
    expect(p?.steps?.lines[3]).toContain('4 A')

    const s3d = parseNaturalViz('show this L-block front view in 3D')
    expect(s3d?.config).toMatchObject({ visualizationType: 'engineering_3d', shape: 'l_block', projection: 'front' })
    expect(parseNaturalViz('what is 2 + 2')).toBeNull()
  })
})
