import { v4 as uuidv4 } from 'uuid'
import { ChangeScope } from '@/data/api'
import type { Tx } from '@/data/api'
import type { Repo } from '@/data/repo'
import { aliasesProp } from '@/data/properties'
import { PAGE_TYPE } from '@/data/blockTypes'
import { keysBetween } from '@/data/orderKey'
import { recaptureAnchor } from '@/plugins/annotations/anchor'
import { createThread } from '@/plugins/annotations/threads'
import {
  EXAMPLE_EXTENSIONS_TITLE,
  exampleExtensionsOutline,
  HANDBOOK_TITLE,
  handbookOutline,
  TUTORIAL_TITLE,
  tutorialOutline,
  type TutorialNode,
  type TutorialThread,
} from './outline'

/**
 * Seeds three parent-less pages in one tx and returns the tutorial's id:
 *
 *   - `Interactive tutorial`, the landing target;
 *   - `Knowledge Medium handbook`, the reference it hands over to;
 *   - `Example extensions`, linked from the handbook.
 *
 * A supporting page whose name the workspace already uses is left alone, and
 * links to it resolve to the page that is there. The caller checks the
 * tutorial's own name (`action.ts`); a fresh workspace has none.
 *
 * One tx, so the pages appear together AND the links between them resolve:
 * every alias row exists before `parseReferences` (the post-commit processor)
 * runs against the blocks that reference the other pages.
 *
 * The comment-thread demos (a node's `thread`) go in after that tx, each in
 * its own, through the annotations plugin's `createThread`: a thread's anchor
 * is checked against its target as committed, and the Comments page is that
 * plugin's to create. They are decoration on pages that already exist,
 * so a failure there is logged rather than thrown — the caller still lands on
 * the page. Deleting the handbook leaves its threads on the Comments page,
 * shown as on a deleted block: annotations has no target-delete cascade.
 *
 * All of it is one undo step, so undoing right after landing removes the
 * pages whole rather than one demo thread at a time.
 *
 * Typed blocks tag themselves against `repo.snapshotTypeRegistries()` — the
 * Repo's live registry. Their plugins' types are installed onto the Repo at
 * construction via `staticDataExtensions`, so they're present here even
 * though this runs at bootstrap, before the React app runtime is applied.
 */
export const seedTutorial = (
  repo: Repo,
  workspaceId: string,
): Promise<string> => repo.undoGroup(async repo => {
  const tutorialId = uuidv4()
  const supporting: SeedPage[] = []
  for (const [title, outline] of [
    [HANDBOOK_TITLE, handbookOutline],
    [EXAMPLE_EXTENSIONS_TITLE, exampleExtensionsOutline],
  ] as const) {
    if (await repo.query.aliasLookup({workspaceId, alias: title}).load()) continue
    supporting.push({id: uuidv4(), title, children: outline()})
  }
  const pages: SeedPage[] = [{id: tutorialId, title: TUTORIAL_TITLE, children: tutorialOutline()}, ...supporting]
  // Parent-less pages: their root order keys don't really matter (parent=null
  // means no canonical sibling list) but `tx.create` requires one.
  const orderKeys = keysBetween(null, null, pages.length)
  const context: SeedContext = { workspaceId, threads: [] }

  await repo.tx(
    async tx => {
      for (const [i, page] of pages.entries()) await seedPage(repo, tx, context, page, orderKeys[i])
    },
    { scope: ChangeScope.BlockDefault, description: 'seed tutorial' },
  )

  try {
    for (const thread of context.threads) await seedThread(repo, thread)
  } catch (error) {
    console.error('[onboarding] seeding the handbook\'s demo comments failed', error)
  }

  return tutorialId
})

interface SeededThread extends TutorialThread {
  targetId: string
  targetContent: string
}

const seedThread = async (
  repo: Repo,
  {targetId, targetContent, quote, comment, replacement}: SeededThread,
): Promise<void> => {
  const anchor = recaptureAnchor(targetContent, targetContent.indexOf(quote), quote)
  if (!anchor) throw new Error(`tutorial thread quote is not plain text of its block: ${quote}`)
  await createThread(repo, {targetId, anchor, comment, replacement}, {description: 'seed tutorial comment'})
}

interface SeedContext {
  workspaceId: string
  /** Collects the nodes' demo threads, written once the pages are committed. */
  threads: SeededThread[]
}

/** A page's title is also its only alias. */
interface SeedPage {
  id: string
  title: string
  children: ReadonlyArray<TutorialNode>
}

const seedPage = async (
  repo: Repo,
  tx: Tx,
  context: SeedContext,
  page: SeedPage,
  orderKey: string,
): Promise<void> => {
  await tx.create({
    id: page.id,
    workspaceId: context.workspaceId,
    parentId: null,
    orderKey,
    content: page.title,
  })
  await repo.addTypeInTx(tx, page.id, PAGE_TYPE, { [aliasesProp.name]: [page.title] })
  await seedChildren(repo, tx, context, page.id, page.children)
}

const seedChildren = async (
  repo: Repo,
  tx: Tx,
  context: SeedContext,
  parentId: string,
  nodes: ReadonlyArray<TutorialNode>,
): Promise<void> => {
  if (nodes.length === 0) return
  const keys = keysBetween(null, null, nodes.length)
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]
    const id = node.id ?? uuidv4()
    await tx.create({
      id,
      workspaceId: context.workspaceId,
      parentId,
      orderKey: keys[i],
      content: node.content,
      properties: node.properties,
    })
    for (const [index, type] of (node.types ?? []).entries()) {
      await repo.addTypeInTx(tx, id, type, index === node.types!.length - 1 ? node.typeProperties : {})
    }
    if (node.thread) context.threads.push({...node.thread, targetId: id, targetContent: node.content})
    if (node.children && node.children.length > 0) {
      await seedChildren(repo, tx, context, id, node.children)
    }
  }
}
