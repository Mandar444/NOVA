// Guard behavior only: controlled classifier scores, real grouping/parser. Not handwriting accuracy evidence.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readLine } from '../public/reader/nova-reader-v3g.mjs'

const classes = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '+', '-', '×', '÷', '/', 'x', '=', '(', ')', '.', ',', '?', 'unk']
function run(labels, answers = {}) {
  let at = 0
  const model = { classes, meta: {}, forward() { const probs = classes.map((c) => c === labels[at] ? 0.98 : 0.001); at++; return { probs } } }
  const strokes = labels.map((_, i) => [{ x: i * 50, y: 0 }, { x: i * 50 + 10, y: 40 }])
  return readLine(model, strokes, answers)
}

test('a confident x between two digits stays x and asks; it is never silently made multiplication', () => {
  const r = run(['2', 'x', '3'])
  assert.equal(r.literal, '2 x 3')
  assert.equal(r.status, 'clarify')
  assert.deepEqual(r.clarify[0].options, ['×', 'x'])
})
test('a multiplication choice is honored explicitly', () => {
  const r = run(['2', 'x', '3'], { labels: { 1: '×' } })
  assert.equal(r.literal, '2 × 3')
  assert.equal(r.result, '6')
})
test('an explicitly chosen variable remains literal even though the arithmetic parser cannot evaluate it', () => {
  const r = run(['2', '×', '3'], { labels: { 1: 'x' } })
  assert.equal(r.literal, '2 x 3')
  assert.equal(r.status, 'unsupported')
})
test('a slash before a negative operand remains a slash and asks instead of becoming 1', () => {
  const r = run(['9', '/', '-', '2', '3'])
  assert.equal(r.tokens[1].label, '/')
  assert.equal(r.status, 'clarify')
  assert.deepEqual(r.clarify[0].options, ['1', '/', 'something else'])
})
test('arithmetic without ambiguous crosses still evaluates', () => {
  const r = run(['3', '+', '2', '='])
  assert.equal(r.status, 'answer')
  assert.equal(r.result, '5')
})
