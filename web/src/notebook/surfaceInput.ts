/** Keep native editing/UI separate from the notebook's custom pointer gestures. */
export function surfaceTarget(target: EventTarget | null): 'surface' | 'tap-or-draw' | 'native' {
  const el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null
  if (!el) return 'surface'
  if (el.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [data-native-input]')) return 'native'
  const control = el.closest('button, a, summary, label, [role="button"]')
  if (!control) return 'surface'
  return control.closest('[data-pass-ink]') ? 'tap-or-draw' : 'native'
}
