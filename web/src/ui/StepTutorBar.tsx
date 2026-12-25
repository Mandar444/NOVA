// Floating synchronized step-by-step tutor control bar.
// Shows the current single step being written/spoken + Pause, Continue, Repeat, Explain Simpler, Show All Steps.
import type { StepSessionState } from '../tutor/stepLoop'

interface Props {
  session: StepSessionState
  onContinue: () => void
  onPause: () => void
  onRepeat: () => void
  onSimpler: () => void
  onShowAll: () => void
  onClose: () => void
}

export function StepTutorBar({ session, onContinue, onPause, onRepeat, onSimpler, onShowAll, onClose }: Props) {
  const step = session.steps[session.current]
  if (!step) return null
  const total = session.steps.length
  const num = session.current + 1
  return (
    <div className="step-tutor-bar" data-testid="step-tutor-bar" role="region" aria-label="Step-by-step tutor" onPointerDown={(e) => e.stopPropagation()}>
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
            Continue →
          </button>
        )}
        <button className="chip sm" data-testid="step-pause" onClick={onPause}>
          {session.paused ? 'Resume' : 'Pause'}
        </button>
        <button className="chip sm" data-testid="step-repeat" onClick={onRepeat}>
          Repeat Step
        </button>
        <button className="chip sm" data-testid="step-simpler" onClick={onSimpler}>
          Explain Simpler
        </button>
        {!session.done && (
          <button className="chip sm" data-testid="step-show-all" onClick={onShowAll}>
            Show All Steps
          </button>
        )}
      </div>
    </div>
  )
}
