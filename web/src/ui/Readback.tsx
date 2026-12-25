// Screen-space readback labels ("I read …") and the anchored region menu.

import type { LocalResult } from '../recognition/localReader'
import { canOfferLocalReading } from '../recognition/readingSafety'
import { useEffect, useState } from 'react'
import type { View } from '../notebook/ink'
import { isLargeStroke, isTinyRegion, readingText } from '../notebook/doc'
import type { Page, Region } from '../notebook/types'
import type { ReadPhase } from '../recognition/scheduler'
import { Icon } from './icons'

const CHECK_LABEL: Record<string, string> = {
  equivalent: 'Same solution as the problem',
  different: 'Different solution from the problem',
  solved: 'Solved',
  unsupported: 'Outside what NOVA can check',
  needs_clarification: 'Confirm the reading first',
  correct: 'Correct',
  incorrect: 'Not correct yet',
  incomplete: 'Unfinished',
}

interface Props {
  page: Page
  view: View
  phases: Record<string, { phase: ReadPhase; error?: string; since?: number }>
  localPending?: Record<string, { sourceHash: string; read: LocalResult }>
  onLocalAnswer?: (regionId: string, q: { index: number; question: string; options: string[] }, choice: string) => void
  onStop?: () => void
  selectedRegionId: string | null
  hoveredRegionId?: string | null // labels show only for the line under the mouse (or the latest line on touch screens)
  onAccept: (regionId: string, text: string) => void
  onRetry: (regionId: string) => void
  onTypeIt?: (regionId: string) => void // recognition failed or unsure: type the expression (no OCR)
  onLocalUse?: (regionId: string) => void // the student confirms NOVA's own (unsure) reading: no cloud wait
  onSelect: (regionId: string) => void
  onQuick: (regionId: string, intent: 'plot' | 'solve' | 'ask' | 'hint' | 'explain' | 'complete') => void
  showAccepted?: boolean // the 'I read' chip on lines NOVA has read (Settings › Show what NOVA read)
}

function screenRect(view: View, r: Region['bounds']) {
  return { x: view.tx + r.x * view.scale, y: view.ty + r.y * view.scale, w: r.w * view.scale, h: r.h * view.scale }
}

function Waiting({ since, onStop, onTypeIt, children }: { since?: number; onStop?: () => void; onTypeIt?: () => void; children?: React.ReactNode }) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t) }, [])
  const secs = since ? Math.round((now - since) / 1000) : 0
  return (
    <div className="readback pending" data-testid="reading-pending">
      {secs >= 20 ? <>Still reading ({secs} s) — the reading service is slow right now. Keep writing, {onTypeIt && <><button className="link strong" data-testid="type-it-waiting" onClick={onTypeIt}>type it</button> instead, </>}or <button className="link" onClick={onStop}>Stop</button></>
        : secs >= 8 ? <>Still reading ({secs} s) — keep writing, {onTypeIt && <><button className="link" data-testid="type-it-waiting" onClick={onTypeIt}>type it</button>, </>}or <button className="link" onClick={onStop}>Stop</button></> : 'Reading…'}
      {children}
    </div>
  )
}

/** Preserve operators like minus for screen readers (VoiceOver/NVDA otherwise skip '-' as punctuation). */
export function speakableMath(text: string): string {
  return text.replace(/\s*[−–-]\s*/g, ' minus ').replace(/\s+/g, ' ').trim()
}

export function ReadbackLayer({ page, view, phases, selectedRegionId, hoveredRegionId, onAccept, onRetry, onTypeIt, onLocalUse, onSelect, onQuick, showAccepted = true, localPending = {}, onLocalAnswer, onStop }: Props) {
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null)
  const [open, setOpen] = useState<string | null>(null) // the line whose help card is open
  const [keptChip, setKeptChip] = useState<string | null>(null) // keep "NOVA read" chip visible after tapping Hint/Next step/Explain
  const [expandedFail, setExpandedFail] = useState<string | null>(null) // keep failed read strip compact until expanded
  // labels sit just under a line, where the next line gets written: only typing fields keep the pen;
  // everything else lets the workspace decide (plain area → ink at once; a button → tap clicks, drag writes)
  const passInk = (e: React.PointerEvent) => { if ((e.target as Element).closest('input, textarea, select')) e.stopPropagation() }
  const canHover = typeof window !== 'undefined' && window.matchMedia?.('(hover: hover)').matches
  const lastStroke = page.strokes[page.strokes.length - 1]
  // phones can't hover: the latest line keeps its row only until NOVA has answered it
  const answered = (id: string) => page.tutorObjects.some((t) => t.anchorRegionId === id && t.status === 'active')
  const latestRegion = lastStroke ? page.regions.find((r) => r.sourceStrokeIds.includes(lastStroke.id))?.id : undefined
  return (
    <>
      {page.regions.map((region) => {
        const s = screenRect(view, region.bounds)
        const reading = page.readings[region.id]
        // a failed read is over once the student confirmed this ink's reading or NOVA already answered it: never cover an answer
        const confirmed = reading?.state === 'accepted' && reading.sourceHash === region.sourceHash
        const hasAnswer = answered(region.id)
        const phase = (confirmed || hasAnswer) && phases[region.id]?.phase === 'failed' ? undefined : phases[region.id]
        const isProblem = page.problemRegionId === region.id
        const selected = selectedRegionId === region.id
        const top = s.y + s.h + 4
        const reveal = selected || open === region.id || keptChip === region.id || hoveredRegionId === region.id || editing?.id === region.id || (!canHover && latestRegion === region.id && !answered(region.id))
        const needsYou = reading?.state === 'needs_clarification' || phase?.phase === 'failed' || (!!localPending[region.id] && phase?.phase === 'recognizing')
        if (!reveal && !needsYou) return null // quiet page: details appear when you point at a line
        if (region.typedId && !selected && open !== region.id) return null // dictated maths shows itself; help appears when selected
        // dots/specks and big drawings with no maths get no label at all
        if (!selected && (isTinyRegion(page, region) || (reading?.status === 'none' && isLargeStroke(region.bounds)))) return null
        const label = (() => {
          if (editing?.id === region.id) {
            return (
              <form
                className="readback edit"
                onSubmit={(e) => {
                  e.preventDefault()
                  if (editing.text.trim()) onAccept(region.id, editing.text)
                  setEditing(null)
                }}
              >
                <input autoFocus value={editing.text} maxLength={160} onChange={(e) => setEditing({ id: region.id, text: e.target.value })} aria-label="Correct the reading" onKeyDown={(e) => e.key === 'Escape' && setEditing(null)} />
                <button className="btn sm primary" type="submit">Save</button>
                <button className="btn sm" type="button" onClick={() => setEditing(null)}>Cancel</button>
              </form>
            )
          }
          const lp = localPending[region.id]?.sourceHash === region.sourceHash ? localPending[region.id].read : null
          const localQs = lp && lp.status === 'clarify' && lp.clarify.length ? (
            <div className="rb-local" data-testid="local-questions">
              <span className="muted">I read <span className="mono">{lp.literal}</span></span>
              {lp.clarify.slice(0, 2).map((q) => (
                <div key={q.index + q.question} className="rb-q">
                  <span>{q.question.startsWith('Is this one number') ? q.question : `Symbol ${q.index + 1}: ${q.question}`}</span>
                  {q.options.map((o) => <button key={o} className="chip mono" data-testid="local-option" onClick={() => onLocalAnswer?.(region.id, q, o)}>{o}</button>)}
                </div>
              ))}
            </div>
          ) : null
          // NOVA's own reading was complete but not sure enough to act on alone (e.g. one symbol at 0.80): show it at once,
          // so the student can confirm it instead of waiting for the cloud; it is never acted on without that confirmation
          const localGuess = lp && !localQs && canOfferLocalReading(lp) && ['answer', 'checked', 'expression', 'number'].includes(lp.status) ? (
            <div className="rb-local" data-testid="local-suggestion">
              <span className="muted">NOVA's own reading (not sure): <span className="mono">{lp.literal}</span></span>
              <span className="rb-q">
                <button className="chip strong" data-testid="local-use" onClick={() => onLocalUse?.(region.id)}>Use it</button>
                {onTypeIt && <button className="link" data-testid="local-edit" onClick={() => onTypeIt(region.id)}>Edit</button>}
              </span>
            </div>
          ) : null
          if (phase?.phase === 'recognizing') return <Waiting since={phases[region.id]?.since} onStop={onStop} onTypeIt={onTypeIt ? () => onTypeIt(region.id) : undefined}>{localQs ?? localGuess}</Waiting>
          if (phase?.phase === 'failed') {
            const canUseLocal = reading?.state === 'readback_ready' && reading.rawText && !/[□\uFFFD]/u.test(reading.rawText) && (!lp || canOfferLocalReading(lp))
            const isExpanded = expandedFail === region.id
            const shortMsg = phase.error && /busy/i.test(phase.error) ? 'Service busy'
              : phase.error && /took too long|time/i.test(phase.error) ? 'Timed out'
              : phase.error && /could not reach|cannot reach/i.test(phase.error) ? 'Offline'
              : "Couldn't read"
            return (
              <div className="readback failed">
                <span>{shortMsg}</span>
                {canUseLocal && <> · <button className="link strong" onClick={() => onAccept(region.id, reading!.rawText)}>Use <span className="mono">{reading!.rawText}</span></button></>}
                {' · '}<button className="link" onClick={() => onRetry(region.id)}>Retry</button>
                {onTypeIt && <>{' · '}<button className="link" data-testid="type-it" onClick={() => onTypeIt(region.id)}>Type it</button></>}
                {localQs && <>{' · '}<button className="link" onClick={() => setExpandedFail(isExpanded ? null : region.id)}>{isExpanded ? 'Hide' : 'Details'}</button></>}
                {isExpanded && localQs}
              </div>
            )
          }
          if (!reading) return null
          if (reading.status === 'none')
            return (
              <div className="readback muted-rb">
                No maths found. <button className="link" onClick={() => setEditing({ id: region.id, text: '' })}>Type it</button>
              </div>
            )
          if (reading.state === 'accepted') {
            const c = reading.check
            const t = reading.acceptedText ?? ''
            const go = (intent: 'plot' | 'solve' | 'ask' | 'hint' | 'explain' | 'complete') => { setOpen(null); if (intent !== 'ask') setKeptChip(region.id); onQuick(region.id, intent) }
            if (open !== region.id) {
              if (!showAccepted && !selected && keptChip !== region.id) return null
              return (
                <button className="rb-chip" aria-expanded="false" aria-label={`NOVA read ${speakableMath(t)}${c ? `, ${CHECK_LABEL[c.status]}` : ''}. Show help options`} onClick={() => setOpen(region.id)}>
                  <Icon.ask />
                  <span className="rb-text">{t}</span>
                  {c && <span className={`rb-dot ${c.status}`} aria-hidden="true" />}
                  <Icon.chevron />
                </button>
              )
            }
            return (
              <div className="rb-card" role="group" aria-label="Help with this line" title={reading.rawText !== reading.acceptedText ? `NOVA first read: ${reading.rawText}` : undefined}>
                <div className="rb-head">
                  <span className="rb-label">I read</span>
                  <span className="rb-text">{t}</span>
                  <span className="spacer" />
                  <button className="rb-edit" aria-label="Edit what NOVA read" onClick={() => { setOpen(null); setEditing({ id: region.id, text: t }) }}><Icon.edit />Edit</button>
                  <button className="rb-close" aria-label="Close" onClick={() => setOpen(null)}><Icon.close /></button>
                </div>
                {c && <div className={`rb-check ${c.status}`}>{CHECK_LABEL[c.status]}</div>}
                <div className="rb-help">
                  <button className="rb-opt hint" aria-label="Hint: a small nudge" onClick={() => go('hint')}><b><Icon.bulb />Hint</b><span>A nudge</span></button>
                  <button className="rb-opt next" data-testid="rb-next" aria-label="Next step: one step" onClick={() => go('complete')}><b>Next step</b><span>One step</span></button>
                  <button className="rb-opt explain" aria-label="Explain: why this step" onClick={() => go('explain')}><b><Icon.book />Explain</b><span>The why</span></button>
                  <button className="rb-opt solution" aria-label="Full solution: all steps" onClick={() => go('solve')}><b><Icon.steps />Full solution</b><span>All steps</span></button>
                </div>
                <div className="rb-foot">
                  {/[yY]/.test(t) && /[xXθ]/.test(t) && <button className="rb-link" onClick={() => go('plot')}><Icon.graph /> Graph</button>}
                  <button className="rb-link" onClick={() => go('ask')}>Ask NOVA about this line <span aria-hidden="true">→</span></button>
                </div>
              </div>
            )
          }
          if (reading.state === 'needs_clarification') {
            return (
              <div className="readback unclear">
                <span>Which did you write?</span>
                {[reading.rawText, ...reading.alternatives].filter(Boolean).map((alt) => (
                  <button key={alt} className="chip mono" onClick={() => onAccept(region.id, alt)}>{alt}</button>
                ))}
                <button className="link" onClick={() => setEditing({ id: region.id, text: reading.rawText })}>Other</button>
                {localQs}
              </div>
            )
          }
          return (
            <div className="readback">
              <span className="muted">I read:</span> <span className="rb-text">{reading.rawText}</span>
              {reading.status === 'incomplete' && <span className="muted"> (unfinished)</span>}
              <button className="link strong" onClick={() => onAccept(region.id, reading.rawText)}>Confirm</button>
              <button className="link" onClick={() => setEditing({ id: region.id, text: reading.rawText })}>Edit</button>
            </div>
          )
        })()
        return (
          <div key={region.id}>
            {(selected || isProblem) && (
              <div className={`region-box ${selected ? 'selected' : ''}`} style={{ left: s.x - 6, top: s.y - 6, width: s.w + 12, height: s.h + 12 }}>
                {isProblem && <span className="problem-tag">Problem</span>}
              </div>
            )}
            {label && (
              <div className={`readback-anchor ${open === region.id ? 'open' : ''}`} data-pass-ink style={{ left: Math.max(s.x, view.tx + 4, 4), top }} onPointerDown={passInk} onClick={() => open !== region.id && !reading?.state?.startsWith('accepted') && onSelect(region.id)}>
                {label}
              </div>
            )}
          </div>
        )
      })}
    </>
  )
}

export type RegionMenuAction = 'ask' | 'read' | 'check' | 'complete' | 'solve' | 'plot' | 'graph3d' | 'circuit' | 'problem' | 'practice' | 'close' | 'hint' | 'explain' | 'edit' | 'move' | 'delete' | 'visualize'

interface MenuProps {
  page: Page
  view: View
  regionId: string
  viewport: { w: number; h: number }
  onAction: (a: RegionMenuAction) => void
}

const MENU_W = 660
const MENU_H = 46

/** Place the menu where it covers no other line or readback label: beside, above, then below the label. */
function menuPosition(page: Page, view: View, regionId: string, viewport: { w: number; h: number }) {
  const region = page.regions.find((r) => r.id === regionId)!
  const s = screenRect(view, region.bounds)
  const blockers = page.regions
    .filter((r) => r.id !== regionId)
    .map((r) => {
      const b = screenRect(view, r.bounds)
      return { x: b.x - 8, y: b.y - 8, w: Math.max(b.w, 260) + 16, h: b.h + 44 } // ink + its label
    })
  const menuW = Math.min(MENU_W, Math.max(260, (viewport.w || 600) - 16))
  const hits = (x: number, y: number) =>
    x < 4 || y < 4 || x + menuW > viewport.w - 4 || y + MENU_H > viewport.h - 4 ||
    blockers.some((b) => x < b.x + b.w && b.x < x + menuW && y < b.y + b.h && b.y < y + MENU_H)
  const candidates = [
    { x: s.x + s.w + 16, y: s.y + s.h / 2 - MENU_H / 2 }, // right of the line
    { x: s.x, y: s.y - MENU_H - 10 }, // above
    { x: s.x, y: s.y + s.h + 34 }, // below its readback label
    { x: Math.max(4, s.x + s.w - menuW), y: s.y - MENU_H - 10 },
    { x: Math.max(4, s.x + s.w - menuW), y: s.y + s.h + 34 },
  ]
  const free = candidates.find((c) => !hits(c.x, c.y))
  const pick = free ?? candidates[2]
  return { left: Math.max(4, Math.min(pick.x, Math.max(4, viewport.w - menuW - 4))), top: Math.max(4, pick.y) }
}

export function RegionMenu({ page, view, regionId, viewport, onAction }: MenuProps) {
  const region = page.regions.find((r) => r.id === regionId)
  if (!region) return null
  const isProblem = page.problemRegionId === regionId
  const reading = page.readings[regionId]
  const pos = menuPosition(page, view, regionId, viewport)
  const text = readingText(reading) ?? ''
  return (
    <div className="region-menu" style={pos} onPointerDown={(e) => e.stopPropagation()} role="toolbar" aria-label="Selected work">
      <button className="menu-btn" data-testid="menu-hint" onClick={() => onAction('hint')}>Hint</button>
      <button className="menu-btn" data-testid="menu-next" onClick={() => onAction('complete')}>Next step</button>
      <button className="menu-btn" data-testid="menu-explain" onClick={() => onAction('explain')}>Explain</button>
      <button className="menu-btn strong" data-testid="menu-full" onClick={() => onAction('solve')}>Full solution</button>
      <button className="menu-btn" onClick={() => onAction('check')}><Icon.check /> Check</button>
      <button className="menu-btn" onClick={() => onAction('ask')}><Icon.ask /> Ask</button>
      <button className="menu-btn" data-testid="menu-visualize" onClick={() => onAction('visualize')}>3D View</button>
      <button className="menu-btn" data-testid="menu-circuit" onClick={() => onAction('circuit')}>Circuit AI</button>
      <button className="menu-btn" data-testid="menu-graph3d" onClick={() => onAction('graph3d')}>3D Graph</button>
      <button className="menu-btn" data-testid="menu-edit" onClick={() => onAction('edit')}>Edit</button>
      {region.typedId && <button className="menu-btn" data-testid="menu-move" onClick={() => onAction('move')}>Move</button>}
      {region.typedId && <button className="menu-btn" data-testid="menu-delete" onClick={() => onAction('delete')}>Delete</button>}
      {!region.typedId && <button className="menu-btn" onClick={() => onAction('read')}><Icon.read /> Read</button>}
      {(!reading || /^\s*(y|f\s*\(\s*x\s*\))\s*=/i.test(text)) && <button className="menu-btn" onClick={() => onAction('plot')}><Icon.graph /> Graph</button>}
      {!!text && /\d/.test(text) && <button className="menu-btn" onClick={() => onAction('practice')} title="NOVA writes 5 more questions like this one"><Icon.target /> Practice</button>}
      {!isProblem && /x/i.test(text) && text.includes('=') && !text.trim().endsWith('=') && <button className="menu-btn" onClick={() => onAction('problem')}>Set as problem</button>}
      <button className="icon-btn sm" aria-label="Clear selection" onClick={() => onAction('close')}><Icon.close /></button>
    </div>
  )
}
