// @vitest-environment happy-dom
//
// A book is synced again whenever anything about it changes on the service, so
// each sync runs over blocks the user has since written around, linked to and
// moved. These are the named cases; `readwise.resync.fuzz.test.ts` draws them.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestDb, type TestDb } from '@/data/test/createTestDb.js'
import { documentId, noteId, openLibrary } from './readwise.testLibrary.ts'

let shared: TestDb
beforeAll(async () => { shared = await createTestDb() })
afterAll(async () => { await shared.cleanup() })

const book = {user_book_id: 1, title: 'Deep Work', author: 'Cal Newport'}

describe.each([false, true])('a note cleared on the service (child-backed properties: %s)', childBacked => {
  const withNote = {...book, highlights: [{id: 11, text: 'one', note: 'my note'}]}
  const cleared = {...book, highlights: [{id: 11, text: 'one', note: ''}]}

  it('takes its block, with its property rows, and leaves no link to it dangling', async () => {
    const {sync, row, write, liveBelowDeleted} = await openLibrary(shared, {childBacked})
    await sync(withNote)
    const linking = await write(documentId(1), `see ((${noteId(11)}))`)
    await sync(cleared)
    expect(await row(noteId(11))).toMatchObject({deleted: 1})
    expect(await liveBelowDeleted()).toEqual([])
    expect(await row(linking)).toMatchObject({content: 'see my note'})

    await sync(withNote)
    expect(await row(noteId(11))).toMatchObject({deleted: 0, content: 'my note'})
    expect(await liveBelowDeleted()).toEqual([])
  })

  it('stays when the user wrote under it, and goes once they no longer do', async () => {
    const {sync, row, write, remove, liveBelowDeleted} = await openLibrary(shared, {childBacked})
    await sync(withNote)
    const mine = await write(noteId(11), 'a long thought of mine')
    await sync(cleared)
    expect(await row(noteId(11))).toMatchObject({deleted: 0, content: 'my note'})
    expect(await row(mine)).toMatchObject({deleted: 0, parent_id: noteId(11)})
    expect(await liveBelowDeleted()).toEqual([])

    await remove(mine)
    await sync(cleared)
    expect(await row(noteId(11))).toMatchObject({deleted: 1})
  })
})

it('keeps a cleared note when the user wrote under one of its property values', async () => {
  const {sync, row, write, childrenOf} = await openLibrary(shared, {childBacked: true})
  await sync({...book, highlights: [{id: 11, text: 'one', note: 'my note'}]})
  const [field] = await childrenOf(noteId(11))
  const [value] = await childrenOf(field.id)
  const mine = await write(value.id, 'about this value')
  await sync({...book, highlights: [{id: 11, text: 'one'}]})
  expect(await row(noteId(11))).toMatchObject({deleted: 0})
  expect(await row(mine)).toMatchObject({deleted: 0})
})
