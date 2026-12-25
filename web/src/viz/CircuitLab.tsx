// Interactive Electrical Networks Lab (deterministic JS math — Series & Parallel).
// Validates V > 0 and R1, R2 > 0, animates live current paths, and lets students highlight components.

import { useState } from 'react'
import { NET_PRESETS, solveNetlist, type NetComponent } from './mnaSolver'
import { fmtN, solveCircuit, type CircuitMode, type CircuitResult } from './vizConfig'

interface Props {
  mode: CircuitMode
  voltage: number
  r1: number
  r2: number
  onChange: (next: { mode: CircuitMode; voltage: number; r1: number; r2: number }) => void
  onAskTutor: (prompt: string) => void
  onStampCircuit?: (summary: string, lines: string[]) => void
  onResult?: (res: CircuitResult) => void
}

export function CircuitLab({ mode, voltage, r1, r2, onChange, onAskTutor, onStampCircuit }: Props) {
  const [highlight, setHighlight] = useState<'none' | 'battery' | 'r1' | 'r2' | 'path'>('path')
  const [netPresetId, setNetPresetId] = useState<null | 'bulb_meter' | 'mixed_sp'>(null)
  const [netComps, setNetComps] = useState<NetComponent[]>(NET_PRESETS[0].components)
  const [rawV, setRawV] = useState(String(voltage))
  const [rawR1, setRawR1] = useState(String(r1))
  const [rawR2, setRawR2] = useState(String(r2))

  const res = solveCircuit(mode, Number(rawV), Number(rawR1), Number(rawR2))
  const netSol = netPresetId ? solveNetlist(netComps) : null

  const openNetPreset = (id: 'bulb_meter' | 'mixed_sp') => {
    const p = NET_PRESETS.find((x) => x.id === id)!
    setNetPresetId(id)
    setNetComps(p.components.map((c) => ({ ...c })))
  }
  const toggleSwitch = (cid: string) => {
    setNetComps((prev) => prev.map((c) => (c.id === cid ? { ...c, closed: !(c.closed ?? true) } : c)))
  }
  const setCompVal = (cid: string, raw: string) => {
    const val = Number(raw)
    if (!Number.isFinite(val) || val <= 0) return
    setNetComps((prev) => prev.map((c) => (c.id === cid ? { ...c, value: val } : c)))
  }

  const setNum = (field: 'v' | 'r1' | 'r2', val: string) => {
    if (field === 'v') setRawV(val)
    if (field === 'r1') setRawR1(val)
    if (field === 'r2') setRawR2(val)
    const nv = Number(field === 'v' ? val : rawV)
    const nr1 = Number(field === 'r1' ? val : rawR1)
    const nr2 = Number(field === 'r2' ? val : rawR2)
    if (Number.isFinite(nv) && nv > 0 && Number.isFinite(nr1) && nr1 > 0 && Number.isFinite(nr2) && nr2 > 0) {
      onChange({ mode, voltage: nv, r1: nr1, r2: nr2 })
    }
  }

  const switchMode = (next: CircuitMode) => {
    setNetPresetId(null)
    const def = next === 'series' ? { voltage: 12, r1: 4, r2: 2 } : { voltage: 12, r1: 6, r2: 3 }
    setRawV(String(def.voltage))
    setRawR1(String(def.r1))
    setRawR2(String(def.r2))
    onChange({ mode: next, ...def })
  }

  const reset = () => (netPresetId ? openNetPreset(netPresetId) : switchMode(mode))

  const hi = (part: typeof highlight) => (highlight === part || highlight === 'path' ? '#4f46e5' : '#334155')
  const dashSpeed = res.valid ? Math.max(0.4, Math.min(2.6, 2.2 / Math.max(0.5, res.iTotal))) : 0

  return (
    <div className="circuit-lab" data-testid="circuit-lab">
      <div className="viz-caption" style={{ background: '#f1f5f9', padding: '5px 8px', borderRadius: 8 }}>
        <b>Quick guide:</b> Pick a circuit type (or flip the switch on <b>Bulb + Meter</b>), edit <b>V</b> &amp; <b>Ω</b> below to watch current live, then tap <b>Draw Calculation on Page</b>.
      </div>
      <div className="viz-row">
        <div className="ask-seg" role="radiogroup" aria-label="Circuit type">
          <button role="radio" aria-checked={!netPresetId && mode === 'series'} className={!netPresetId && mode === 'series' ? 'on' : ''} onClick={() => switchMode('series')}>Series</button>
          <button role="radio" aria-checked={!netPresetId && mode === 'parallel'} className={!netPresetId && mode === 'parallel' ? 'on' : ''} onClick={() => switchMode('parallel')}>Parallel</button>
          <button role="radio" aria-checked={netPresetId === 'bulb_meter'} className={netPresetId === 'bulb_meter' ? 'on' : ''} onClick={() => openNetPreset('bulb_meter')}>Bulb + Meter</button>
          <button role="radio" aria-checked={netPresetId === 'mixed_sp'} className={netPresetId === 'mixed_sp' ? 'on' : ''} onClick={() => openNetPreset('mixed_sp')}>Mixed</button>
        </div>
        <button className="chip sm" onClick={reset}>Reset</button>
      </div>

      {netPresetId && netSol ? (
        <>
          <div className="circuit-svg-wrap" data-testid="mna-circuit">
            <svg viewBox="0 0 360 190" className="circuit-svg" aria-label={`${netPresetId} Kirchhoff network`}>
              {netPresetId === 'bulb_meter' ? (() => {
                const sw = netComps.find((c) => c.id === 'S1')!
                const closed = sw.closed ?? true
                const I = Math.abs(netSol.branchCurrents.A1 ?? 0)
                const vBulb = Math.abs(netSol.componentVoltages.B1 ?? 0)
                const pBulb = netSol.bulbPower.B1 ?? 0
                const glow = Math.min(1, pBulb / 12)
                return (
                  <>
                    <path d="M 55 150 L 55 38 L 305 38 L 305 150 Z" fill="none" stroke={closed ? '#4f46e5' : '#94a3b8'} strokeWidth="2.6" />
                    {closed && I > 0.01 && (
                      <path d="M 55 38 L 305 38 L 305 150 L 55 150 Z" fill="none" stroke="#f59e0b" strokeWidth="2.4" strokeDasharray="6 9" style={{ animation: `novaFlow ${Math.max(0.45, 2.2 / Math.max(0.5, I))}s linear infinite` }} />
                    )}
                    {/* Battery */}
                    <rect x="33" y="75" width="44" height="36" rx="6" fill="#fff" stroke="#0f172a" strokeWidth="2" />
                    <text x="55" y="97" textAnchor="middle" fontSize="11" fontWeight="700" fill="#0f172a">{fmtN(netComps.find((c) => c.id === 'V1')?.value ?? 12)}V</text>
                    {/* Clickable Switch */}
                    <g onClick={() => toggleSwitch('S1')} style={{ cursor: 'pointer' }}>
                      <rect x="92" y="20" width="54" height="34" rx="6" fill={closed ? '#dcfce7' : '#fee2e2'} stroke={closed ? '#16a34a' : '#dc2626'} strokeWidth="2" />
                      <line x1="102" y1="40" x2={closed ? 134 : 130} y2={closed ? 40 : 28} stroke="#0f172a" strokeWidth="2.8" />
                      <text x="119" y="14" textAnchor="middle" fontSize="9.5" fontWeight="700" fill={closed ? '#16a34a' : '#dc2626'}>{closed ? 'Switch ON' : 'Switch OFF'}</text>
                    </g>
                    {/* Ammeter */}
                    <circle cx="195" cy="38" r="18" fill="#fff" stroke="#2563eb" strokeWidth="2.5" />
                    <text x="195" y="42" textAnchor="middle" fontSize="12" fontWeight="800" fill="#2563eb">A</text>
                    <text x="195" y="14" textAnchor="middle" fontSize="10" fontWeight="700" fill="#2563eb">{fmtN(I)} A</text>
                    {/* R1 */}
                    <rect x="236" y="22" width="54" height="32" rx="6" fill="#fff" stroke="#0f172a" strokeWidth="2.2" />
                    <text x="263" y="42" textAnchor="middle" fontSize="11" fontWeight="700" fill="#0f172a">{fmtN(netComps.find((c) => c.id === 'R1')?.value ?? 4)}Ω</text>
                    {/* Bulb with live I²R glow */}
                    <circle cx="305" cy="95" r={18 + glow * 8} fill={`rgba(250, 204, 21, ${0.12 + glow * 0.65})`} />
                    <circle cx="305" cy="95" r="16" fill={glow > 0.05 ? '#fef08a' : '#fff'} stroke="#0f172a" strokeWidth="2.2" />
                    <text x="305" y="99" textAnchor="middle" fontSize="10" fontWeight="700" fill="#0f172a">{fmtN(netComps.find((c) => c.id === 'B1')?.value ?? 2)}Ω</text>
                    {/* Voltmeter in parallel across bulb */}
                    <path d="M 305 70 L 340 70 L 340 122 L 305 122" fill="none" stroke="#9333ea" strokeWidth="1.8" strokeDasharray="3 3" />
                    <circle cx="340" cy="96" r="13" fill="#fff" stroke="#9333ea" strokeWidth="2" />
                    <text x="340" y="100" textAnchor="middle" fontSize="10.5" fontWeight="800" fill="#9333ea">V</text>
                    <text x="180" y="176" textAnchor="middle" fontSize="11.5" fontWeight="700" fill="#0f172a">
                      Ammeter = {fmtN(I)} A · Voltmeter (Bulb) = {fmtN(vBulb)} V · Glow = {fmtN(pBulb)} W
                    </text>
                  </>
                )
              })() : (() => {
                const I = Math.abs(netSol.branchCurrents.A1 ?? 0)
                const I2 = Math.abs(netSol.branchCurrents.R2 ?? 0)
                const I3 = Math.abs(netSol.branchCurrents.R3 ?? 0)
                return (
                  <>
                    <path d="M 55 150 L 55 38 L 300 38 L 300 150 Z" fill="none" stroke="#4f46e5" strokeWidth="2.5" />
                    <line x1="215" y1="38" x2="215" y2="150" stroke="#4f46e5" strokeWidth="2.5" />
                    <rect x="33" y="75" width="44" height="36" rx="6" fill="#fff" stroke="#0f172a" strokeWidth="2" />
                    <text x="55" y="97" textAnchor="middle" fontSize="11" fontWeight="700" fill="#0f172a">{fmtN(netComps.find((c) => c.id === 'V1')?.value ?? 12)}V</text>
                    <circle cx="105" cy="38" r="15" fill="#fff" stroke="#2563eb" strokeWidth="2.2" />
                    <text x="105" y="42" textAnchor="middle" fontSize="11" fontWeight="800" fill="#2563eb">A</text>
                    <rect x="140" y="22" width="54" height="32" rx="6" fill="#fff" stroke="#0f172a" strokeWidth="2.2" />
                    <text x="167" y="42" textAnchor="middle" fontSize="11" fontWeight="700" fill="#0f172a">R1={fmtN(netComps.find((c) => c.id === 'R1')?.value ?? 2)}Ω</text>
                    <rect x="188" y="78" width="54" height="32" rx="6" fill="#fff" stroke="#0f172a" strokeWidth="2.2" />
                    <text x="215" y="98" textAnchor="middle" fontSize="11" fontWeight="700" fill="#0f172a">R2={fmtN(netComps.find((c) => c.id === 'R2')?.value ?? 6)}Ω</text>
                    <rect x="273" y="78" width="54" height="32" rx="6" fill="#fff" stroke="#0f172a" strokeWidth="2.2" />
                    <text x="300" y="98" textAnchor="middle" fontSize="11" fontWeight="700" fill="#0f172a">R3={fmtN(netComps.find((c) => c.id === 'R3')?.value ?? 3)}Ω</text>
                    <text x="180" y="176" textAnchor="middle" fontSize="11.5" fontWeight="700" fill="#0f172a">
                      Req = {fmtN(netSol.equivalentResistance ?? 0)} Ω · A1 = {fmtN(I)} A · I2 = {fmtN(I2)} A · I3 = {fmtN(I3)} A
                    </text>
                  </>
                )
              })()}
            </svg>
          </div>
          <div className="circuit-inputs">
            <label>Voltage (V)<input type="number" min="0.5" step="1" value={netComps.find((c) => c.id === 'V1')?.value ?? 12} onChange={(e) => setCompVal('V1', e.target.value)} /></label>
            <label>R1 (Ω)<input type="number" min="0.5" step="1" value={netComps.find((c) => c.id === 'R1')?.value ?? 4} onChange={(e) => setCompVal('R1', e.target.value)} /></label>
            {netPresetId === 'bulb_meter'
              ? <label>Bulb (Ω)<input type="number" min="0.5" step="1" value={netComps.find((c) => c.id === 'B1')?.value ?? 2} onChange={(e) => setCompVal('B1', e.target.value)} /></label>
              : <label>R2 (Ω)<input type="number" min="0.5" step="1" value={netComps.find((c) => c.id === 'R2')?.value ?? 6} onChange={(e) => setCompVal('R2', e.target.value)} /></label>}
            {netPresetId === 'mixed_sp' && <label>R3 (Ω)<input type="number" min="0.5" step="1" value={netComps.find((c) => c.id === 'R3')?.value ?? 3} onChange={(e) => setCompVal('R3', e.target.value)} /></label>}
          </div>
          <div className="circuit-readout">
            <div className="circuit-kpis">
              <span><b>MNA Kirchhoff Solver</b></span>
              <span><b>I<sub>total</sub></b> = {fmtN(netSol.totalCurrent)} A</span>
              <span><b>R<sub>eq</sub></b> = {netSol.equivalentResistance ? `${fmtN(netSol.equivalentResistance)} Ω` : '∞ (open)'}</span>
            </div>
            <div className="circuit-formula">{NET_PRESETS.find((x) => x.id === netPresetId)?.description}</div>
          </div>
          <div className="viz-chips">
            {netPresetId === 'bulb_meter' && <button className="chip sm" onClick={() => toggleSwitch('S1')}>{(netComps.find((c) => c.id === 'S1')?.closed ?? true) ? 'Open Switch (Turn Bulb Off)' : 'Close Switch (Turn Bulb On)'}</button>}
            {onStampCircuit && netSol.valid && (
              <button className="chip sm on" onClick={() => {
                const label = NET_PRESETS.find((x) => x.id === netPresetId)?.label ?? 'Circuit'
                const v = netComps.find((c) => c.id === 'V1')?.value ?? 12
                const lines = netPresetId === 'bulb_meter'
                  ? [
                      `V = ${fmtN(v)} V, Switch = ${(netComps.find((c) => c.id === 'S1')?.closed ?? true) ? 'ON' : 'OFF'}`,
                      `R_eq = ${netSol.equivalentResistance ? `${fmtN(netSol.equivalentResistance)} Ω` : '∞ (open)'}`,
                      `Ammeter A1 = ${fmtN(Math.abs(netSol.branchCurrents.A1 ?? 0))} A`,
                      `Voltmeter (Bulb) = ${fmtN(Math.abs(netSol.componentVoltages.B1 ?? 0))} V, Power = ${fmtN(netSol.bulbPower.B1 ?? 0)} W`,
                    ]
                  : [
                      `V = ${fmtN(v)} V, R1 = ${fmtN(netComps.find((c) => c.id === 'R1')?.value ?? 2)} Ω, R2 = ${fmtN(netComps.find((c) => c.id === 'R2')?.value ?? 6)} Ω, R3 = ${fmtN(netComps.find((c) => c.id === 'R3')?.value ?? 3)} Ω`,
                      `R_parallel = (R2 * R3) / (R2 + R3), R_eq = ${fmtN(netSol.equivalentResistance ?? 0)} Ω`,
                      `Ammeter A1 (Total I) = ${fmtN(netSol.totalCurrent)} A`,
                      `I2 = ${fmtN(Math.abs(netSol.branchCurrents.R2 ?? 0))} A, I3 = ${fmtN(Math.abs(netSol.branchCurrents.R3 ?? 0))} A`,
                    ]
                onStampCircuit(label, lines)
              }}>✍ Draw Calculation on Page</button>
            )}
            <button className="chip sm" onClick={() => onAskTutor(`Explain this ${netPresetId === 'bulb_meter' ? '12V circuit with switch, ammeter, 4Ω resistor, 2Ω bulb, and parallel voltmeter' : '12V mixed series-parallel circuit (2Ω in series with 6Ω || 3Ω)'}. What happens to the ammeter and branch currents?`)}>Explain This Circuit</button>
          </div>
        </>
      ) : (
      <>

      <div className="circuit-svg-wrap">
        <svg viewBox="0 0 360 195" className="circuit-svg" aria-label={`${mode} circuit diagram`}>
          {mode === 'series' ? (
            <>
              {/* Main loop */}
              <path
                d="M 60 150 L 60 40 L 300 40 L 300 150 Z"
                fill="none"
                stroke={hi('path')}
                strokeWidth={highlight === 'path' ? 3.5 : 2.5}
              />
              {res.valid && (
                <path
                  d="M 60 40 L 300 40 L 300 150 L 60 150 Z"
                  fill="none"
                  stroke="#f59e0b"
                  strokeWidth="2.5"
                  strokeDasharray="7 9"
                  style={{ animation: `novaFlow ${dashSpeed}s linear infinite` }}
                />
              )}
              {/* Battery */}
              <g onClick={() => setHighlight('battery')} style={{ cursor: 'pointer' }}>
                <rect x="34" y="76" width="52" height="38" rx="6" fill="#fff" stroke={highlight === 'battery' ? '#4f46e5' : '#cbd5e1'} strokeWidth="2" />
                <line x1="48" y1="88" x2="72" y2="88" stroke="#0f172a" strokeWidth="3" />
                <line x1="54" y1="100" x2="66" y2="100" stroke="#0f172a" strokeWidth="2" />
                <text x="60" y="130" textAnchor="middle" fontSize="11" fontWeight="700" fill="#0f172a">{res.valid ? `${fmtN(res.voltage)}V` : 'V'}</text>
              </g>
              {/* R1 */}
              <g onClick={() => setHighlight('r1')} style={{ cursor: 'pointer' }}>
                <rect x="115" y="24" width="66" height="32" rx="6" fill={highlight === 'r1' ? '#eef2ff' : '#fff'} stroke={highlight === 'r1' ? '#4f46e5' : '#0f172a'} strokeWidth="2.5" />
                <text x="148" y="44" textAnchor="middle" fontSize="11" fontWeight="700" fill="#0f172a">R1 = {rawR1}Ω</text>
                {res.valid && <text x="148" y="16" textAnchor="middle" fontSize="10" fill="#4f46e5">V1 = {fmtN(res.v1)}V</text>}
              </g>
              {/* R2 */}
              <g onClick={() => setHighlight('r2')} style={{ cursor: 'pointer' }}>
                <rect x="208" y="24" width="66" height="32" rx="6" fill={highlight === 'r2' ? '#eef2ff' : '#fff'} stroke={highlight === 'r2' ? '#4f46e5' : '#0f172a'} strokeWidth="2.5" />
                <text x="241" y="44" textAnchor="middle" fontSize="11" fontWeight="700" fill="#0f172a">R2 = {rawR2}Ω</text>
                {res.valid && <text x="241" y="16" textAnchor="middle" fontSize="10" fill="#4f46e5">V2 = {fmtN(res.v2)}V</text>}
              </g>
              {res.valid && (
                <text x="180" y="176" textAnchor="middle" fontSize="12" fontWeight="700" fill="#0f172a">
                  I = {fmtN(res.iTotal)} A (same through R1 and R2)
                </text>
              )}
            </>
          ) : (
            <>
              {/* Parallel branches */}
              <path d="M 60 155 L 60 35 L 285 35 L 285 155 Z" fill="none" stroke={hi('path')} strokeWidth="2.5" />
              <line x1="175" y1="35" x2="175" y2="155" stroke={hi('path')} strokeWidth="2.5" />
              {res.valid && (
                <>
                  <path d="M 60 35 L 175 35 L 175 155 L 60 155 Z" fill="none" stroke="#f59e0b" strokeWidth="2.5" strokeDasharray="6 9" style={{ animation: `novaFlow ${dashSpeed}s linear infinite` }} />
                  <path d="M 175 35 L 285 35 L 285 155 L 175 155" fill="none" stroke="#06b6d4" strokeWidth="2.5" strokeDasharray="6 9" style={{ animation: `novaFlow ${Math.max(0.45, dashSpeed * 1.15)}s linear infinite` }} />
                </>
              )}
              {/* Battery */}
              <g onClick={() => setHighlight('battery')} style={{ cursor: 'pointer' }}>
                <rect x="34" y="76" width="52" height="38" rx="6" fill="#fff" stroke={highlight === 'battery' ? '#4f46e5' : '#cbd5e1'} strokeWidth="2" />
                <line x1="48" y1="88" x2="72" y2="88" stroke="#0f172a" strokeWidth="3" />
                <line x1="54" y1="100" x2="66" y2="100" stroke="#0f172a" strokeWidth="2" />
                <text x="60" y="130" textAnchor="middle" fontSize="11" fontWeight="700" fill="#0f172a">{res.valid ? `${fmtN(res.voltage)}V` : 'V'}</text>
              </g>
              {/* R1 branch */}
              <g onClick={() => setHighlight('r1')} style={{ cursor: 'pointer' }}>
                <rect x="139" y="78" width="72" height="34" rx="6" fill={highlight === 'r1' ? '#eef2ff' : '#fff'} stroke={highlight === 'r1' ? '#4f46e5' : '#0f172a'} strokeWidth="2.5" />
                <text x="175" y="99" textAnchor="middle" fontSize="11" fontWeight="700" fill="#0f172a">R1 = {rawR1}Ω</text>
                {res.valid && <text x="175" y="128" textAnchor="middle" fontSize="10" fontWeight="700" fill="#d97706">I1 = {fmtN(res.i1)} A</text>}
              </g>
              {/* R2 branch */}
              <g onClick={() => setHighlight('r2')} style={{ cursor: 'pointer' }}>
                <rect x="249" y="78" width="72" height="34" rx="6" fill={highlight === 'r2' ? '#eef2ff' : '#fff'} stroke={highlight === 'r2' ? '#4f46e5' : '#0f172a'} strokeWidth="2.5" />
                <text x="285" y="99" textAnchor="middle" fontSize="11" fontWeight="700" fill="#0f172a">R2 = {rawR2}Ω</text>
                {res.valid && <text x="285" y="128" textAnchor="middle" fontSize="10" fontWeight="700" fill="#0891b2">I2 = {fmtN(res.i2)} A</text>}
              </g>
              {res.valid && (
                <text x="180" y="178" textAnchor="middle" fontSize="12" fontWeight="700" fill="#0f172a">
                  I = I1 + I2 = {fmtN(res.iTotal)} A · V across both = {fmtN(res.voltage)} V
                </text>
              )}
            </>
          )}
        </svg>
      </div>

      <div className="circuit-inputs">
        <label>Voltage (V)<input type="number" min="0.1" step="1" value={rawV} onChange={(e) => setNum('v', e.target.value)} aria-label="Voltage in volts" /></label>
        <label>R1 (Ω)<input type="number" min="0.1" step="1" value={rawR1} onChange={(e) => setNum('r1', e.target.value)} aria-label="Resistor R1 in ohms" /></label>
        <label>R2 (Ω)<input type="number" min="0.1" step="1" value={rawR2} onChange={(e) => setNum('r2', e.target.value)} aria-label="Resistor R2 in ohms" /></label>
      </div>

      {!res.valid ? (
        <div className="circuit-error" role="alert">{res.error}</div>
      ) : (
        <div className="circuit-readout" data-testid="circuit-readout">
          <div className="circuit-kpis">
            <span><b>R<sub>eq</sub></b> = {fmtN(res.rTotal)} Ω</span>
            <span><b>I<sub>total</sub></b> = {fmtN(res.iTotal)} A</span>
            {mode === 'parallel' ? (
              <>
                <span><b>I₁</b> = {fmtN(res.i1)} A</span>
                <span><b>I₂</b> = {fmtN(res.i2)} A</span>
              </>
            ) : (
              <>
                <span><b>V₁</b> = {fmtN(res.v1)} V</span>
                <span><b>V₂</b> = {fmtN(res.v2)} V</span>
              </>
            )}
          </div>
          <div className="circuit-formula">{res.formula}</div>
        </div>
      )}

      <div className="viz-chips" role="group" aria-label="Circuit tutor actions">
        {onStampCircuit && res.valid && (
          <button className="chip sm on" onClick={() => {
            const lines = mode === 'series'
              ? [
                  `Series: V = ${fmtN(res.voltage)} V, R1 = ${fmtN(res.r1)} Ω, R2 = ${fmtN(res.r2)} Ω`,
                  `R_eq = R1 + R2 = ${fmtN(res.rTotal)} Ω`,
                  `I = V / R_eq = ${fmtN(res.iTotal)} A (same everywhere)`,
                  `V1 = ${fmtN(res.v1)} V, V2 = ${fmtN(res.v2)} V`,
                ]
              : [
                  `Parallel: V = ${fmtN(res.voltage)} V, R1 = ${fmtN(res.r1)} Ω, R2 = ${fmtN(res.r2)} Ω`,
                  `1/R_eq = 1/${fmtN(res.r1)} + 1/${fmtN(res.r2)} -> R_eq = ${fmtN(res.rTotal)} Ω`,
                  `I1 = ${fmtN(res.i1)} A, I2 = ${fmtN(res.i2)} A`,
                  `I_total = I1 + I2 = ${fmtN(res.iTotal)} A`,
                ]
            onStampCircuit(`${mode === 'series' ? 'Series' : 'Parallel'} Circuit`, lines)
          }}>✍ Draw Calculation on Page</button>
        )}
        <button className="chip sm" onClick={() => onAskTutor(`Explain this ${mode} circuit with V=${rawV}V, R1=${rawR1}Ω, R2=${rawR2}Ω (Req=${fmtN(res.rTotal)}Ω, I=${fmtN(res.iTotal)}A).`)}>Explain This Circuit</button>
        <button className="chip sm" onClick={() => onAskTutor(`In a ${mode} circuit with V=${rawV}V, R1=${rawR1}Ω, R2=${rawR2}Ω, why ${mode === 'series' ? 'does the same current flow through both resistors while voltage splits' : 'does total resistance drop below the smallest resistor while current splits'}?`)}>Why Does This Happen?</button>
        <button className="chip sm" onClick={() => onAskTutor(`Show the step-by-step calculation for this ${mode} circuit: V=${rawV}V, R1=${rawR1}Ω, R2=${rawR2}Ω.`)}>Show Calculation</button>
        <button className="chip sm" onClick={() => onAskTutor(`Explain this ${mode} circuit (V=${rawV}V, R1=${rawR1}Ω, R2=${rawR2}Ω) much simpler using an everyday water-pipe analogy.`)}>Explain Simpler</button>
        <button className="chip sm" onClick={() => onAskTutor(`I have a question about my ${mode} circuit (V=${rawV}V, R1=${rawR1}Ω, R2=${rawR2}Ω): `)}>Ask NOVA</button>
      </div>
      </>
      )}
    </div>
  )
}
