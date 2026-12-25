// NOVA local handwriting reader — Web Worker (keeps recognition off the drawing thread). The model loads ONCE per page.
// Messages in:  {type:'init'} · {type:'read', id, strokes:[[{x,y}]], answers}
// Messages out: {type:'ready', ms, model} · {type:'error', message} · {type:'result', id, ms, result}
// result = v3g readLine output + a RELIABILITY GATE deciding whether NOVA may handle the line locally (no cloud).
import { loadModel, readLine, groupStrokes, lineGeometry } from './nova-reader-v3g.mjs'

let model = null, loading = null, modelInfo = null
async function init() {
  if (model) return model
  loading ??= (async () => {
    const t0 = performance.now()
    const [meta, buf] = await Promise.all([fetch('./model/model.json').then((r) => { if (!r.ok) throw new Error('model.json ' + r.status); return r.json() }), fetch('./model/weights.bin').then((r) => { if (!r.ok) throw new Error('weights ' + r.status); return r.arrayBuffer() })])
    model = loadModel(meta, buf)
    modelInfo = { run: meta.run, candidate: meta.candidate?.name ?? null, temperature: meta.temperature ?? 1, thresholds: meta.thresholds, bytes: buf.byteLength }
    postMessage({ type: 'ready', ms: Math.round(performance.now() - t0), model: modelInfo })
    return model
  })().catch((e) => { loading = null; postMessage({ type: 'error', message: String(e && e.message || e) }); throw e })
  return loading
}

// Automatic local CNN handling: v5.1 (148k params, 35 classes, ECE=0.0039) handles BOTH plain arithmetic
// (evaluated locally in ~84 ms, ₹0) AND flat 1-line algebra symbols (x, y, a, b, c, d, e, n, s, t, (, ), /, ÷, π, √)
// at >= 0.92 confidence — skipping slow Vision OCR calls! Stacked fractions & 2D calculus (∫) still go to Vision OCR.
const LOCAL_ARITH = new Set(['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '+', '-', '×', '='])
const LOCAL_ALGEBRA_OK = new Set([...LOCAL_ARITH, '÷', '/', '(', ')', 'x', 'y', 'a', 'b', 'c', 'd', 'e', 'n', 's', 't', 'π', '√'])
const CONFIDENT = new Set(['answer', 'checked', 'expression', 'number', 'unfinished'])
function gate(r, strokes, meta) {
  const why = []
  const groups = groupStrokes(strokes, meta?.grouping)
  const { H, base } = lineGeometry(groups)
  const allArith = r.tokens.length > 0 && r.tokens.every((t) => LOCAL_ARITH.has(t.label))
  const allAlg = r.tokens.length > 0 && r.tokens.every((t) => LOCAL_ALGEBRA_OK.has(t.label))
  if (!allArith && !allAlg) why.push('contains symbol outside local CNN set')
  if (!r.literal || !r.literal.trim() || r.literal.includes('□')) why.push('incomplete or unknown symbol')
  if (allArith && !CONFIDENT.has(r.status)) why.push(`status ${r.status}`)
  if (r.clarify?.length) why.push('has questions')
  if (r.guards?.length) why.push('1-vs-/ guard')
  for (const t of r.tokens) {
    if (!LOCAL_ALGEBRA_OK.has(t.label)) { why.push(`symbol "${t.label}" not in local CNN set`); break }
    const effP = t.resolvedBy === 'context' ? (t.pCross ?? t.p) : t.p
    if (effP < 0.92) { why.push(`symbol "${t.label}" at ${effP.toFixed(2)} < 0.92`); break }
    if (/[0-9]/.test(t.label) && t.bbox.h < 0.5 * H) { why.push('a digit much smaller than the line (could be . or ,)'); break }
    if (/[0-9]/.test(t.label) && t.bbox.maxy < base - 0.55 * H) { why.push('a raised symbol (possible superscript)'); break }
    if (t.bbox.w > 1.6 * H || t.strokeIdx.length > 3) { why.push('a group that may be several symbols merged'); break }
  }
  return { reliable: why.length === 0, mode: allArith ? 'arith' : 'algebra', why }
}

onmessage = async (e) => {
  const m = e.data
  try {
    if (m.type === 'init') { await init(); return }
    if (m.type === 'read') {
      await init()
      const t0 = performance.now()
      const r = readLine(model, m.strokes, m.answers || {})
      const g = gate(r, m.strokes, model.meta)
      postMessage({ type: 'result', id: m.id, ms: +(performance.now() - t0).toFixed(1), model: modelInfo,
        result: { status: r.status, literal: r.literal, result: r.result ?? null, verdict: r.verdict ?? null, reason: r.reason, clarify: r.clarify, guards: r.guards ?? [],
          tokens: r.tokens.map((t) => ({ label: t.label, p: +t.p.toFixed(3), alternatives: t.alternatives.map((a) => ({ label: a.label, p: +a.p.toFixed(3) })), bbox: t.bbox, strokeIdx: t.strokeIdx })),
          reliable: g.reliable, gate: g.why } })
    }
  } catch (err) {
    postMessage({ type: 'result', id: m.id, error: String(err && err.message || err) })
  }
}
