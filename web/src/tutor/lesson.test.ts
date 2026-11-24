import { describe, expect, it } from 'vitest'
import { endsLesson, lessonTopic } from './lesson'

describe('lesson routing', () => {
  it('starts a lesson for any topic, not a fixed list', () => {
    expect(lessonTopic('Teach me differentiation')).toBe('differentiation')
    expect(lessonTopic('teach me about probability trees?')).toBe('probability trees')
    expect(lessonTopic('Can you teach me how to do long division')).toBe('long division')
    expect(lessonTopic('I want to learn the quadratic formula')).toBe('quadratic formula')
    expect(lessonTopic('Lesson on vectors in 3D.')).toBe('vectors in 3D')
  })
  it('ordinary answers and questions continue the current lesson', () => {
    for (const q of ["I don't get it", 'Is it 4?', 'why?', 'Explain why the area grows', 'The answer is 8/3']) expect(lessonTopic(q), q).toBeNull()
  })
  it('ends only on an explicit request', () => {
    expect(endsLesson('End the lesson')).toBe(true)
    expect(endsLesson('stop lesson please')).toBe(true)
    expect(endsLesson('the end of the curve')).toBe(false)
  })
})

import { quietNeeded } from '../ui/AskPopover'
describe('turn ending', () => {
  it('waits longer when the sentence sounds unfinished', () => {
    expect(quietNeeded('I think it is the')).toBeGreaterThan(quietNeeded('I think it is the speed'))
    expect(quietNeeded('because')).toBe(3600)
    expect(quietNeeded('is the answer eight thirds?')).toBe(1800)
  })
})
