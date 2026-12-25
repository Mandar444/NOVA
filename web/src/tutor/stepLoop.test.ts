import { describe, expect, it } from 'vitest'
import { buildCheckIn, buildSimplerExplain, buildStepItems } from './stepLoop'

describe('synchronized step-by-step tutor loop', () => {
  it('breaks a multi-step equation into 1-by-1 synced steps with check-ins', () => {
    const items = buildStepItems(
      ['3x + 2 = 18', '3x = 16', 'x = 16/3'],
      ['start with the given equation', 'subtract 2 from both sides', 'divide both sides by 3'],
    )
    expect(items).toHaveLength(3)
    expect(items[0].line).toBe('3x + 2 = 18')
    expect(items[0].explain).toContain('Step 1')
    expect(items[1].checkIn).toMatch(/subtract 2/i)
    expect(items[2].explain).toContain('Final step')
    expect(items[2].checkIn).toBeUndefined()
  })

  it('produces genuinely different simpler explanations on repeated requests', () => {
    const items = buildStepItems(['3x = 16', 'x = 16/3'], ['start', 'divide both sides by 3'])
    const a = buildSimplerExplain(items[1], '3x = 16', 0)
    const b = buildSimplerExplain(items[1], '3x = 16', 1)
    expect(a).not.toBe(items[1].explain)
    expect(b).not.toBe(a)
    expect(a.toLowerCase()).toContain('sharing')
    expect(b.toLowerCase()).toContain('opposites')
  })

  it('generates domain check-in questions for calculus and algebra moves', () => {
    expect(buildCheckIn('2^x/5^x + 3^x/5^x = 1', 'divide both sides by 5^x', 0, 3)).toContain('5^x')
    expect(buildCheckIn('F(x) = x^3/3', 'find the antiderivative', 1, 3)).toMatch(/differentiate/i)
  })
})
