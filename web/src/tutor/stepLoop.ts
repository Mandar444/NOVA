// Synchronized step-by-step teaching + audio loop helpers.
// Writes ONE step to the canvas -> speaks ONLY that step's explanation -> pauses for student check-in.

export interface StepItem {
  index: number
  line: string
  explain: string
  simpler: string
  checkIn?: string
  note?: string
  ink?: 'black' | 'blue' | 'red'
  move?: { find: string; becomes: string } | null
}

export interface StepSessionState {
  id: string
  pageId: string
  regionId: string
  sourceHash: string
  title: string
  problemText: string
  steps: StepItem[]
  current: number // 0-based index of the last step written to canvas (starts at 0 once step 1 writes)
  paused: boolean
  done: boolean
  simplerShown: Record<number, number>
  lastSpoken: string
  batchIds: string[]
}

/** Generate a short, specific check-in question for key steps so the student actively thinks before continuing. */
export function buildCheckIn(line: string, note: string, stepIndex: number, total: number): string | undefined {
  if (stepIndex >= total - 1) return undefined // final step has no "next step" prompt
  const combined = `${line} ${note}`.toLowerCase()
  const divM = note.match(/divide(?:d)?\s+(?:both\s+sides\s+)?by\s+([^\s.,;]+)/i)
  if (divM) return `Why did we divide by ${divM[1]} here? Think for a second, or tap Continue.`
  const subM = note.match(/subtract(?:ed)?\s+([^\s.,;]+)/i)
  if (subM) return `Why did we subtract ${subM[1]} from both sides? Try the next step or tap Continue.`
  const addM = note.match(/add(?:ed)?\s+([^\s.,;]+)/i)
  if (addM) return `Notice why adding ${addM[1]} helps keep both sides balanced. Ready for the next step?`
  if (/factor/i.test(combined)) return 'Can you see which factors multiply back to the original expression? Tap Continue when ready.'
  if (/substitut|plug/i.test(combined)) return 'Try plugging the number in yourself — does it match? Tap Continue to check.'
  if (/integrat|antiderivative/i.test(combined)) return 'Quick check: if you differentiate this expression, do you get the original back?'
  if (/derivative|differentiat/i.test(combined)) return 'Which differentiation rule gave us this line? Tap Continue when ready.'
  if (/limit|l'h[oô]pital/i.test(combined)) return 'Why can we not just plug the limit value straight in yet? Tap Continue to see.'
  if (stepIndex === 0 && total >= 3) return 'Try writing the next step on the page, or tap Continue.'
  return undefined
}

/** Generate a genuinely DIFFERENT beginner-friendly explanation when the student taps "Explain Simpler". */
export function buildSimplerExplain(step: StepItem, prevLine?: string, attempt = 0): string {
  const line = step.line.trim()
  const note = (step.note ?? '').trim()
  const divM = note.match(/divide(?:d)?\s+(?:both\s+sides\s+)?by\s+([^\s.,;]+)/i)
  if (divM) {
    return attempt % 2 === 0
      ? `Think of it like sharing fairly: whatever is multiplied in front of the unknown gets undone by splitting both sides into ${divM[1]} equal parts. That leaves us with ${line}.`
      : `Quick rule: multiplication and division are opposites. Since we had ${prevLine ?? 'a multiple'}, dividing both sides by ${divM[1]} cancels it cleanly, giving ${line}.`
  }
  const subM = note.match(/subtract(?:ed)?\s+([^\s.,;]+)/i)
  if (subM) {
    return attempt % 2 === 0
      ? `Picture a balance scale. Taking ${subM[1]} off the left side keeps the scale level only if we take ${subM[1]} off the right side too — which gives ${line}.`
      : `To get the unknown alone, undo adding ${subM[1]} by removing ${subM[1]} from both sides: ${line}.`
  }
  if (/factor/i.test(note) || /factor/i.test(line)) {
    return `Factoring is just un-multiplying: we rewrite the expression as neat brackets that give back ${prevLine ?? 'the line above'} when you expand them.`
  }
  if (/substitut|plug/i.test(note)) {
    return `Replace the variable letter directly with the given number, then do normal arithmetic step by step to reach ${line}.`
  }
  if (note && attempt % 2 === 0) {
    return `In everyday words: start from ${prevLine ?? 'the question'}, apply one small move (${note}), and you arrive directly at ${line}.`
  }
  return attempt % 2 === 0
    ? `Break it down simply: keep both sides balanced and focus only on getting from ${prevLine ?? 'the previous line'} to ${line} — ignore everything after this step for now.`
    : `Look just at what changed between ${prevLine ?? 'the start'} and ${line}. One operation simplified the expression without changing its value.`
}

/** Convert a multi-line solution into ordered synchronized StepItems (1 line -> 1 explanation -> optional check-in). */
export function buildStepItems(
  lines: string[],
  notes?: string[],
  inks?: ('black' | 'blue' | 'red')[],
  moves?: ({ find: string; becomes: string } | null)[],
  fullExplanation?: string,
): StepItem[] {
  const cleanLines = lines.map((l) => l.trim()).filter(Boolean)
  const sentSplit = (fullExplanation ?? '')
    .replace(/\n+/g, ' ')
    .split(/(?<=[.!?])\s+(?=\S)/)
    .map((s) => s.trim())
    .filter(Boolean)
  return cleanLines.map((line, i) => {
    const note = notes?.[i]?.trim() || ''
    const isFinal = i === cleanLines.length - 1
    let explain: string
    if (note && note !== 'answer') {
      explain = isFinal
        ? `Final step: ${note}. So we get ${line}.`
        : `Step ${i + 1}: ${note}. That gives ${line}.`
    } else if (isFinal) {
      explain = `That brings us to the final result: ${line}.`
    } else if (sentSplit[i] && sentSplit.length >= cleanLines.length && sentSplit[i].length < 180) {
      explain = sentSplit[i]
    } else {
      explain = `Step ${i + 1}: ${line}.`
    }
    const prevLine = i > 0 ? cleanLines[i - 1] : undefined
    const checkIn = buildCheckIn(line, note, i, cleanLines.length)
    const item: StepItem = {
      index: i,
      line,
      explain,
      simpler: '',
      checkIn,
      note: note || undefined,
      ink: inks?.[i],
      move: moves?.[i] ?? null,
    }
    item.simpler = buildSimplerExplain(item, prevLine, 0)
    return item
  })
}
