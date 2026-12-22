// @vitest-environment happy-dom
/** Drawn through the real default renderer, which decides whether a block is
 *  an empty page at all. */
import { fireEvent, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ChangeScope } from '@/data/api'
import { childIdsOf } from '@/data/test/createTestRepo'
import {
  aliasesProp,
  isEditingProp,
  peekFocusedBlockLocation,
  topLevelBlockIdProp,
} from '@/data/properties'
import { DefaultBlockRenderer } from '@/components/renderer/DefaultBlockRenderer'
import { defaultEditorInteractionExtension } from '@/editor/defaultInteractions'
import { setupBlockUi, SOURCE_BLOCK } from '@/test/blockUiFixture'

vi.mock('@/components/Login.tsx', () => ({useUser: () => ({id: 'user-1', name: 'Alice'})}))

const PROMPT = {name: 'Start writing…'}
const TITLE = 'Some page'

describe('EmptyOutlinePrompt', () => {
  const ui = setupBlockUi(TITLE, defaultEditorInteractionExtension)
  const repo = () => ui.panel().repo

  /** Mounts SOURCE_BLOCK, as the panel's page unless told otherwise. */
  const showPage = async (props: {contentShowsOtherBlocks?: boolean} = {}, pageId = SOURCE_BLOCK) => {
    await ui.panel().set(topLevelBlockIdProp, pageId)
    ui.mount(block => <DefaultBlockRenderer block={block} {...props}/>)
    await screen.findByText(TITLE)
    // Settled, so that a missing prompt is a decision and not a pending list.
    await vi.waitFor(() => expect(
      repo().query.childIds({id: SOURCE_BLOCK, hydrate: true, propertyChildren: 'none'}).peek(),
    ).toBeDefined())
  }

  it('offers a first line on an empty page without writing one', async () => {
    await showPage()
    await screen.findByRole('button', PROMPT)

    const rows = await repo().db.getAll('SELECT id FROM blocks WHERE parent_id = ?', [SOURCE_BLOCK])
    expect(rows).toEqual([])
  })

  it('creates and edits one line when clicked, however fast the clicks', async () => {
    await showPage()
    const prompt = await screen.findByRole('button', PROMPT)
    fireEvent.click(prompt)
    fireEvent.click(prompt)

    await vi.waitFor(() => expect(ui.panel().peekProperty(isEditingProp)).toBe(true), {timeout: 5_000})
    // The second click's tx is queued ahead of this one, so its line would show.
    await repo().tx(async () => {}, {scope: ChangeScope.UiEphemeral})
    const lines = await childIdsOf(repo(), SOURCE_BLOCK)
    expect(lines).toHaveLength(1)
    expect(peekFocusedBlockLocation(ui.panel())?.blockId).toBe(lines[0])
    await vi.waitFor(() => expect(screen.queryByRole('button', PROMPT)).toBeNull())
  }, 15_000)

  it('treats a page whose only children are property rows as empty', async () => {
    await repo().db.execute(
      `INSERT INTO workspaces (id, name, owner_user_id, create_time, update_time,
         encryption_mode, wk_canary, properties_migration)
       VALUES (?, 'test', 'user-1', 1, 1, 'none', NULL, 'children')`, [repo().activeWorkspaceId])
    await repo().block(SOURCE_BLOCK).set(aliasesProp, [TITLE])
    expect(await repo().query.childIds({id: SOURCE_BLOCK, propertyChildren: 'all'}).load()).toHaveLength(1)

    await showPage()
    await screen.findByRole('button', PROMPT)
  })

  it('is absent once the page has a line', async () => {
    await repo().mutate.createChild({parentId: SOURCE_BLOCK, content: 'a line'})
    await showPage()
    expect(screen.queryByRole('button', PROMPT)).toBeNull()
  })

  it('is absent below a childless block that is not the page', async () => {
    await showPage({}, 'another-page')
    expect(screen.queryByRole('button', PROMPT)).toBeNull()
  })

  it('is absent in a read-only workspace', async () => {
    repo().setReadOnly(true)
    await showPage()
    expect(screen.queryByRole('button', PROMPT)).toBeNull()
  })

  it('is absent on a page that lists other blocks', async () => {
    await showPage({contentShowsOtherBlocks: true})
    expect(screen.queryByRole('button', PROMPT)).toBeNull()
  })
})
