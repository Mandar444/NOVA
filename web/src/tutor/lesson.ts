// Live lessons: "Teach me <topic>" starts one; everything said while it runs continues it; an explicit new topic starts
// another; "end the lesson" ends it. The lesson lives on the page (saved), so a reopened notebook can continue it.

export interface Lesson { id: string; topic: string; startedAt: number }

const START = /^\s*(?:please\s+|can you\s+|could you\s+|nova,?\s+)*(?:teach\s+me|give\s+me\s+a\s+lesson\s+on|start\s+a\s+lesson\s+on|lesson\s+on|i\s+want\s+to\s+learn|help\s+me\s+learn)\s+(?:about\s+|how\s+to\s+do\s+|the\s+)?(.+?)\s*[?.!]*\s*$/i
const END = /^\s*(?:please\s+)?(?:end|stop|finish|close)\s+(?:the\s+|this\s+)?lesson\b/i

/** A new lesson's topic when the student asks to be taught something, else null. */
export function lessonTopic(text: string): string | null {
  const m = START.exec(text)
  if (!m) return null
  const topic = m[1].replace(/\s+/g, ' ').trim()
  return topic.length >= 2 && topic.length <= 120 ? topic : null
}

export const endsLesson = (text: string) => END.test(text)

export const lessonKey = (l: Pick<Lesson, 'id'>) => `lesson:${l.id}`

const storeKey = (pageId: string) => `nova.lesson.${pageId}`
export function loadLesson(pageId: string): Lesson | null {
  try {
    const v = JSON.parse(localStorage.getItem(storeKey(pageId)) || 'null')
    return v && typeof v.id === 'string' && typeof v.topic === 'string' ? v : null
  } catch {
    return null
  }
}
export function saveLesson(pageId: string, l: Lesson | null) {
  try {
    if (l) localStorage.setItem(storeKey(pageId), JSON.stringify(l))
    else localStorage.removeItem(storeKey(pageId))
  } catch { /* private mode: this visit only */ }
}
