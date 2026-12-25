// NOVA's spoken replies (the device's own speech synthesis, ₹0). The text and the page always carry the same content,
// so nothing is lost when audio can't play. Never speaks while the microphone is listening (no recording itself).

import { useSyncExternalStore } from 'react'

export type SpeakStatus = 'idle' | 'loading' | 'speaking' | 'blocked' | 'error'
export interface SpeakState { key: string | null; status: SpeakStatus; message: string | null }

let state: SpeakState = { key: null, status: 'idle', message: null }
const subs = new Set<() => void>()
const set = (p: Partial<SpeakState>) => { state = { ...state, ...p }; subs.forEach((f) => f()) }
export const speakState = () => state
export function useSpeakState(): SpeakState {
  return useSyncExternalStore((f) => (subs.add(f), () => subs.delete(f)), speakState)
}

let micBusy = false
/** Set by the voice session while the microphone is open. */
export function setMicBusy(v: boolean) {
  micBusy = v
  if (v) stopSpeaking()
}

export function speechOutputSupported(): boolean {
  return typeof window !== 'undefined' && 'speechSynthesis' in window
}

// ---------------------------------------------------------------- spoken-reply preference (on unless muted)
export function voiceRepliesOn(): boolean {
  try { return localStorage.getItem('nova.voiceReplies') !== 'off' } catch { return true }
}
export function setVoiceReplies(on: boolean) {
  try { localStorage.setItem('nova.voiceReplies', on ? 'on' : 'off') } catch { /* private mode */ }
  if (!on) stopSpeaking()
  set({})
}

// ---------------------------------------------------------------- the student's voice and speed (saved)
export const RATE_MIN = 0.7, RATE_MAX = 1.2, RATE_DEFAULT = 0.98
export function voiceRate(): number {
  try { const r = Number(localStorage.getItem('nova.voiceRate')); return r >= RATE_MIN && r <= RATE_MAX ? r : RATE_DEFAULT } catch { return RATE_DEFAULT }
}
export function setVoiceRate(r: number) {
  try { localStorage.setItem('nova.voiceRate', String(Math.min(RATE_MAX, Math.max(RATE_MIN, r)))) } catch { /* private mode */ }
  set({})
}
export function chosenVoiceURI(): string | null {
  try { return localStorage.getItem('nova.voiceURI') } catch { return null }
}
export function setChosenVoice(uri: string | null) {
  try { if (uri) localStorage.setItem('nova.voiceURI', uri); else localStorage.removeItem('nova.voiceURI') } catch { /* private mode */ }
  set({})
}
/** The voice that will actually be used: the student's choice if this device has it, else the best for the language. */
export function activeVoice(voices: SpeechSynthesisVoice[]): SpeechSynthesisVoice | undefined {
  const uri = chosenVoiceURI()
  return (uri && voices.find((v) => v.voiceURI === uri)) || pickVoice(voices, replyLang())
}

/** Sentences for speaking: split after . ! ? followed by a space (never inside a decimal like 0.5 or 2.75),
 *  and split very long chunks at commas/semicolons so Chromium never cuts off speech. */
export function speechChunks(text: string): string[] {
  const raw = text.split(/(?<=[.!?])\s+(?=\S)/).map((x) => x.trim()).filter(Boolean)
  const out: string[] = []
  for (const s of raw) {
    if (s.length <= 220) { out.push(s); continue }
    const clauses = s.split(/(?<=[,;:])\s+(?=\S)/)
    let buf = ''
    for (const c of clauses) {
      if (buf && (buf.length + c.length + 1) > 220) { out.push(buf); buf = c }
      else buf = buf ? `${buf} ${c}` : c
    }
    if (buf) out.push(buf)
  }
  return out
}

// ---------------------------------------------------------------- voices
let voicesP: Promise<SpeechSynthesisVoice[]> | null = null
/** Voices load asynchronously in Chromium (Brave/Chrome/Edge): wait for voiceschanged, briefly. */
export function loadVoices(): Promise<SpeechSynthesisVoice[]> {
  if (!speechOutputSupported()) return Promise.resolve([])
  const now = window.speechSynthesis.getVoices()
  if (now.length) return Promise.resolve(now)
  return (voicesP ??= new Promise((resolve) => {
    const done = () => {
      const v = window.speechSynthesis.getVoices()
      if (v.length) { window.speechSynthesis.removeEventListener?.('voiceschanged', done); resolve(v) }
    }
    window.speechSynthesis.addEventListener?.('voiceschanged', done)
    setTimeout(() => { voicesP = null; resolve(window.speechSynthesis.getVoices()) }, 2000)
  }))
}

/** Best voice for the language: exact match (local voices first), then the same language, then any English, then default. */
export function pickVoice(voices: SpeechSynthesisVoice[], lang: string): SpeechSynthesisVoice | undefined {
  const l = lang.toLowerCase(), base = l.split('-')[0]
  const norm = (v: SpeechSynthesisVoice) => v.lang.toLowerCase().replace('_', '-')
  // natural/online/google/high-quality OS voices sound far better than robotic desktop ones
  const rank = (v: SpeechSynthesisVoice) => (
    /natural|neural|online/i.test(v.name) ? 0
      : /google/i.test(v.name) ? 1
      : /\b(samantha|daniel|karen|moira|rishi|neerja|prabhat)\b/i.test(v.name) ? 2
      : v.localService ? 3
      : 4
  )
  const by = (f: (v: SpeechSynthesisVoice) => boolean) => voices.filter(f).sort((a, b) => rank(a) - rank(b))[0]
  if (l === 'en-in') {
    // an Indian accent first: Indian-English voice, else a Hindi voice (it reads English with an Indian accent)
    return by((v) => norm(v) === 'en-in') ?? by((v) => norm(v) === 'hi-in') ?? by((v) => norm(v).startsWith('en')) ?? voices.find((v) => v.default)
  }
  return by((v) => norm(v) === l) ?? by((v) => norm(v).startsWith(base)) ?? by((v) => norm(v).startsWith('en')) ?? voices.find((v) => v.default)
}

/** Is this voice an Indian accent? (Indian English, or Hindi reading English) */
export const isIndianVoice = (v: SpeechSynthesisVoice | undefined) => !!v && /^(en|hi)[-_]in$/i.test(v.lang)

export function replyLang(): string {
  try {
    if (localStorage.getItem('nova.voiceLang') === 'hi') return 'hi-IN'
  } catch { /* */ }
  return 'en-IN'
}

// ---------------------------------------------------------------- maths read aloud
const SUPS: Record<string, string> = { '²': '^2', '³': '^3', '⁴': '^4', '⁵': '^5', '⁶': '^6', '⁷': '^7', '⁸': '^8', '⁹': '^9', '⁰': '^0', '¹': '^1', 'ⁿ': '^n', 'ˣ': '^x', '⁻': '^-' }
const SUBS: Record<string, string> = { '₀': '0', '₁': '1', '₂': '2', '₃': '3', '₄': '4', '₅': '5', '₆': '6', '₇': '7', '₈': '8', '₉': '9' }
const POW_WORD: Record<string, string> = { '2': 'squared', '3': 'cubed' }

/** Strip markdown formatting so TTS never speaks asterisks, backticks, hashes, or bullet characters. */
export function stripMarkdown(input: string): string {
  return input
    .replace(/```[\s\S]*?```/g, (m) => m.replace(/```[a-z]*\n?|```/g, ' '))
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|[.,!?;:]|$)/g, '$1$2')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}[-*•]\s+/gm, '')
    .replace(/[\*#]+/g, (m) => (m === '*' ? m : ' '))
}

/** "∫₀² x² dx = 8/3" → "the integral from 0 to 2 of x squared, d x, equals 8 over 3". No markdown or LaTeX commands read aloud. */
export function mathToSpeech(input: string): string {
  let s = ` ${stripMarkdown(input)} `
  // LaTeX
  s = s.replace(/\$+/g, ' ').replace(/([\^_])\{([^{}]*)\}/g, '$1($2)')
    .replace(/\\frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, ' $1 over $2 ')
    .replace(/\\sqrt\s*\{([^{}]*)\}/g, ' the square root of $1 ')
    .replace(/\\lim_?\(?([a-z])\s*(?:\\to|->|→)\s*([^)\s]+)\)?/g, ' limit as $1 approaches $2 ')
    .replace(/\\int_?\{?([^}\s^]*)\}?\^?\{?([^}\s]*)\}?/g, (_, a: string, b: string) => (a && b ? ` the integral from ${a} to ${b} of ` : ' the integral of '))
    .replace(/\\(cdot|times)/g, ' times ').replace(/\\div/g, ' divided by ').replace(/\\pm/g, ' plus or minus ')
    .replace(/\\(le|leq)/g, ' is less than or equal to ').replace(/\\(ge|geq)/g, ' is greater than or equal to ').replace(/\\ne(q)?/g, ' is not equal to ')
    .replace(/\\(pi|theta|alpha|beta|lambda|infty|Omega)/g, (_, g: string) => ` ${g === 'infty' ? 'infinity' : g === 'Omega' ? 'ohms' : g} `)
    .replace(/\\(left|right|,|;|!|quad|displaystyle|mathrm|text)/g, ' ')
    .replace(/\\[a-zA-Z]+/g, ' ').replace(/[{}]/g, ' ')
  // unicode super/subscripts into ^n and plain digits
  s = s.replace(/[²³⁴⁵⁶⁷⁸⁹⁰¹ⁿˣ]/g, (c) => SUPS[c]).replace(/[₀₁₂₃₄₅₆₇₈₉]+/g, (m) => `_${[...m].map((c) => SUBS[c]).join('')}`)
  // electrical & engineering units
  s = s.replace(/(\d+(?:\.\d+)?)\s*Ω/g, (_, n: string) => `${n} ${n === '1' ? 'ohm' : 'ohms'}`)
    .replace(/Ω/g, ' ohms ')
    .replace(/(\d+(?:\.\d+)?)\s*V\b/g, (_, n: string) => `${n} ${n === '1' ? 'volt' : 'volts'}`)
    .replace(/(\d+(?:\.\d+)?)\s*A\b/g, (_, n: string) => `${n} ${n === '1' ? 'amp' : 'amps'}`)
  // limits & calculus
  s = s.replace(/\blim_?\(\s*([a-z])\s*(?:->|→)\s*([^)]+)\)/g, ' limit as $1 approaches $2 ')
    .replace(/\blim\s+([a-z])\s*(?:->|→)\s*([^\s,)]+)/g, ' limit as $1 approaches $2 ')
    .replace(/∫_\(?([^\s^)]+)\)?\^\(?([^\s)]+)\)?/g, ' the integral from $1 to $2 of ').replace(/∫/g, ' the integral of ')
    .replace(/\bd\/d([a-z])\b/g, ' d by d $1 of ').replace(/\bd([a-z])\b(?=\s*(=|$|\)|,|\.))/g, ' d $1 ')
  s = s.replace(/√\(?/g, ' the square root of ').replace(/\bsqrt\(/g, ' the square root of (')
  // powers
  s = s.replace(/\^\(?(-?[\w.]+)\)?/g, (_, e: string) => ` ${POW_WORD[e] ?? `to the power ${e}`} `)
  // operators and relations
  s = s.replace(/≤/g, ' is less than or equal to ').replace(/≥/g, ' is greater than or equal to ').replace(/≠/g, ' is not equal to ')
    .replace(/[×·]|(?<=[\d)a-z]\s*)\*(?=\s*[\d(a-z])/g, ' times ').replace(/÷/g, ' divided by ').replace(/±/g, ' plus or minus ')
    .replace(/π/g, ' pi ').replace(/θ/g, ' theta ').replace(/∞/g, ' infinity ')
    .replace(/(?<=[\w)\s])\s*=\s*/g, ' equals ').replace(/\s*<\s*/g, ' is less than ').replace(/\s*>\s*/g, ' is greater than ')
    .replace(/(?<=[\w)]\s*)\+(?=\s*[\w(])/g, ' plus ').replace(/(?<=[\w)]\s+)[−-](?=\s+[\w(])|(?<=[\d)]|\b[a-z])[−-](?=[\d(]|[a-z]\b)/g, ' minus ').replace(/(^|[\s(=])[−-](?=[\d(a-z])/g, '$1 minus ')
    .replace(/(\d)\s*\/\s*(\d)/g, '$1 over $2').replace(/(?<=[\w)])\s*\/\s*(?=[\w(])/g, ' over ')
    .replace(/\b(\d+)([a-z])\b/g, '$1 $2')
    .replace(/\bsin\b/g, 'sine').replace(/\bcos\b/g, 'cos').replace(/\btan\b/g, 'tan').replace(/\bln\b/g, 'natural log')
  return s.replace(/[_|]/g, ' ').replace(/\s+([,.;:!?])/g, '$1').replace(/\s+/g, ' ').trim()
}

// ---------------------------------------------------------------- speaking
let queue: SpeechSynthesisUtterance[] = []
let watchdog: ReturnType<typeof setTimeout> | undefined
let pauseTimer: ReturnType<typeof setTimeout> | undefined

/** Speak `text` (the reply's key lets the UI show Stop/Replay on the right bubble). Returns false when it can't start now
 *  (microphone open, no speech support); the UI then offers Play. Long text is spoken sentence by sentence
 *  (Chromium cuts single long utterances off). */
export async function speak(text: string, key: string, onEnd?: () => void): Promise<boolean> {
  if (!speechOutputSupported()) { set({ key, status: 'error', message: "This browser can't read replies aloud. The reply is shown on screen." }); return false }
  if (micBusy) { set({ key, status: 'blocked', message: 'The microphone is on, so NOVA stayed quiet. Press Play to hear the reply.' }); return false }
  stopSpeaking()
  set({ key, status: 'loading', message: null })
  const voices = await loadVoices()
  if (state.key !== key) return false // a newer reply (or Stop) took over while voices loaded
  const lang = replyLang()
  const voice = activeVoice(voices)
  const rate = voiceRate()
  const spoken = mathToSpeech(text)
  const parts = speechChunks(spoken)
  if (!parts.length) parts.push(spoken)
  let started = false
  // one sentence at a time with a short natural pause between them; the state stays "speaking" through the pauses,
  // so the microphone (Live lesson) never opens mid-reply
  const next = (i: number) => {
    if (state.key !== key || !queue[i]) return
    window.speechSynthesis.speak(queue[i])
  }
  queue = parts.map((p, i) => {
    const u = new SpeechSynthesisUtterance(p)
    u.lang = voice?.lang ?? lang
    if (voice) u.voice = voice
    u.rate = rate
    u.pitch = 1.0
    u.onstart = () => {
      started = true
      clearTimeout(watchdog)
      if (state.key === key) set({ status: 'speaking', message: null })
    }
    u.onend = () => {
      if (state.key !== key) return
      if (i === parts.length - 1) {
        set({ key: null, status: 'idle', message: null })
        onEnd?.()
      } else pauseTimer = setTimeout(() => next(i + 1), 320)
    }
    u.onerror = (e) => {
      clearTimeout(watchdog)
      if (state.key !== key) return
      const err = (e as SpeechSynthesisErrorEvent).error
      if (err === 'interrupted' || err === 'canceled') return
      if (err === 'not-allowed') set({ status: 'blocked', message: 'The browser blocked automatic sound. Press Play to hear the reply.' })
      else set({ status: 'error', message: `NOVA's voice could not play (${err}). The reply is shown on screen.` })
    }
    return u
  })
  next(0)
  // no start within a moment: the browser is holding audio until the user taps (autoplay rules)
  watchdog = setTimeout(() => {
    if (!started && state.key === key && state.status === 'loading') {
      window.speechSynthesis.cancel()
      set({ status: 'blocked', message: 'The browser did not start the voice by itself. Press Play to hear the reply.' })
    }
  }, 2500)
  return true
}

export function stopSpeaking() {
  clearTimeout(watchdog)
  clearTimeout(pauseTimer)
  queue = []
  if (speechOutputSupported()) window.speechSynthesis.cancel()
  if (state.status !== 'idle' || state.key) set({ key: null, status: 'idle', message: null })
}

export function speakingKey() {
  return state.status === 'speaking' || state.status === 'loading' ? state.key : null
}
