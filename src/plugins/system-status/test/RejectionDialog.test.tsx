// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useEffect, useState } from 'react'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { ChangeScope } from '@/data/api'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { RejectionDialog } from '../RejectionDialog'

const shared = vi.hoisted(() => ({db: undefined as unknown as TestDb['db']}))
vi.mock('@powersync/react', () => ({
  usePowerSync: () => shared.db,
  useQuery: (sql: string) => {
    const [data, setData] = useState<unknown[]>([])
    useEffect(() => { void shared.db.getAll(sql).then(setData) }, [sql])
    return {data}
  },
}))

let fixture: TestDb
beforeAll(async () => { fixture = await createTestDb(); shared.db = fixture.db })
afterAll(async () => { await fixture.cleanup() })
beforeEach(async () => {
  await resetTestDb(fixture.db)
  // One refused transaction of two creates, the first of which is gone here since.
  const {repo} = createTestRepo({db: fixture.db})
  repo.setActiveWorkspaceId('ws')
  await repo.tx(async tx => {
    await tx.create({id: 'gone', workspaceId: 'ws', parentId: null, orderKey: 'a0', content: 'gone text'})
    await tx.create({id: 'here', workspaceId: 'ws', parentId: null, orderKey: 'a1', content: 'kept text'})
  }, {scope: ChangeScope.BlockDefault})
  await fixture.db.execute(`INSERT INTO ps_crud_rejected (original_id, tx_id, data, error_code, error_message, rejected_at)
    SELECT id, tx_id, data, 'P0002', 'missing block ids', 7 FROM ps_crud ORDER BY id`)
  await fixture.db.execute('DELETE FROM ps_crud')
  await fixture.db.execute(`DELETE FROM blocks WHERE id = 'gone'`)
})
afterEach(cleanup)

const cardOf = async (id: string) => (await screen.findByText(`PUT blocks ${id}`)).closest<HTMLElement>('.rounded-md')!
const button = (card: HTMLElement, name: string) =>
  [...card.querySelectorAll('button')].find(({textContent}) => textContent === name)!

it('warns that a dismissal discards the only copy, for a block that is no longer on this device', async () => {
  render(<RejectionDialog open onOpenChange={() => {}}/>)
  const [gone, here] = [await cardOf('gone'), await cardOf('here')]
  await waitFor(() => expect(button(gone, 'Dismiss').title).toContain('discards the only copy'))
  expect(button(here, 'Dismiss').title).not.toContain('discards')
})

it('says, on each change a retry kept, why it stayed', async () => {
  render(<RejectionDialog open onOpenChange={() => {}}/>)
  const [gone, here] = [await cardOf('gone'), await cardOf('here')]
  fireEvent.click(button(here, 'Retry'))
  await waitFor(() => expect(gone.textContent).toContain("block gone is not in this device's blocks"))
  expect(here.textContent).not.toContain("is not in this device's blocks")
  expect(await fixture.db.getAll('SELECT id FROM ps_crud')).toHaveLength(1)
})
