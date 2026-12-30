// @vitest-environment jsdom
// CodeMirror needs selectionchange delivered after its DOM update; happy-dom
// dispatches it synchronously from Selection.collapse.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { EditorView } from '@codemirror/view'
import type { ReactNode } from 'react'
import { BlockComponent } from '@/components/BlockComponent'
import { ChangeScope } from '@/data/api'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { Repo } from '@/data/repo'
import {
  focusedBlockLocationProp,
  isCollapsedProp,
  focusBlock,
  isEditingProp,
  propertyNameProp,
  topLevelBlockIdProp,
} from '@/data/properties'
import { outlineRenderScopeId } from '@/utils/renderScope'
import { kernelPropertyUiExtension } from '@/components/propertyEditors/typesPropertyUi'
import { kernelValuePresetsExtension } from '@/components/propertyEditors/kernelValuePresets'
import { AppRuntimeContextProvider } from '@/extensions/runtimeContext'
import { BlockContextProvider } from '@/context/block'
import { defaultEditorInteractionExtension } from '@/editor/defaultInteractions'
import { defaultRenderersExtension } from '@/extensions/defaultRenderers'
import { plainOutlinerPlugin } from '@/plugins/plain-outliner'
import {
  blockLayoutFacet,
  blockShellDecoratorsFacet,
  shortcutSurfaceActivationsFacet,
  isInteractiveContentEvent,
  type BlockShellDecoratorProps,
} from '@/extensions/blockInteraction'
import { referenceLayoutContribution } from '@/components/references/referenceLayout'
import { blockRenderersFacet } from '@/extensions/core'
import { DefaultBlockRenderer } from '@/components/renderer/DefaultBlockRenderer'
import { type FacetRuntime } from '@/facets/facet'
import { ActiveContextsProvider } from '@/shortcuts/ActiveContexts'
import { defaultActionContextsExtension } from '@/shortcuts/defaultShortcuts'
import type { Block } from '@/data/block'
import type { BlockRenderer, BlockRendererProps } from '@/types'
import { BlockRefAncestorsProvider } from '../cycleGuard'
import { BlockRef } from '../BlockRef'
import { BlockEmbed } from '../BlockEmbed'
import { MarkdownContentRenderer } from '@/components/renderer/MarkdownContentRenderer'
import { markdownExtensionsFacet } from '@/markdown/extensions'
import { referencesMarkdownExtension } from '@/plugins/references/markdown/index.ts'
import { Wikilink } from '@/plugins/references/markdown/wikilinks/Wikilink'
import { linkPreviewPlugin } from '@/plugins/link-preview'

const repoRef = vi.hoisted(() => ({current: undefined as Repo | undefined}))
const uiStateBlockRef = vi.hoisted(() => ({current: undefined as Block | undefined}))

vi.mock('@/components/Login.tsx', () => ({useUser: () => ({id: 'user-1'})}))

vi.mock('@/context/repo.tsx', () => ({
  useRepo: () => {
    if (!repoRef.current) throw new Error('test repo not initialised')
    return repoRef.current
  },
}))

vi.mock('@/data/globalState.ts', async () => {
  const actual = await vi.importActual<typeof import('@/data/globalState.js')>('@/data/globalState.ts')

  const uiStateBlock = () => {
    if (!uiStateBlockRef.current) throw new Error('test UI state block not initialised')
    return uiStateBlockRef.current
  }

  return {
    ...actual,
    useUIStateBlock: uiStateBlock,
    useUIStateProperty: <T,>(schema: import('@/data/api').PropertySchema<T>): [T, (value: T) => void] => {
      const block = uiStateBlock()
      return [
        block.peekProperty(schema) ?? schema.defaultValue,
        (value: T) => { void block.set(schema, value) },
      ]
    },
    useIsSelected: (): boolean => false,
  }
})

// Mount lazily-deferred children eagerly so the embedded subtree renders
// synchronously under jsdom (no IntersectionObserver scroll simulation).
vi.mock('@/components/util/LazyViewportMount.tsx', () => ({
  LazyViewportMount: ({children}: {children: ReactNode}) => <>{children}</>,
}))

// Spies that record which blocks actually ran the interactive shell — the
// shell decorators and the shortcut-surface activations only fire when a layout
// mounts the `Shell` slot, so a read-only reference layout leaves them empty.
const shellDecoratorRuns: string[] = []
const shortcutActivationRuns: string[] = []

const SpyShellDecorator = ({resolveContext, state, children}: BlockShellDecoratorProps) => {
  shellDecoratorRuns.push(resolveContext.block.id)
  return <>{children(state)}</>
}

// A block whose top-level renderer wraps DefaultBlockRenderer with a CUSTOM read
// content renderer (a stand-in for e.g. a media/image renderer). Used to prove a
// reference renders the block's actual content renderer — not the hardcoded
// markdown content string the old BlockRef used (which rendered media empty).
const MarkerContentRenderer = ({block}: BlockRendererProps) => (
  <span data-testid="marker-content">CONTENT_RENDERER:{block.id}</span>
)
const MarkerRenderer: BlockRenderer = (props: BlockRendererProps) => (
  <DefaultBlockRenderer {...props} ContentRenderer={MarkerContentRenderer} />
)
MarkerRenderer.canRender = ({block}: BlockRendererProps) => block.id === 'marker-target'
MarkerRenderer.priority = () => 100

const extensions = [
  kernelPropertyUiExtension,
  kernelValuePresetsExtension,
  defaultEditorInteractionExtension,
  defaultActionContextsExtension,
  defaultRenderersExtension,
  plainOutlinerPlugin,
  blockLayoutFacet.of(referenceLayoutContribution, {source: 'references'}),
  blockShellDecoratorsFacet.of(() => SpyShellDecorator, {source: 'test-spy'}),
  shortcutSurfaceActivationsFacet.of((ctx) => {
    shortcutActivationRuns.push(ctx.block.id)
    return null
  }, {source: 'test-spy'}),
  blockRenderersFacet.of({id: 'marker', renderer: MarkerRenderer}, {source: 'test-spy'}),
  markdownExtensionsFacet.of(referencesMarkdownExtension, {source: 'references'}),
  linkPreviewPlugin,
]

describe('block reference / embed rendering through the unified pipeline', () => {
  let sharedDb: TestDb
  let repo: Repo
  let runtime: FacetRuntime

  beforeAll(async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {configurable: true, value: vi.fn()})
    Object.assign(Range.prototype, {
      getClientRects: () => [],
      getBoundingClientRect: () => new DOMRect(),
    })
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {},
    }))
    sharedDb = await createTestDb()
  })
  afterAll(async () => {
    await sharedDb.cleanup()
    vi.unstubAllGlobals()
  })

  beforeEach(async () => {
    shellDecoratorRuns.length = 0
    shortcutActivationRuns.length = 0
    await resetTestDb(sharedDb.db)
    repo = createTestRepo({
      db: sharedDb.db,
      user: {id: 'user-1'},
      newId: () => crypto.randomUUID(),
      extensions,
    }).repo
    runtime = repo.facetRuntime!
    repo.setActiveWorkspaceId('ws-1')
    repoRef.current = repo

    await repo.tx(async tx => {
      await tx.create({
        id: 'source', workspaceId: 'ws-1', parentId: null, orderKey: 'a0',
        content: 'Source block',
      })
      await tx.create({
        id: 'target', workspaceId: 'ws-1', parentId: null, orderKey: 'a1',
        content: 'Hello world',
      })
      await tx.create({
        id: 'target-child', workspaceId: 'ws-1', parentId: 'target', orderKey: 'a0',
        content: 'Child content',
      })
      await tx.create({
        id: 'marker-target', workspaceId: 'ws-1', parentId: null, orderKey: 'a3',
        content: 'plain markdown body',
      })
      await tx.create({
        id: 'ui-state', workspaceId: 'ws-1', parentId: null, orderKey: 'a2',
        properties: {
          [topLevelBlockIdProp.name]: topLevelBlockIdProp.codec.encode('source'),
        },
      })
    }, {scope: ChangeScope.BlockDefault, description: 'create reference fixture'})
    uiStateBlockRef.current = repo.block('ui-state')
  })

  afterEach(() => {
    cleanup()
    repoRef.current = undefined
    uiStateBlockRef.current = undefined
  })

  const renderInSource = (node: ReactNode) =>
    render(
      <AppRuntimeContextProvider value={runtime}>
        <BlockContextProvider initialValue={{panelId: 'ui-state', scopeRootId: 'source'}}>
          <ActiveContextsProvider>
            {node}
          </ActiveContextsProvider>
        </BlockContextProvider>
      </AppRuntimeContextProvider>,
    )

  it('renders the target content through the reference layout, read-only', async () => {
    renderInSource(<BlockRef blockId="target" sourceBlockId="source" occurrenceId="occ-1"/>)

    const content = await screen.findByText('Hello world')

    // Wrapped in the navigating reference link...
    const link = content.closest('a.blockref')
    expect(link).toBeTruthy()
    expect(link?.getAttribute('data-block-id')).toBe('target')

    // ...and NOT in the editable content surface / block shell. The reference
    // layout renders neither the `block-content` div nor the shell props, so
    // no editor, no `data-editing` shell, no focusable tabindex attaches.
    expect(content.closest('.block-content')).toBeNull()
    expect(document.body.querySelector('[data-editing]')).toBeNull()
    expect(document.body.querySelector('textarea, [contenteditable="true"], .cm-editor')).toBeNull()
  })

  it('cites a property schema by its current name and opens its editor on click', async () => {
    const schemaId = '22222222-2222-4222-8222-222222222222'
    await repo.tx(async tx => {
      await tx.create({
        id: schemaId, workspaceId: 'ws-1', parentId: null, orderKey: 'b0',
        content: 'Schema block body',
        properties: {
          types: ['property-schema'],
          'property-schema:name': 'delivery-date',
          'property-schema:preset': 'string',
        },
      })
      await tx.update('source', {content: `The ((${schemaId})) property`})
    }, {scope: ChangeScope.BlockDefault, description: 'create property schema reference'})

    renderInSource(<MarkdownContentRenderer block={repo.block('source')}/>)
    const link = await screen.findByRole('link')
    expect(link).toHaveTextContent(/^delivery-date$/)
    expect(link.querySelector('a, input, select, textarea, button, [contenteditable="true"]')).toBeNull()

    await act(() => repo.block(schemaId).set(propertyNameProp, 'ship-date'))
    expect(await screen.findByRole('link', {name: 'ship-date'})).toBe(link)

    const panel = repo.block('ui-state')
    expect(panel.peekProperty(topLevelBlockIdProp)).toBe('source')
    fireEvent.click(link)
    await waitFor(() => expect(panel.peekProperty(topLevelBlockIdProp)).toBe(schemaId))

    cleanup()
    renderInSource(<BlockComponent blockId={schemaId}/>)
    expect(await screen.findByPlaceholderText('property name')).toHaveValue('ship-date')
    expect(screen.getByRole('button', {name: 'Delete schema'})).toBeEnabled()
  })

  it('renders an alias as a link WITHOUT mounting the target', async () => {
    renderInSource(
      <BlockRef blockId="target" sourceBlockId="source" occurrenceId="occ-1">Alias text</BlockRef>,
    )

    const link = await screen.findByText('Alias text')
    expect(link.closest('a.blockref')).toBeTruthy()
    // Target never mounted: its content is absent from the DOM.
    expect(screen.queryByText('Hello world')).toBeNull()
  })

  it('shows the cycle placeholder when the target already appears in the ref chain', async () => {
    renderInSource(
      <BlockRefAncestorsProvider ancestor="target">
        <BlockRef blockId="target" sourceBlockId="source" occurrenceId="occ-1"/>
      </BlockRefAncestorsProvider>,
    )

    await waitFor(() => {
      expect(document.querySelector('.blockref--cycle')).toBeTruthy()
    })
    // The target's content is not rendered when a cycle short-circuits.
    expect(screen.queryByText('Hello world')).toBeNull()
  })

  it.each([
    ['references', (id: string) => `((${id}))`],
    ['embeds', (id: string) => `!((${id}))`],
  ])('mounts a chain of %s eight deep, then links to the next block instead of mounting it', async (_form, markFor) => {
    const chainId = (n: number) => `c0000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`
    await repo.tx(async tx => {
      for (let n = 1; n <= 10; n++) {
        await tx.create({
          id: chainId(n), workspaceId: 'ws-1', parentId: null, orderKey: `b${chainId(n).slice(-2)}`,
          content: `level ${n} ${n < 10 ? markFor(chainId(n + 1)) : 'end'}`,
        })
      }
      await tx.update('source', {content: markFor(chainId(1))})
    }, {scope: ChangeScope.BlockDefault, description: 'create reference chain'})
    await repo.block('source').load()

    renderInSource(<MarkdownContentRenderer block={repo.block('source')}/>)

    await screen.findByText(/level 8/)
    const link = await waitFor(() => {
      const found = document.querySelector(`a.blockref[data-block-id="${chainId(9)}"]`)
      expect(found).not.toBeNull()
      return found!
    })
    // Its text as written: the reference in it is not followed.
    expect(link).toHaveTextContent('level 9')
    expect(link).toHaveTextContent(chainId(10))
    expect(document.body.textContent).not.toContain('level 10')
  })

  it('shows the unresolved placeholder for a not-loaded / missing target', async () => {
    renderInSource(<BlockRef blockId="missing-block" sourceBlockId="source" occurrenceId="occ-1"/>)

    await waitFor(() => {
      expect(document.querySelector('.blockref--unresolved')).toBeTruthy()
    })
    expect(screen.getByText(/missing-/)).toBeTruthy()
  })

  it('marks a reference as missing only once its target is confirmed missing, not while it loads', async () => {
    renderInSource(<BlockRef blockId="missing-block" sourceBlockId="source" occurrenceId="occ-1"/>)
    await waitFor(() => expect(document.querySelector('.blockref--missing')).toBeTruthy())
    cleanup()

    // In the db but not the cache: the first render is still loading.
    repo.cache.deleteSnapshot('target')
    renderInSource(<BlockRef blockId="target" sourceBlockId="source" occurrenceId="occ-1"/>)
    expect(document.querySelector('.blockref--unresolved')).toBeTruthy()
    expect(document.querySelector('.blockref--missing')).toBeNull()
    await screen.findByText('Hello world')
  })

  it('does NOT become editable when the target block is in edit mode elsewhere', async () => {
    // Put the target into edit mode (focused + editing) as if its home
    // location were being edited on the same page.
    await repo.tx(async tx => {
      await tx.update('ui-state', {
        properties: {
          [topLevelBlockIdProp.name]: topLevelBlockIdProp.codec.encode('source'),
          [focusedBlockLocationProp.name]: focusedBlockLocationProp.codec.encode({
            blockId: 'target',
            renderScopeId: outlineRenderScopeId('source'),
          }),
          [isEditingProp.name]: isEditingProp.codec.encode(true),
        },
      })
    }, {scope: ChangeScope.BlockDefault, description: 'put target in edit mode'})

    renderInSource(<BlockRef blockId="target" sourceBlockId="source" occurrenceId="occ-1"/>)

    const content = await screen.findByText('Hello world')
    expect(content.closest('a.blockref')).toBeTruthy()
    // Read content despite edit mode: no editor surface in the reference.
    expect(document.querySelector('textarea, [contenteditable="true"], .cm-editor')).toBeNull()
    expect(document.querySelector('[data-editing="true"]')).toBeNull()
  })

  it('renders an embed as the highlighted box with the full editable subtree', async () => {
    renderInSource(<BlockEmbed blockId="target" sourceBlockId="source" occurrenceId="occ-1"/>)

    // Box chrome present (now contributed by the embed layout).
    const box = await waitFor(() => {
      const el = document.querySelector('.blockembed')
      expect(el).toBeTruthy()
      return el!
    })

    // Root content + children both render inside the box.
    expect(await screen.findByText('Hello world')).toBeTruthy()
    expect(await screen.findByText('Child content')).toBeTruthy()

    // Stays editable: the editable content surface + block shell render
    // (unlike a reference, which renders only raw content).
    expect(box.querySelector('.block-content')).toBeTruthy()
    expect(box.querySelector('[data-block-id="target"][data-editing]')).toBeTruthy()
  })

  it('an embed nested inside a reference context still renders as an embed, not a reference', async () => {
    // Simulate a `!((target))` embed appearing inside a referenced block's raw
    // content: the surrounding context carries `isReference`. BlockEmbed must
    // clear it so the embedded block renders as an EMBED (editable shell + box),
    // not inherit the reference layout (inline raw content, no shell).
    render(
      <AppRuntimeContextProvider value={runtime}>
        <BlockContextProvider initialValue={{panelId: 'ui-state', scopeRootId: 'source', isReference: true, isNestedSurface: true}}>
          <ActiveContextsProvider>
            <BlockEmbed blockId="target" sourceBlockId="source" occurrenceId="occ-1"/>
          </ActiveContextsProvider>
        </BlockContextProvider>
      </AppRuntimeContextProvider>,
    )

    const box = await waitFor(() => {
      const el = document.querySelector('.blockembed')
      expect(el).toBeTruthy()
      return el!
    })
    // The editable content surface + shell render (embed) — NOT the reference
    // layout, which would render only inline raw content with no shell.
    expect(box.querySelector('.block-content')).toBeTruthy()
    expect(box.querySelector('[data-block-id="target"][data-editing]')).toBeTruthy()
  })

  it('a reference skips the interactive shell — no shell decorators or shortcut activations run', async () => {
    renderInSource(<BlockRef blockId="target" sourceBlockId="source" occurrenceId="occ-1"/>)
    await screen.findByText('Hello world')

    // The reference layout renders only `RawContent`, never `Shell`, so the
    // upstream interactive machinery is never paid for.
    expect(shellDecoratorRuns).not.toContain('target')
    expect(shortcutActivationRuns).not.toContain('target')
  })

  it('renders the target\'s own content renderer, not a hardcoded markdown string (fixes empty media refs)', async () => {
    renderInSource(<BlockRef blockId="marker-target" sourceBlockId="source" occurrenceId="occ-1"/>)

    // RawContent rendered the block's actual (custom) content renderer through
    // the unified pipeline...
    const marker = await screen.findByTestId('marker-content')
    expect(marker.textContent).toContain('CONTENT_RENDERER:marker-target')
    expect(marker.closest('a.blockref')).toBeTruthy()
    // ...NOT the raw markdown content string the old BlockRef hardcoded.
    expect(screen.queryByText('plain markdown body')).toBeNull()
  })

  it.each(['append', 'prepend'] as const)('a %s edit to the source block keeps the references in its content mounted', async placement => {
    const embedded = '22222222-2222-4222-8222-222222222222'
    const content = `see !((${embedded})) and ((${embedded})) and ![[Target]] and [[Target]]`
    await repo.tx(async tx => {
      await tx.create({
        id: embedded, workspaceId: 'ws-1', parentId: null, orderKey: 'b0', content: 'Embedded body',
      })
      await tx.create({
        id: 'embedded-child', workspaceId: 'ws-1', parentId: embedded, orderKey: 'a0', content: 'Child content',
      })
      await tx.create({
        id: 'host', workspaceId: 'ws-1', parentId: null, orderKey: 'b1', content,
        references: [{id: 'target', alias: 'Target'}],
      })
    }, {scope: ChangeScope.BlockDefault, description: 'create host'})
    const host = repo.block('host')
    await host.load()
    renderInSource(<MarkdownContentRenderer block={host}/>)

    const embeds = await waitFor(() => {
      const found = [...document.querySelectorAll('.blockembed')]
      expect(found).toHaveLength(2)
      return found
    })
    const ref = document.querySelector('a.blockref')!
    const wikilink = document.querySelector('a.wikilink')!
    expect(ref).toBeTruthy()
    expect(wikilink).toBeTruthy()
    const embeddedChildren = await waitFor(() => {
      const found = screen.getAllByText('Child content')
      expect(found).toHaveLength(2)
      return found.map(element => element.closest('[data-block-shell]')!)
    })
    expect(ref.textContent).toContain('Embedded body')

    await repo.tx(async tx => {
      await tx.update('host', {content: placement === 'append' ? `${content} edited` : `edited ${content}`})
    }, {scope: ChangeScope.BlockDefault, description: 'edit host'})
    await screen.findByText(/edited/)

    expect([...embeds, ref, wikilink, ...embeddedChildren].map(el => el.isConnected))
      .toEqual([true, true, true, true, true, true])
  })

  it.each(['page', 'block'] as const)('an embedded editor keeps edit mode, focus and caret after a prepend (%s embed)', async kind => {
    const embedded = '22222222-2222-4222-8222-222222222222'
    const content = kind === 'page' ? 'see ![[Target]]' : `see !((${embedded}))`
    const prefix = kind === 'page' ? 'prepended' : `![[Other !((${embedded}))]] prepended`
    await repo.tx(async tx => {
      await tx.create({id: embedded, workspaceId: 'ws-1', parentId: null, orderKey: 'b0', content: 'Embedded body'})
      await tx.create({id: 'embedded-child', workspaceId: 'ws-1', parentId: embedded, orderKey: 'a0', content: 'Child content'})
      await tx.update('source', {content, references: [{id: embedded, alias: 'Target'}]})
    }, {scope: ChangeScope.BlockDefault, description: 'create editable embed'})
    const host = repo.block('source')
    await host.load()
    renderInSource(<MarkdownContentRenderer block={host}/>)
    const rowSelector = '.blockembed [data-block-id="embedded-child"][data-editing]'
    const row = await waitFor(() => {
      const found = document.querySelector<HTMLElement>(rowSelector)
      expect(found).not.toBeNull()
      return found!
    })
    await act(() => focusBlock(repo.block('ui-state'), 'embedded-child', {
      edit: true, renderScopeId: row.dataset.renderScopeId,
    }))
    const editor = await waitFor(() => {
      const editingRow = document.querySelector<HTMLElement>(rowSelector)
      const found = editingRow?.querySelector<HTMLElement>('.cm-editor')
      expect(found).not.toBeNull()
      expect(editingRow?.dataset.editing).toBe('true')
      return EditorView.findFromDOM(found!)!
    })
    expect(editor.state.doc.toString()).toBe('Child content')
    act(() => {
      editor.dispatch({selection: {anchor: 4}})
      editor.focus()
    })
    expect(document.activeElement).toBe(editor.contentDOM)

    await act(() => repo.tx(async tx => {
      await tx.update('source', {content: `${prefix} ${content}`})
    }, {scope: ChangeScope.BlockDefault, description: 'prepend host text'}))
    await screen.findByText(/prepended/)

    expect(document.querySelector<HTMLElement>(rowSelector)?.dataset.editing).toBe('true')
    expect(editor.dom.isConnected).toBe(true)
    expect(document.activeElement).toBe(editor.contentDOM)
    expect(editor.state.selection.main.anchor).toBe(4)
  })

  it('an embed runs the interactive shell (decorators + shortcut activations)', async () => {
    renderInSource(<BlockEmbed blockId="target" sourceBlockId="source" occurrenceId="occ-1"/>)
    await screen.findByText('Hello world')

    // The embed renders the full default layout, which mounts `Shell`.
    await waitFor(() => expect(shellDecoratorRuns).toContain('target'))
    expect(shortcutActivationRuns).toContain('target')
  })

  describe('Alt-hover link preview', () => {
    const previewCard = () => document.querySelector<HTMLElement>('[data-link-preview]')

    it('opens on Alt+hover over an aliased reference, showing the target and its children', async () => {
      renderInSource(
        <BlockRef blockId="target" sourceBlockId="source" occurrenceId="occ-1">Alias text</BlockRef>,
      )
      const link = (await screen.findByText('Alias text')).closest('a')!

      fireEvent.mouseOver(link, {altKey: true})

      const card = await waitFor(() => {
        const found = previewCard()
        expect(found).toBeTruthy()
        return found!
      })
      await waitFor(() => expect(within(card).getByText('Hello world')).toBeTruthy())
      expect(within(card).getByText('Child content')).toBeTruthy()
    })

    it('shows a collapsed target open, with no expand control on its root', async () => {
      await repo.block('target').set(isCollapsedProp, true)
      renderInSource(
        <BlockRef blockId="target" sourceBlockId="source" occurrenceId="occ-1">Alias text</BlockRef>,
      )
      fireEvent.mouseOver((await screen.findByText('Alias text')).closest('a')!, {altKey: true})

      const card = await waitFor(() => {
        const found = previewCard()
        expect(found).toBeTruthy()
        return found!
      })
      await waitFor(() => expect(within(card).getByText('Child content')).toBeTruthy())
      const [rootRow, childRow] = card.querySelectorAll('.tm-block')
      const expandControl = (row: Element) => row.querySelector(':scope > .block-controls .expand-collapse-button')
      expect(expandControl(childRow)).toBeTruthy()
      expect(expandControl(rootRow)).toBeNull()
      expect(repo.block('target').peekProperty(isCollapsedProp)).toBe(true)
    })

    it('stays closed on a plain hover, and opens when Alt is pressed while hovering', async () => {
      renderInSource(
        <BlockRef blockId="target" sourceBlockId="source" occurrenceId="occ-1">Alias text</BlockRef>,
      )
      const link = (await screen.findByText('Alias text')).closest('a')!

      fireEvent.mouseOver(link)
      expect(previewCard()).toBeNull()

      fireEvent.keyDown(window, {key: 'Alt', altKey: true})
      await waitFor(() => expect(previewCard()).toBeTruthy())
    })

    it('ignores Alt pressed while the pointer is elsewhere', async () => {
      renderInSource(
        <BlockRef blockId="target" sourceBlockId="source" occurrenceId="occ-1">Alias text</BlockRef>,
      )
      const link = (await screen.findByText('Alias text')).closest('a')!
      fireEvent.mouseOver(link)
      fireEvent.mouseLeave(link)

      fireEvent.keyDown(window, {key: 'Alt', altKey: true})
      expect(previewCard()).toBeNull()
    })

    it('previews a plain reference as the block, not as a ref cycle', async () => {
      renderInSource(<BlockRef blockId="target" sourceBlockId="source" occurrenceId="occ-1"/>)
      const link = (await screen.findByText('Hello world')).closest('a')!

      fireEvent.mouseOver(link, {altKey: true})

      const card = await waitFor(() => {
        const found = previewCard()
        expect(found).toBeTruthy()
        return found!
      })
      await waitFor(() => expect(within(card).getByText('Child content')).toBeTruthy())
      expect(card.querySelector('.blockembed--cycle')).toBeNull()
    })

    it('previews a page link', async () => {
      renderInSource(<Wikilink alias="Target" blockId="target" workspaceId="ws-1">Target</Wikilink>)
      const link = (await screen.findByText('Target')).closest('a')!

      fireEvent.mouseOver(link, {altKey: true})

      await waitFor(() => expect(within(previewCard()!).getByText('Child content')).toBeTruthy())
    })

    it('closes once the pointer leaves the link, and on Escape', async () => {
      renderInSource(
        <BlockRef blockId="target" sourceBlockId="source" occurrenceId="occ-1">Alias text</BlockRef>,
      )
      const link = (await screen.findByText('Alias text')).closest('a')!

      fireEvent.mouseOver(link, {altKey: true})
      await waitFor(() => expect(previewCard()).toBeTruthy())
      fireEvent.mouseLeave(link)
      await waitFor(() => expect(previewCard()).toBeNull())

      fireEvent.mouseOver(link, {altKey: true})
      await waitFor(() => expect(previewCard()).toBeTruthy())
      fireEvent.keyDown(window, {key: 'Escape'})
      await waitFor(() => expect(previewCard()).toBeNull())
    })

    it('never takes a click as click-to-edit: the block pointer filter reads its content as interactive', async () => {
      renderInSource(
        <BlockRef blockId="target" sourceBlockId="source" occurrenceId="occ-1">Alias text</BlockRef>,
      )
      const link = (await screen.findByText('Alias text')).closest('a')!
      fireEvent.mouseOver(link, {altKey: true})
      const child = await waitFor(() => within(previewCard()!).getByText('Child content'))

      expect(isInteractiveContentEvent({target: child})).toBe(true)
    })
  })
})
