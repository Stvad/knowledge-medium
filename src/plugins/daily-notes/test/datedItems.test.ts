// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { classifyDatedItem, tagSet, type DatedItem } from '../datedItems.ts'

const tags = {record: tagSet(['Log']), dateLine: tagSet(['i'])}
const kindOf = (content: string, over: Partial<DatedItem> = {}) => classifyDatedItem({
  content, parentContent: 'do a thing', isDue: false, isTextDate: true, isEvent: false, isPropertyValue: false,
  isPropertyLinked: false, byAgent: false, createdDay: null, hasNotes: false, ...over,
}, tags)

describe('classifyDatedItem', () => {
  it('calls anything due through a property a card, whatever its text', () => {
    expect(kindOf('met [[May 1st, 2026]] [[log]]', {isDue: true, isEvent: true})).toBe('card')
  })

  it('calls a line holding only a date a date', () => {
    for (const text of ['[[November 3rd, 2026]]', ' [[2026-11-06]]  ', '[[November 11th, 2026]] [[i]]', '[[i]] [[November 11th, 2026]]']) {
      expect(kindOf(text), text).toBe('date')
    }
  })

  it('calls a date in a sentence, a range, or a date beside any other link a mention', () => {
    for (const text of ['visit 2: [[November 5th, 2026]], exam', '[[November 5th, 2026]] - [[November 9th, 2026]]', '[[November 5th, 2026]] [[plan]]']) {
      expect(kindOf(text), text).toBe('mention')
    }
  })

  it('leaves a date line whose date is not the one a move would change', () => {
    expect(kindOf('[[November 5th, 2026]]', {isTextDate: false})).toBe('mention')
    expect(kindOf('[[December 10th, 2026]]', {isTextDate: false, parentContent: 'log', createdDay: '2026-12-03'})).toBe('mention')
  })

  it('reads a tag written as a link as its name', () => {
    expect([...tagSet(['[[Journal]]', ' log ', '', '[[]]'])]).toEqual(['journal', 'log'])
  })

  it('calls an event a mention even when its text is only the date', () => {
    expect(kindOf('[[November 5th, 2026]]', {isEvent: true})).toBe('mention')
  })

  it('calls a line with a record tag, or directly under one, a mention', () => {
    expect(kindOf('[[November 2nd, 2026]]', {parentContent: 'foot program [[health]] [[log]]'})).toBe('mention')
    expect(kindOf('[[November 2nd, 2026]]', {parentContent: '[[LOG]] of visits'})).toBe('mention')
    // Written ahead makes no difference here, unlike under a bare heading.
    expect(kindOf('[[December 10th, 2026]]', {parentContent: 'foot program [[log]]', createdDay: '2026-09-02'})).toBe('mention')
  })

  it('does not take other words or pages for the record tag', () => {
    for (const parentContent of ['log in to the bank', 'update the strength log', '[[log/ideas]] sort these', '[[logging]] setup']) {
      expect(kindOf('[[November 2nd, 2026]]', {parentContent}), parentContent).toBe('date')
    }
  })

  it('calls a note written before the one day it names a reminder', () => {
    const note = (content: string, createdDay: string | null, over: Partial<DatedItem> = {}) =>
      kindOf(content, {createdDay, ...over})
    expect(note('follow up [[December 2nd, 2026]]', '2026-09-14')).toBe('reminder')
    expect(note('update the strength log [[2026-12-02]]', '2026-09-14')).toBe('reminder')
    // Written on or after the day, or who knows when.
    expect(note('lungs clear [[December 2nd, 2026]]', '2026-12-02')).toBe('mention')
    expect(note('follow up [[December 2nd, 2026]]', null)).toBe('mention')
    expect(note('[[December 2nd, 2026]] - [[December 9th, 2026]]', '2026-09-14')).toBe('mention')
    expect(note('booked for [[December 2nd, 2026]]', '2026-09-14', {byAgent: true})).toBe('mention')
    expect(note('show [[December 2nd, 2026]]', '2026-09-14', {isEvent: true})).toBe('mention')
    expect(note('festival [[December 2nd, 2026]]', '2026-09-14', {isPropertyLinked: true})).toBe('mention')
    expect(note('show [[December 2nd, 2026]] [[log]]', '2026-09-14')).toBe('mention')
    expect(note('do it [[December 2nd, 2026]]', '2026-09-14', {parentContent: 'visits [[log]]'})).toBe('mention')
  })

  it('tells the next check from past entries under a record heading', () => {
    for (const parentContent of ['log', '[[log]]', ' [[Log]]: ']) {
      const entry = (createdDay: string | null, hasNotes = false) =>
        kindOf('[[December 10th, 2026]]', {parentContent, createdDay, hasNotes})
      expect(entry('2026-12-03'), parentContent).toBe('date')
      expect(entry('2026-12-03', true)).toBe('mention')
      expect(entry('2026-12-10')).toBe('mention')
      expect(entry(null)).toBe('mention')
    }
  })
})
