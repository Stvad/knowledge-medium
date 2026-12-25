import {describe, expect, it} from 'vitest'
import {chainTo, waitOf, type ReadTurn} from './readTurns.js'

const turn = (sql: string, asked: number, granted: number, released: number, sqlMs: number): ReadTurn =>
  ({sql, rows: 0, asked, granted, released, sqlMs})

const names = (turns: readonly ReadTurn[]): string[] => turns.map(({sql}) => sql)

describe('chainTo', () => {
  const page = turn('page', 0, 1, 5, 2)
  const children = turn('children', 10, 11, 20, 3)
  const beside = turn('beside', 10, 20, 24, 3)
  const badges = turn('badges', 30, 32, 40, 4)

  it('goes back from the last answer to what was asked before it', () => {
    expect(names(chainTo([page, children, beside, badges], 0, 50))).toEqual(['page', 'beside', 'badges'])
  })

  it('leaves out what was not answered yet, and what was asked before the start', () => {
    expect(names(chainTo([page, children, badges], 9, 39))).toEqual(['children'])
  })
})

describe('waitOf', () => {
  it('splits a resolver\'s time between the queue, SQLite and the rest', () => {
    const first = turn('sources', 10, 14, 20, 2)
    const second = turn('rows', 21, 22, 30, 5)
    const other = turn('another query\'s', 12, 20, 25, 1)
    expect(waitOf([first, other, second], {name: 'q', from: 10, to: 31})).toEqual({queueMs: 5, sqlMs: 7, jsMs: 9})
  })

  it('counts a resolver that read nothing as the page\'s own time', () => {
    expect(waitOf([], {name: 'q', from: 10, to: 13})).toEqual({queueMs: 0, sqlMs: 0, jsMs: 3})
  })
})
