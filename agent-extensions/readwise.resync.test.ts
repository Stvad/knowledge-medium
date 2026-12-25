// @vitest-environment happy-dom
//
// A book is synced again whenever anything about it changes on the service, so
// each sync runs over blocks the user has since written around, linked to and
// moved. These are the named cases; `readwise.resync.fuzz.test.ts` draws them.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ChangeScope } from '@/data/api'
import { aliasesProp } from '@/data/properties.js'
import { createTestDb, type TestDb } from '@/data/test/createTestDb.js'
import { ensureRoot } from './readwise.tsx'
import { documentId, highlightId, noteId, openLibrary, sectionId, WS, type BlockRow } from './readwise.testLibrary.ts'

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

it.each([false, true])('keeps a cleared note the user gave a property or a type (child-backed properties: %s)', async childBacked => {
  const {repo, sync, row} = await openLibrary(shared, {childBacked})
  await sync({...book, highlights: [{id: 11, text: 'one', note: 'named'}, {id: 12, text: 'two', note: 'typed'}]})
  await repo.tx(tx => tx.setProperty(noteId(11), aliasesProp, ['my name for this note']), {scope: ChangeScope.BlockDefault})
  await repo.addType(noteId(12), 'page')
  await repo.awaitProcessors()
  await sync({...book, highlights: [{id: 11, text: 'one', note: ''}, {id: 12, text: 'two', note: ''}]})

  expect(await row(noteId(11))).toMatchObject({deleted: 0})
  expect(await row(noteId(12))).toMatchObject({deleted: 0})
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

it('syncs a document re-titled to the name of an author it gives a page to', async () => {
  const {sync, row} = await openLibrary(shared, {childBacked: false})
  await sync({...book, title: null, author: null, highlights: []})
  await sync({...book, title: 'Cal', author: 'Cal', highlights: [{id: 11, text: 'one'}]})

  const document = await row(documentId(1))
  expect(document).toMatchObject({content: 'Cal'})
  const properties = JSON.parse(document!.properties_json) as Record<string, unknown>
  // Named as any document whose title is already a page name is.
  expect(properties[aliasesProp.name]).toEqual(['Cal (Readwise)'])
  const author = await row(properties['readwise:author'] as string)
  expect(author).toMatchObject({deleted: 0, content: 'Cal'})
  expect(author!.id).not.toBe(documentId(1))
  expect(await row(highlightId(11))).toMatchObject({deleted: 0, content: 'one'})
})

describe.each([false, true])('restoring what was deleted here (child-backed properties: %s)', childBacked => {
  const aliasesOf = (row: BlockRow | null) =>
    (JSON.parse(row!.properties_json) as Record<string, unknown>)[aliasesProp.name]

  it('gives a document re-titled to a taken name a free one', async () => {
    const {sync, row, remove} = await openLibrary(shared, {childBacked})
    await sync({...book, author: 'Cal', highlights: []})
    await remove(documentId(1))
    await sync({...book, title: 'Cal', author: 'Cal', highlights: [{id: 11, text: 'one'}]})

    const document = await row(documentId(1))
    expect(document).toMatchObject({deleted: 0, content: 'Cal'})
    expect(aliasesOf(document)).toEqual(['Cal (Readwise)'])
    expect(await row(highlightId(11))).toMatchObject({deleted: 0, content: 'one'})
  })

  it('restores a document whose name another page took, with the other names it had', async () => {
    const {sync, row, remove, addPage, setAliases} = await openLibrary(shared, {childBacked})
    await sync({...book, highlights: []})
    await setAliases(documentId(1), ['Deep Work', 'my name for it'])
    await remove(documentId(1))
    await addPage('Deep Work')
    await sync({...book, highlights: [{id: 11, text: 'one'}]})

    const document = await row(documentId(1))
    expect(document).toMatchObject({deleted: 0, content: 'Deep Work'})
    expect(aliasesOf(document)).toEqual(['my name for it'])
    expect(await row(highlightId(11))).toMatchObject({deleted: 0, content: 'one'})
  })

  it('restores the library root when another page took its name', async () => {
    const {repo, rootId, row, remove, addPage, setAliases} = await openLibrary(shared, {childBacked})
    await setAliases(rootId, ['Readwise Library'])
    await remove(rootId)
    await addPage('Readwise Library')
    await ensureRoot(repo, WS)
    expect(await row(rootId)).toMatchObject({deleted: 0, content: 'Readwise Library'})
  })
})

describe.each([false, true])('text edited here (child-backed properties: %s)', childBacked => {
  const exported = (text: string, note: string, more: {title?: string; tags?: Array<{name: string}>} = {}) =>
    ({...book, title: more.title ?? book.title, highlights: [{id: 11, text, note, tags: more.tags ?? []}]})

  it('stays when the service exports the highlight again, and follows the service once the edit is taken back', async () => {
    const {sync, row, edit} = await openLibrary(shared, {childBacked})
    await sync(exported('one', 'my note'))
    await edit(highlightId(11), 'one. See [[Focus]]')
    await edit(noteId(11), 'my longer note')

    await sync(exported('one', 'my note', {tags: [{name: 'x'}]}))
    await sync(exported('one, corrected', ''))
    expect(await row(highlightId(11))).toMatchObject({deleted: 0, content: 'one. See [[Focus]]'})
    expect(await row(noteId(11))).toMatchObject({deleted: 0, content: 'my longer note'})

    await edit(highlightId(11), 'one')
    await edit(noteId(11), 'my note')
    await sync(exported('one, corrected', ''))
    expect(await row(highlightId(11))).toMatchObject({content: 'one, corrected'})
    expect(await row(noteId(11))).toMatchObject({deleted: 1})
  })

  it('keeps a title and the name that goes with it, whatever the service calls the document', async () => {
    const {repo, sync, row, edit} = await openLibrary(shared, {childBacked})
    await sync(exported('one', ''))
    await edit(documentId(1), 'My name for it')
    await sync(exported('one', '', {title: 'Deeper Work'}))

    expect(await row(documentId(1))).toMatchObject({content: 'My name for it'})
    expect(repo.block(documentId(1)).peekProperty(aliasesProp)).toEqual(['My name for it'])
  })

  it.each(['Deep Work', 'My name for it'])('keeps the old name the user left on a renamed document when the service calls it %s', async title => {
    const {sync, row, edit, setAliases, write, repo} = await openLibrary(shared, {childBacked})
    await sync(exported('one', ''))
    await edit(documentId(1), 'My name for it')
    await setAliases(documentId(1), ['My name for it', 'Deep Work'])
    const linking = await write(sectionId(1), 'see [[Deep Work]]')
    await sync(exported('one', '', {title}))

    expect(repo.block(documentId(1)).peekProperty(aliasesProp)).toEqual(['My name for it', 'Deep Work'])
    expect(await row(linking)).toMatchObject({content: 'see [[Deep Work]]'})
  })

  it('claims no name for a document whose title was emptied', async () => {
    const {repo, sync, row, edit, setAliases} = await openLibrary(shared, {childBacked})
    await sync(exported('one', ''))
    await edit(documentId(1), '')
    await setAliases(documentId(1), [])
    await sync(exported('one', ''))

    expect(await row(documentId(1))).toMatchObject({content: ''})
    expect(repo.block(documentId(1)).peekProperty(aliasesProp)).toEqual([])
  })

  it('is assumed where nothing recorded the import, until the block says what the service says', async () => {
    const {repo, sync, row} = await openLibrary(shared, {childBacked})
    await sync(exported('one', 'my note'))
    const importedText = repo.propertySchemas.get('readwise:importedText')!
    await repo.tx(async tx => {
      for (const id of [highlightId(11), noteId(11)]) await tx.unsetProperty(id, importedText)
    }, {scope: ChangeScope.BlockDefault})
    await repo.awaitProcessors()

    await sync(exported('two', 'my note'))
    expect(await row(highlightId(11))).toMatchObject({content: 'one'})
    await sync(exported('one', 'my note'))
    await sync(exported('two', 'other note'))
    expect(await row(highlightId(11))).toMatchObject({content: 'two'})
    expect(await row(noteId(11))).toMatchObject({content: 'other note'})
  })
})

it('syncs text holding half an emoji, and follows it', async () => {
  const {sync, row} = await openLibrary(shared, {childBacked: false})
  const broken = {...book, title: 'a\ud800', highlights: [{id: 11, text: 'b\ud800', note: 'c\ud800'}]}
  await sync(broken)
  await sync(broken)
  await sync({...broken, highlights: [{id: 11, text: 'whole', note: 'whole too'}]})
  expect(await row(highlightId(11))).toMatchObject({content: 'whole'})
  expect(await row(noteId(11))).toMatchObject({content: 'whole too'})
})
