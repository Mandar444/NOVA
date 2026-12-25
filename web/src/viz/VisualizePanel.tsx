// Visualize drawer/modal combining Engineering 3D (OrthographicCamera), Electrical Circuits, and 3D Math Surfaces.
// Heavy Three.js code is lazy-loaded via React.lazy so initial bundle load stays fast.

import { Suspense, lazy, useState } from 'react'
import { CircuitLab } from './CircuitLab'
import {
  ENG_PROJECTIONS,
  ENG_SHAPES,
  MATH_SURFACES,
  type CircuitMode,
  type EngProjection,
  type EngShape,
  type MathSurfaceId,
  type VisualizationType,
  type VizConfig,
} from './vizConfig'

const LazyEngine3D = lazy(() => import('./Engine3DCanvas'))

interface Props {
  initial?: VizConfig | null
  onClose: () => void
  onAskTutor: (prompt: string) => void
  onStampSixViews?: (shape: EngShape, customContour?: [number, number][], customDepth?: number) => void
  onStampCircuit?: (summary: string, lines: string[]) => void
}

export function VisualizePanel({ initial, onClose, onAskTutor, onStampSixViews, onStampCircuit }: Props) {
  const [tab, setTab] = useState<VisualizationType>(initial?.visualizationType ?? 'engineering_3d')
  const [shape, setShape] = useState<EngShape>(initial?.visualizationType === 'engineering_3d' ? initial.shape : 'l_block')
  const [customContour] = useState<[number, number][] | undefined>(initial?.visualizationType === 'engineering_3d' ? initial.customContour : undefined)
  const [customDepth, setCustomDepth] = useState<number>(initial?.visualizationType === 'engineering_3d' ? (initial.customDepth ?? 36) : 36)
  const [projection, setProjection] = useState<EngProjection>(initial?.visualizationType === 'engineering_3d' ? initial.projection : 'isometric')
  const [showEdges, setShowEdges] = useState(initial?.visualizationType === 'engineering_3d' ? (initial.showEdges ?? true) : true)
  const [showDims, setShowDims] = useState(initial?.visualizationType === 'engineering_3d' ? (initial.showDims ?? true) : true)
  const [surface, setSurface] = useState<MathSurfaceId>(initial?.visualizationType === 'math_3d' ? initial.functionId : 'paraboloid')
  const [showAxes, setShowAxes] = useState(initial?.visualizationType === 'math_3d' ? (initial.showAxes ?? true) : true)
  const [circuit, setCircuit] = useState<{ mode: CircuitMode; voltage: number; r1: number; r2: number }>(
    initial?.visualizationType === 'electrical_circuit'
      ? { mode: initial.mode, voltage: initial.voltage, r1: initial.r1, r2: initial.r2 }
      : { mode: 'series', voltage: 12, r1: 4, r2: 2 },
  )
  const [resetTick, setResetTick] = useState(0)

  const curShape = ENG_SHAPES.find((s) => s.id === shape) ?? ENG_SHAPES[0]
  const curSurface = MATH_SURFACES.find((s) => s.id === surface) ?? MATH_SURFACES[0]

  return (
    <aside className="viz-panel" data-testid="viz-panel" role="dialog" aria-label="Interactive Visualizer" onPointerDown={(e) => e.stopPropagation()}>
      <header className="viz-head">
        <b>Visualize</b>
        <div className="ask-seg viz-tabs" role="tablist" aria-label="Visualization mode">
          <button role="tab" aria-selected={tab === 'engineering_3d'} className={tab === 'engineering_3d' ? 'on' : ''} onClick={() => setTab('engineering_3d')}>Engineering 3D</button>
          <button role="tab" aria-selected={tab === 'electrical_circuit'} className={tab === 'electrical_circuit' ? 'on' : ''} onClick={() => setTab('electrical_circuit')}>Electrical Circuits</button>
          <button role="tab" aria-selected={tab === 'math_3d'} className={tab === 'math_3d' ? 'on' : ''} onClick={() => setTab('math_3d')}>3D Mathematics</button>
        </div>
        <button className="ask-close" aria-label="Close Visualizer" onClick={onClose}>✕</button>
      </header>

      <div className="viz-body">
        {tab === 'engineering_3d' && (
          <>
            <div className="viz-row">
              <div className="viz-pills" role="group" aria-label="Shape selector">
                {customContour && (
                  <button className={`chip sm ${shape === 'custom' ? 'on' : ''}`} onClick={() => setShape('custom')}>My Sketch</button>
                )}
                {ENG_SHAPES.map((s) => (
                  <button key={s.id} className={`chip sm ${shape === s.id ? 'on' : ''}`} onClick={() => setShape(s.id)}>{s.label}</button>
                ))}
              </div>
            </div>
            <Suspense fallback={<div className="viz-loading">Loading 3D engine…</div>}>
              <LazyEngine3D
                mode="engineering_3d"
                shape={shape}
                projection={projection}
                showEdges={showEdges}
                showDims={showDims}
                customContour={customContour}
                customDepth={customDepth}
                resetTick={resetTick}
              />
            </Suspense>
            <div className="viz-row">
              <div className="viz-pills" role="group" aria-label="Projection view">
                {ENG_PROJECTIONS.map((p) => (
                  <button key={p.id} className={`chip sm ${projection === p.id ? 'on' : ''}`} onClick={() => setProjection(p.id)}>{p.label}</button>
                ))}
              </div>
            </div>
            <div className="viz-row viz-toggles">
              <label><input type="checkbox" checked={showEdges} onChange={(e) => setShowEdges(e.target.checked)} /> Visible edges</label>
              <label><input type="checkbox" checked={showDims} onChange={(e) => setShowDims(e.target.checked)} /> Dimensions</label>
              <button className="chip sm" onClick={() => { setProjection('isometric'); setResetTick((t) => t + 1) }}>Reset Camera</button>
              {onStampSixViews && (
                <button className="chip sm on" data-testid="stamp-six-views" onClick={() => onStampSixViews(shape, shape === 'custom' ? customContour : undefined, customDepth)}>✍ Draw 6 Views on Page</button>
              )}
            </div>
            {shape === 'custom' && customContour && (
              <div className="viz-row viz-toggles">
                <label style={{ flex: 1 }}>Extrude depth: <b>{customDepth} mm</b>
                  <input type="range" min="10" max="72" value={customDepth} onChange={(e) => setCustomDepth(Number(e.target.value))} style={{ width: 150, marginLeft: 8 }} />
                </label>
              </div>
            )}
            <div className="viz-caption">{shape === 'custom' ? `Your Sketch — constant-depth prism extrusion (Depth = ${customDepth} mm; unseen slopes/cuts need a preset block)` : curShape.summary} · OrthographicCamera · Active view: <b>{projection}</b></div>
            <div className="viz-chips" role="group" aria-label="Engineering 3D tutor actions">
              <button className="chip sm" onClick={() => { setProjection('front'); onAskTutor(`Viewing the Front View (orthographic) of ${curShape.label}. Explain what edges and surfaces are visible in this projection.`) }}>Show Front View</button>
              <button className="chip sm" onClick={() => { setProjection('top'); onAskTutor(`Viewing the Top View (orthographic) of ${curShape.label}. Explain what edges and surfaces are visible in this projection.`) }}>Show Top View</button>
              <button className="chip sm" onClick={() => { setProjection('side'); onAskTutor(`Viewing the Right-Side View (orthographic) of ${curShape.label}. Explain what edges and surfaces are visible in this projection.`) }}>Show Side View</button>
              <button className="chip sm" onClick={() => onAskTutor(`Explain orthographic projections for ${curShape.label} (currently ${projection} view) simply, as if I am seeing engineering drawing for the first time.`)}>Explain Simpler</button>
              <button className="chip sm" onClick={() => onAskTutor(`About ${curShape.label} (${projection} view): `)}>Ask NOVA</button>
            </div>
          </>
        )}

        {tab === 'math_3d' && (
          <>
            <div className="viz-row">
              <div className="viz-pills" role="group" aria-label="Math surface selector">
                {MATH_SURFACES.map((m) => (
                  <button key={m.id} className={`chip sm ${surface === m.id ? 'on' : ''}`} onClick={() => setSurface(m.id)}>{m.equation}</button>
                ))}
              </div>
            </div>
            <Suspense fallback={<div className="viz-loading">Loading 3D surface…</div>}>
              <LazyEngine3D
                mode="math_3d"
                functionId={surface}
                showAxes={showAxes}
                resetTick={resetTick}
              />
            </Suspense>
            <div className="viz-row viz-toggles">
              <label><input type="checkbox" checked={showAxes} onChange={(e) => setShowAxes(e.target.checked)} /> Axes (X, Y, Z)</label>
              <button className="chip sm" onClick={() => setResetTick((t) => t + 1)}>Reset Camera</button>
            </div>
            <div className="viz-caption"><b>{curSurface.label}</b> ({curSurface.equation}) — {curSurface.desc}</div>
            <div className="viz-chips" role="group" aria-label="3D math tutor actions">
              <button className="chip sm" onClick={() => onAskTutor(`Explain the 3D surface ${curSurface.equation} (${curSurface.label}), its shape, and what happens when x or y increases.`)}>Explain Surface</button>
              <button className="chip sm" onClick={() => onAskTutor(`Explain ${curSurface.equation} simply using a real-world object analogy.`)}>Explain Simpler</button>
              <button className="chip sm" onClick={() => onAskTutor(`About the 3D surface ${curSurface.equation}: `)}>Ask NOVA</button>
            </div>
          </>
        )}

        {tab === 'electrical_circuit' && (
          <CircuitLab
            mode={circuit.mode}
            voltage={circuit.voltage}
            r1={circuit.r1}
            r2={circuit.r2}
            onChange={setCircuit}
            onAskTutor={onAskTutor}
            onStampCircuit={onStampCircuit}
          />
        )}
      </div>
    </aside>
  )
}
