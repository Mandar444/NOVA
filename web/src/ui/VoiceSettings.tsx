// How NOVA sounds: which of this device's voices, and how fast. Saved on this device. Free (the browser's own voices).

import { useEffect, useState } from 'react'
import { RATE_MAX, RATE_MIN, activeVoice, isIndianVoice, chosenVoiceURI, loadVoices, setChosenVoice, setVoiceRate, speak, stopSpeaking, useSpeakState, voiceRate } from '../voice/speech'

export function VoiceSettings({ onClose }: { onClose: () => void }) {
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([])
  const [rate, setRate] = useState(voiceRate())
  const [uri, setUri] = useState<string | null>(chosenVoiceURI())
  const speech = useSpeakState()
  useEffect(() => { void loadVoices().then(setVoices) }, [])
  const english = voices.filter((v) => /^(en|hi)/i.test(v.lang)).sort((a, b) => (a.lang === 'en-IN' ? -1 : b.lang === 'en-IN' ? 1 : a.lang.localeCompare(b.lang)))
  const current = activeVoice(voices)
  const hasIndian = voices.some((v) => /^en-IN$/i.test(v.lang)) // Indian ENGLISH (a Hindi voice does not count)
  return (
    <div className="voice-settings" data-testid="voice-settings" role="dialog" aria-label="NOVA's voice" onPointerDown={(e) => e.stopPropagation()}>
      <div className="vs-row"><b>NOVA's voice</b><button className="link" onClick={onClose}>Done</button></div>
      <label className="vs-row">
        <span>Voice</span>
        <select data-testid="voice-select" value={uri ?? ''} onChange={(e) => { const v = e.target.value || null; setUri(v); setChosenVoice(v) }}>
          <option value="">Automatic (best for Indian English)</option>
          {english.map((v) => <option key={v.voiceURI} value={v.voiceURI}>{v.name} — {v.lang}</option>)}
        </select>
      </label>
      <div className="vs-note" data-testid="voice-active">
        {current ? <>Speaking with <b>{current.name}</b> ({current.lang}){isIndianVoice(current) ? ' — Indian accent' : ''}.</> : 'No voice available on this device.'}
        {current && /^hi/i.test(current.lang) && <> This device has no Indian-English voice, so a Hindi voice reads the English — the accent is Indian.</>}
      </div>
      {!hasIndian && voices.length > 0 && (
        <div className="vs-note" data-testid="voice-indian-help">
          For a clearer Indian-English voice (free): use <b>Microsoft Edge</b> (it has “Neerja” and “Prabhat”), or on Windows open
          Settings → Time &amp; language → Speech → <b>Add voices</b> → English (India). On Android, Chrome uses Google's Indian English voice.
        </div>
      )}
      <label className="vs-row">
        <span>Speed {rate.toFixed(2)}×</span>
        <input data-testid="voice-rate" type="range" min={RATE_MIN} max={RATE_MAX} step={0.05} value={rate} onChange={(e) => { const r = Number(e.target.value); setRate(r); setVoiceRate(r) }} />
      </label>
      <div className="vs-row">
        {speech.key === 'voice-preview' && speech.status === 'speaking'
          ? <button className="vb-btn" onClick={() => stopSpeaking()}>■ Stop</button>
          : <button className="vb-btn strong" data-testid="voice-preview" onClick={() => void speak('The slope is rise over run. 6 up for 2 across gives a slope of 3. A half is 0.5.', 'voice-preview')}>▶ Preview</button>}
      </div>
    </div>
  )
}
