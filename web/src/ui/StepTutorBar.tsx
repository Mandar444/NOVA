// Floating synchronized step-by-step tutor control bar.
// Shows the current single step being written/explained + inline "Ask a doubt on THIS step" box!
import { useState } from 'react'
import type { StepSessionState } from '../tutor/stepLoop'

interface Props {
  session: StepSessionState
  askOpen?: boolean
  onContinue: () => void
  onPause: () => void
  onRepeat: () => void
  onSimpler: () => void
  onShowAll: () => void
  onAskDoubt: (question: string) => void
  onClose: () => void
}

export function StepTutorBar({ session, askOpen, onContinue, onPause, onRepeat, onSimpler, onShowAll, onAskDoubt, onClose }: Props) {
  const [doubt, setDoubt] = useState('')
  const step = session.steps[session.current]
  if (!step) return null
  const total = session.steps.length
  const num = session.current + 1

  const submitDoubt = (q: string) => {
    const clean = q.trim()
    if (!clean) return
    const ctxPrompt = `Doubt on Step ${num} ("${step.line}") of "${session.problemText}": ${clean}`
    setDoubt('')
    onAskDoubt(ctxPrompt)
  }

  return (
    <div className={`step-tutor-bar${askOpen ? ' ask-open' : ''}`} data-testid="step-tutor-bar" role="region" aria-label="Step-by-step tutor" onPointerDown={(e) => e.stopPropagation()}>
      <div className="step-tutor-head">
        <span className="step-tutor-badge">Step {num} of {total}</span>
        <span className="step-tutor-dots" aria-hidden="true">
          {session.steps.map((_, i) => (
            <i key={i} className={i < session.current ? 'done' : i === session.current ? 'now' : ''} />
          ))}
        </span>
        <button className="step-close" aria-label="Close step tutor" onClick={onClose}>✕</button>
      </div>
      <div className="step-tutor-line">{step.line}</div>
      <div className="step-tutor-say">{session.lastSpoken || step.explain}</div>
      <div className="step-tutor-actions">
        {!session.done && (
          <button className="btn primary sm" data-testid="step-continue" onClick={onContinue}>
            Next step →
          </button>
        )}
        <button className="chip sm" data-testid="step-why" onClick={() => submitDoubt('Why did we do this step?')}>
          Why?
        </button>
        <button className="chip sm" data-testid="step-pause" onClick={onPause}>
          {session.paused ? 'Resume' : 'Pause'}
        </button>
        <button className="chip sm" data-testid="step-repeat" onClick={onRepeat}>
          Repeat
        </button>
        <button className="chip sm" data-testid="step-simpler" onClick={onSimpler}>
          Simpler
        </button>
        {!session.done && (
          <button className="chip sm" data-testid="step-show-all" onClick={onShowAll}>
            Show all
          </button>
        )}
      </div>
      <form
        className="step-doubt-row"
        onSubmit={(e) => { e.preventDefault(); submitDoubt(doubt) }}
      >
        <input
          type="text"
          data-testid="step-doubt-input"
          value={doubt}
          onChange={(e) => setDoubt(e.target.value)}
          placeholder={`Ask a doubt about Step ${num}…`}
          aria-label={`Ask a doubt about Step ${num}`}
        />
        <button type="submit" className="btn primary sm" disabled={!doubt.trim()}>Ask</button>
      </form>
    </div>
  )
}
