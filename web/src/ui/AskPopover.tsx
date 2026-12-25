// Ask NOVA: a docked conversation beside the page. Stays open while you write, keeps the thread,
// and lets you reply to NOVA. Push-to-talk fills the reply box with an editable transcript.

import { useEffect, useRef, useState } from 'react'
import type { Turn } from '../notebook/types'
import type { Intent, TutorStatus } from '../tutor/useNova'
import { useVoice } from '../voice/session'
import { setVoiceReplies, speak, stopSpeaking, useSpeakState, voiceRepliesOn } from '../voice/speech'
import { Icon } from './icons'
import { plainMessage } from './StatusPill'
import { VoiceControls } from './VoiceControls'
import { VoiceSettings } from './VoiceSettings'

interface Props {
  docked: boolean // false = phone bottom sheet
  startWithMic: boolean
  initialText?: string // a question ready to send (from "Try this")
  turns: Turn[]
  status: TutorStatus
  about: string | null // text of the selected line, or null for the whole page
  onClearAbout: () => void
  onSend: (intent: Intent, question: string, opts?: { voice?: boolean }) => void
  onClose: () => void
  offsetRight?: number // keep clear of a panel on the right (the test panel)
  lesson?: string | null // the live lesson's topic, when one is running
  onEndLesson?: () => void
  onStop?: () => void // stop the answer NOVA is working on
  onShow?: (regionId: string) => void // bring the line a reply is about into view
  onShowNotes?: (batchId: string) => void // bring the notes a reply wrote into view (they may continue under the sheet)
}

/** How long a pause ends a spoken turn: a sentence that sounds unfinished ("…because", "…so the", "um") gets more time. */
export function quietNeeded(words: string): number {
  const last = words.toLowerCase().replace(/[.,!?]+$/, '').split(/\s+/).pop() ?? ''
  const unfinished = /^(and|or|but|so|because|then|the|a|an|of|to|is|are|was|if|when|than|plus|minus|times|over|equals|um+|uh+|er+|like|i|it's|its|my|that|which|with)$/.test(last)
  return unfinished ? 3600 : 1800
}

// the three kinds of help, always separate (plus a check of the line)
const QUICK_LINE: { label: string; intent: Intent; q: string; tone: string }[] = [
  { label: 'Hint', intent: 'hint', q: '', tone: 'hint' },
  { label: 'Next step', intent: 'complete', q: '', tone: '' },
  { label: 'Explain', intent: 'explain', q: 'Explain why.', tone: 'explain' },
  { label: 'Full solution', intent: 'ask', q: 'Show me the full worked solution.', tone: 'solution' },
  { label: 'Check', intent: 'check', q: '', tone: '' },
]
// Contextual follow-up chips shown after every tutor reply so students can interrupt or dig deeper anytime
const FOLLOWUP_CHIPS: { label: string; intent: Intent; q: string; focus?: boolean }[] = [
  { label: 'Explain Simpler', intent: 'explain', q: 'I still don\'t understand. Please explain simpler using a different approach and a small example.' },
  { label: 'Why This Step?', intent: 'explain', q: 'Why do we do this step?' },
  { label: 'What Does This Mean?', intent: 'explain', q: 'What does this mean in simple words?' },
  { label: 'Give Another Example', intent: 'explain', q: 'Give another simpler example before returning to my question.' },
  { label: 'Explain in Hindi', intent: 'explain', q: 'Mujhe ye step Hindi mein samjhao.' },
  { label: 'Ask My Own Question', intent: 'ask', q: '', focus: true },
]
type StudentLevel = 'beginner' | 'intermediate' | 'advanced'
type TeachMode = 'learn' | 'solve'
const readPref = <T extends string>(k: string, ok: T[], d: T): T => {
  try { const v = localStorage.getItem(k) as T | null; return v && ok.includes(v) ? v : d } catch { return d }
}
const savePref = (k: string, v: string) => { try { localStorage.setItem(k, v) } catch { /* private mode */ } }
const QUICK_PAGE: string[] = ['Add a trigonometry table', 'Write the algebraic identities', 'Explain what I did on this page', 'Give me a similar question to practise']
// no line selected: the same three kinds of help, about the problem on the page
const HELP_PAGE: { label: string; q: string; tone: string }[] = [
  { label: 'Hint', q: 'Give me a hint for this, not the answer.', tone: 'hint' },
  { label: 'Explain', q: 'Explain the idea behind this.', tone: 'explain' },
  { label: 'Full solution', q: 'Show me the full worked solution.', tone: 'solution' },
]

export function AskPanel({ docked, startWithMic, initialText, turns, status, about, onClearAbout, onSend, onClose, offsetRight, onStop, onShow, onShowNotes, lesson, onEndLesson }: Props) {
  // the draft belongs to the voice session, not to this panel: closing the panel keeps it (typed or spoken)
  const [voice, session] = useVoice('ask')
  const speech = useSpeakState()
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const threadRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (initialText) {
      const d = session.get().draft.trim()
      session.setDraft(d ? `${d} ${initialText}` : initialText) // "Try this": an explicit action, appended
    }
    let micTimer: ReturnType<typeof setTimeout> | undefined
    if (startWithMic) micTimer = setTimeout(() => void session.start()) // appends to any draft; after StrictMode's trial mount
    else inputRef.current?.focus()
    return () => {
      clearTimeout(micTimer)
      session.release() // closing the panel: the microphone stops, the words stay
      stopSpeaking() // cancel spoken explanation immediately when closing the panel
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const listening = voice.status === 'listening' || voice.status === 'transcribing'
  // keep the newest words in view while they are being written
  useEffect(() => {
    const t = inputRef.current
    if (t && listening) t.scrollTop = t.scrollHeight
  }, [voice.draft, voice.interim, listening])

  useEffect(() => {
    threadRef.current?.scrollTo({ top: threadRef.current.scrollHeight, behavior: 'smooth' })
  }, [turns.length, status.state])

  // the question just sent: shown at once; if the request fails, it goes back into the box (never lost)
  const [sent, setSent] = useState<{ text: string; turns: number; restored: boolean } | null>(null)
  const sending = useRef(false)
  const alive = useRef(true)
  useEffect(() => () => { alive.current = false }, [])
  // reads the LIVE session (never a value captured by an older render), so a send after an await sees the truth
  const send = (intent: Intent, q: string, spokenOverride?: boolean) => {
    const live = session.get()
    if (live.status === 'listening' || live.status === 'transcribing' || sending.current) return // words still arriving / already sending
    sending.current = true
    const own = q.trim() === live.draft.trim()
    const spoken = spokenOverride ?? (own && live.spoken)
    stopSpeaking()
    if (own) session.consume()
    if (q.trim()) setSent({ text: q.trim(), turns: turns.length, restored: false })
    onSend(intent, q, { voice: spoken })
    setTimeout(() => (sending.current = false), 400)
  }
  /** Done & Ask: finish the capture, wait (bounded) for the final words, then send exactly once.
   *  An operation token makes a second click, Cancel, a new capture or closing the panel void this send. */
  const doneOp = useRef<{ token: number; capture: number } | null>(null)
  const opSeq = useRef(0)
  const [finishing, setFinishing] = useState(false)
  const doneAndAsk = async () => {
    if (doneOp.current) return // already finishing: a second click does nothing
    const op = { token: ++opSeq.current, capture: session.captureId }
    doneOp.current = op
    setFinishing(true)
    try {
      const final = await session.finishAndWait(15_000)
      const still = alive.current && doneOp.current === op && session.captureId === op.capture
      if (still && final && final === session.get().draft.trim()) send('ask', final, true) // voice provenance kept
    } finally {
      if (doneOp.current === op) doneOp.current = null
      if (alive.current) setFinishing(false)
    }
  }
  useEffect(() => () => { doneOp.current = null }, []) // closing the panel voids a pending Done & Ask

  // ---- Live lesson (opt-in): listen → one completed utterance → NOVA thinks → speaks → listen again
  const [live, setLive] = useState(false)
  const [voiceOpen, setVoiceOpen] = useState(false)
  const [level, setLevel] = useState<StudentLevel>(() => readPref('nova.level', ['beginner', 'intermediate', 'advanced'], 'beginner'))
  const [teachMode, setTeachMode] = useState<TeachMode>(() => readPref('nova.teachMode', ['learn', 'solve'], 'learn'))
  const pickLevel = (l: StudentLevel) => { setLevel(l); savePref('nova.level', l) }
  const pickMode = (m: TeachMode) => { setTeachMode(m); savePref('nova.teachMode', m) }
  const lastSound = useRef(Date.now())
  useEffect(() => { if (voice.level > 0.08 || voice.interim) lastSound.current = Date.now() }, [voice.level, voice.interim, voice.draft])
  useEffect(() => { if (!lesson) setLive(false) }, [lesson])
  // listen again only when NOVA has finished speaking (never record its own voice) and nothing is pending
  useEffect(() => {
    if (!live || status.state === 'working' || finishing || sending.current) return
    if (speech.status === 'speaking' || speech.status === 'loading') return
    if (voice.status === 'idle' || (voice.status === 'ready' && !voice.draft.trim())) { lastSound.current = Date.now(); void session.start() }
  }, [live, status.state, finishing, speech.status, voice.status, voice.draft, session])
  // one completed utterance: words, then ~1.8 s of quiet → the same exactly-once Done & Ask path (pauses inside it are fine)
  useEffect(() => {
    if (!live || voice.status !== 'listening') return
    const t = setInterval(() => {
      const st = session.get()
      const words = (st.draft + ' ' + st.interim).trim()
      if (words && Date.now() - lastSound.current > quietNeeded(words)) void doneAndAsk()
    }, 250)
    return () => clearInterval(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, voice.status])
  const endLive = (endLesson: boolean) => {
    setLive(false)
    doneOp.current = null // a pending Done & Ask is void
    if (session.get().status === 'listening' || session.get().status === 'transcribing') session.cancel()
    stopSpeaking()
    if (endLesson) { onStop?.(); onEndLesson?.() } // pending answers of the lesson are cancelled too
  }
  useEffect(() => {
    if (!sent) return
    if (turns.length > sent.turns) return setSent(null) // the reply (and the question) are in the thread now
    if (status.state === 'error' && !sent.restored) {
      if (!session.get().draft.trim()) session.setDraft(sent.text) // failed: the question is back in the box for Retry/Send
      setSent({ ...sent, restored: true })
    }
  }, [turns.length, status.state, sent, session])
  const text = voice.draft
  const repliesOn = voiceRepliesOn()

  const busy = status.state === 'working'
  const shown = turns.slice(-24)
  const boxText = voice.interim ? `${text} ${voice.interim}`.trim() : text
  return (
    <aside className={(docked ? 'ask-panel' : 'ask-panel sheet-mode') + (lesson ? ' lesson-on' : '')} style={docked && offsetRight ? { right: offsetRight } : undefined} onPointerDown={(e) => e.stopPropagation()} role="dialog" aria-label="Ask NOVA">
      {!docked && <span className="sheet-grip" aria-hidden="true" />}
      <header className="ask-head">
        <span className="ask-badge" aria-hidden="true"><img src="/nova-icon.png" alt="" /></span>
        <span className="ask-heading">
          <b className="ask-title">Ask NOVA</b>
          <span className="ask-about">
            {about ? (
              <>About <b>{about}</b> <button className="link" aria-label="Ask about the whole page instead" onClick={onClearAbout}>Whole page</button></>
            ) : (
              'About the whole page'
            )}
          </span>
        </span>
        <button className={`ask-close voice-toggle ${repliesOn ? 'on' : ''}`} aria-pressed={repliesOn} data-testid="voice-replies" aria-label={repliesOn ? 'Spoken replies on (tap to mute)' : 'Spoken replies muted (tap to turn on)'} title={repliesOn ? 'NOVA reads replies aloud when you ask by voice' : 'Spoken replies are muted'} onClick={() => setVoiceReplies(!repliesOn)}>{repliesOn ? '🔊' : '🔇'}</button>
        <button className="ask-close" data-testid="voice-settings-open" aria-label="NOVA's voice and speed" title="NOVA's voice and speed" onClick={() => setVoiceOpen((v) => !v)}>⚙</button>
        <button className="ask-close" aria-label="Close Ask NOVA" onClick={onClose}><Icon.close /></button>
      </header>
      {voiceOpen && <VoiceSettings onClose={() => setVoiceOpen(false)} />}
      <div className="ask-adapt" data-testid="adapt-bar" role="group" aria-label="Teaching mode and level">
        <div className="ask-seg" role="radiogroup" aria-label="Teaching mode">
          <button role="radio" aria-checked={teachMode === 'learn'} className={teachMode === 'learn' ? 'on' : ''} onClick={() => pickMode('learn')}>Learn Together</button>
          <button role="radio" aria-checked={teachMode === 'solve'} className={teachMode === 'solve' ? 'on' : ''} onClick={() => pickMode('solve')}>Full Solution</button>
        </div>
        <div className="ask-seg" role="radiogroup" aria-label="Explanation level">
          {(['beginner', 'intermediate', 'advanced'] as StudentLevel[]).map((l) => (
            <button key={l} role="radio" aria-checked={level === l} className={level === l ? 'on' : ''} onClick={() => pickLevel(l)}>{l[0].toUpperCase() + l.slice(1)}</button>
          ))}
        </div>
      </div>
      {lesson && (
        <div className="lesson-bar" data-testid="lesson-bar">
          <span className="lesson-topic">Lesson: <b>{lesson}</b></span>
          {!live
            ? <button className="vb-btn strong" data-testid="live-start" title="NOVA listens, answers out loud, then listens again" onClick={() => setLive(true)}>🎙 Live lesson</button>
            : <>
                {(speech.status === 'speaking' || speech.status === 'loading') && <button className="vb-btn" data-testid="live-interrupt" onClick={() => stopSpeaking()}>Interrupt</button>}
                <button className="vb-btn" data-testid="live-pause" onClick={() => endLive(false)}>Pause</button>
              </>}
          <button className="link" data-testid="lesson-end" onClick={() => endLive(true)}>End lesson</button>
          {live && <span className="voice-note" data-testid="live-state">{busy ? 'NOVA is thinking…' : speech.status === 'speaking' ? 'NOVA is speaking — Interrupt to talk' : voice.status === 'listening' ? 'Listening… (a short pause sends)' : voice.status === 'error' ? 'Voice is not available here — type instead' : '…'}</span>}
        </div>
      )}
      <div className="thread" ref={threadRef}>
        {shown.length === 0 && !busy && (
          <div className="thread-empty">
            <p>Ask anything — about a line you select, or about maths in general. NOVA can also write tables and formulas onto your page.</p>
            <div className="thread-try">
              {QUICK_PAGE.map((q) => <button key={q} onClick={() => send('ask', q)}>{q}</button>)}
            </div>
          </div>
        )}
        {shown.map((t, i) => (
          <div key={i} className={`bubble ${t.role}`}>
            <span className="bubble-text">{t.text}</span>
            {t.detail && (
              <details className="bubble-more">
                <summary>Explain more</summary>
                <div>{t.detail}</div>
              </details>
            )}
            {t.role === 'tutor' && (
              <span className="bubble-actions">
                {t.batchId && onShowNotes
                  ? <button onClick={() => onShowNotes(t.batchId!)}>Show on page</button>
                  : t.problemId && onShow && <button onClick={() => onShow(t.problemId!)}>Show on page</button>}
                {speech.key === `turn:${t.at}` && (speech.status === 'speaking' || speech.status === 'loading')
                  ? <button data-testid="speak-stop" onClick={() => stopSpeaking()}>■ Stop</button>
                  : <button data-testid="speak-play" onClick={() => void speak(t.text, `turn:${t.at}`)}>{speech.key === `turn:${t.at}` ? '▶ Play' : '▶ Replay'}</button>}
                <button onClick={() => void navigator.clipboard?.writeText(t.detail ? `${t.text}\n\n${t.detail}` : t.text).catch(() => undefined)}>Copy</button>
              </span>
            )}
            {t.role === 'tutor' && speech.key === `turn:${t.at}` && speech.message && <div className="speak-msg" data-testid="speak-msg" role="status">{speech.message}</div>}
            {t.role === 'tutor' && i === shown.length - 1 && !busy && (
              <div className="followup-chips" data-testid="followup-chips" role="group" aria-label="What would you like to understand?">
                {FOLLOWUP_CHIPS.map((fc) => (
                  <button
                    key={fc.label}
                    className="chip sm"
                    onClick={() => (fc.focus ? inputRef.current?.focus() : send(fc.intent, fc.q))}
                  >
                    {fc.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        ))}
        {sent && !sent.restored && <div className="bubble student pending" data-testid="sent-pending">{sent.text}</div>}
        {busy && (
          <div className="bubble tutor thinking" aria-label="NOVA is answering">
            <span className="skel" /><span className="skel" /><span className="skel short" />
            <span className="thinking-note">{status.message || 'Working…'} Keep writing, the answer appears beside your work.</span>
            {onStop && <button className="ask-stop" aria-label="Stop NOVA" onClick={onStop}><Icon.stop /> Stop</button>}
          </div>
        )}
        {status.state === 'error' && (
          <div className="bubble tutor error">
            {plainMessage(status.message)} {status.retry && <button className="link strong" onClick={status.retry}>Retry</button>}
          </div>
        )}
        {status.state === 'notice' && status.message && <div className="bubble tutor notice">{status.message}</div>}
      </div>
      <div className="chips">
        {about && <span className="chips-prompt">What would you like to understand?</span>}
        {about
          ? QUICK_LINE.map((q) => <button key={q.label} className={`chip ${q.tone}`} onClick={() => send(q.intent, q.q)}>{q.label}</button>)
          : HELP_PAGE.map((h) => <button key={h.label} className={`chip ${h.tone}`} onClick={() => send('ask', h.q)}>{h.label}</button>)}
      </div>
      <div className="ask-row">
        <textarea
          ref={inputRef}
          className={listening ? 'hearing' : undefined}
          value={boxText}
          readOnly={listening}
          aria-live={listening ? 'polite' : undefined}
          maxLength={1200}
          rows={boxText.length > 60 ? 3 : 2}
          data-testid="ask-input"
          placeholder={voice.status === 'listening' ? 'Listening… pause whenever you like, your words stay here' : turns.length ? 'Reply to NOVA…' : 'Ask NOVA anything…'}
          onChange={(e) => session.setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && text.trim() && !listening) {
              e.preventDefault()
              send('ask', text.trim())
            }
            if (e.key === 'Escape') onClose()
          }}
        />
        <button className="icon-btn send" aria-label="Send" disabled={!text.trim() || listening} onClick={() => send('ask', text.trim())}><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7" /></svg></button>
      </div>
      {(voice.status === 'listening' || finishing) && <div className="voice-done"><button className="vb-btn strong" data-testid="voice-done-ask" disabled={finishing} onClick={() => void doneAndAsk()}>{finishing ? 'Finishing…' : '✓ Done & Ask'}</button><span className="voice-note">{finishing ? 'sending when the last words are in' : 'or Stop to review first'}</span></div>}
      <VoiceControls state={voice} session={session} sendHint="then press Send — nothing is sent by itself" />
    </aside>
  )
}
