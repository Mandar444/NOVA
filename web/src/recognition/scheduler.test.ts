import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RecognitionScheduler } from './scheduler'

// A read that only finishes when the test says so (or is cancelled), like a slow provider.
function harness() {
  const started: { id: string; changedAt: number }[] = []
  const settle = new Map<string, { resolve: () => void; reject: (e: unknown) => void }>()
  const cancelled: string[] = []
  const fresh = new Set<string>()
  let clock = 0
  const s = new RecognitionScheduler({
    pauseMs: 100,
    cooldownMs: 0,
    now: () => clock,
    run: (id, _auto, changedAt) => {
      started.push({ id, changedAt })
      return new Promise<void>((resolve, reject) => settle.set(id, { resolve, reject }))
    },
    cancel: (id) => {
      cancelled.push(id)
      settle.get(id)?.reject(Object.assign(new Error('cancelled'), { code: 'CANCELLED' }))
    },
    isFresh: (id) => fresh.has(id),
    onPhase: () => undefined,
  })
  s.assist = true
  return { s, started, settle, cancelled, fresh, tick: (ms: number) => { clock += ms; vi.advanceTimersByTime(ms) } }
}

describe('recognition scheduler (latency fixes)', () => {
  beforeEach(() => vi.useFakeTimers())

  it('editing a line cancels its obsolete read at once and reads the new content', async () => {
    const h = harness()
    h.s.contentChanged('r1') // "3 + 2"
    h.tick(100)
    expect(h.started.map((x) => x.id)).toEqual(['r1'])
    h.s.contentChanged('r1') // the student adds "=" while the first read is with the provider
    expect(h.cancelled).toEqual(['r1'])
    h.tick(100)
    for (let i = 0; i < 10; i++) await Promise.resolve() // the cancelled read winds down; the new one starts
    expect(h.started.map((x) => x.id)).toEqual(['r1', 'r1']) // not queued behind the stale read
  })

  it('a second line is read while the first is still with the provider', () => {
    const h = harness()
    h.s.contentChanged('r1')
    h.tick(100)
    h.s.contentChanged('r2')
    h.tick(100)
    expect(h.started.map((x) => x.id)).toEqual(['r1', 'r2'])
  })

  it('the budget starts at the last change to the line, not when the read starts', () => {
    const h = harness()
    h.s.contentChanged('r1')
    h.tick(100)
    expect(h.started[0].changedAt).toBe(0)
  })

  it('pen-up never re-reads a line whose reading is current', () => {
    const h = harness()
    h.fresh.add('r1')
    h.s.penUp('r1')
    h.tick(500)
    expect(h.started).toEqual([])
  })

  it('Stop cancels every read in flight', () => {
    const h = harness()
    h.s.contentChanged('r1'); h.tick(100)
    h.s.contentChanged('r2'); h.tick(100)
    h.s.cancelAll()
    expect(h.cancelled.sort()).toEqual(['r1', 'r2'])
  })
})

describe('recognition scheduler (fast local CNN trigger)', () => {
  beforeEach(() => vi.useFakeTimers())

  function localHarness(behavior: (id: string) => Promise<boolean>) {
    const localStarted: string[] = []
    const cloudStarted: string[] = []
    const phases: { id: string; phase: string | null }[] = []
    const fresh = new Set<string>()
    let clock = 0
    const s = new RecognitionScheduler({
      pauseMs: 2000,
      localPauseMs: 650,
      cooldownMs: 0,
      now: () => clock,
      runLocal: (id) => {
        localStarted.push(id)
        return behavior(id)
      },
      run: async (id) => {
        cloudStarted.push(id)
      },
      isFresh: (id) => fresh.has(id),
      onPhase: (id, phase) => phases.push({ id, phase }),
    })
    s.assist = true
    return {
      s,
      localStarted,
      cloudStarted,
      phases,
      fresh,
      tick: async (ms: number) => {
        clock += ms
        vi.advanceTimersByTime(ms)
        for (let i = 0; i < 10; i++) await Promise.resolve()
      },
    }
  }

  it('commits a clear local line at localPauseMs and skips the 2000 ms cloud timer', async () => {
    const h = localHarness(async () => true)
    h.s.contentChanged('r1')
    await h.tick(649)
    expect(h.localStarted).toEqual([])
    await h.tick(1)
    expect(h.localStarted).toEqual(['r1'])
    expect(h.phases.at(-1)).toEqual({ id: 'r1', phase: null })
    await h.tick(2000)
    expect(h.cloudStarted).toEqual([])
  })

  it('keeps waiting until full pauseMs when local CNN does not finish the line', async () => {
    const h = localHarness(async () => false)
    h.s.contentChanged('r1')
    await h.tick(650)
    expect(h.localStarted).toEqual(['r1'])
    await h.tick(1349)
    expect(h.cloudStarted).toEqual([])
    await h.tick(1)
    expect(h.cloudStarted).toEqual(['r1'])
  })

  it('penDown before localPauseMs cancels the local trigger with zero runs', async () => {
    const h = localHarness(async () => true)
    h.s.contentChanged('r1')
    await h.tick(400)
    h.s.penDown()
    await h.tick(2500)
    expect(h.localStarted).toEqual([])
    expect(h.cloudStarted).toEqual([])
  })

  it('a late local result after penDown or cancelAll does not clear a newer timer', async () => {
    const resolvers: ((v: boolean) => void)[] = []
    const h = localHarness(() => new Promise<boolean>((res) => resolvers.push(res)))
    h.s.contentChanged('r1')
    await h.tick(650)
    expect(h.localStarted).toEqual(['r1'])
    h.s.contentChanged('r2') // switches to r2 while r1 local read is still resolving
    resolvers[0](true) // late completion for r1
    await h.tick(0)
    await h.tick(649)
    expect(h.localStarted).toEqual(['r1'])
    await h.tick(1)
    expect(h.localStarted).toEqual(['r1', 'r2'])
  })

  it('cancelAll prevents a pending local trigger from firing', async () => {
    const h = localHarness(async () => true)
    h.s.contentChanged('r1')
    h.s.cancelAll()
    await h.tick(2500)
    expect(h.localStarted).toEqual([])
    expect(h.cloudStarted).toEqual([])
  })
})
