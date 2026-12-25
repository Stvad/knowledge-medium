/** Takes the collection of unheld query handles off its timer. A handle nobody
 *  holds is still walked by every write until it is collected, so counts would
 *  depend on how long ago it was let go.
 *
 *  Both functions also run in the browser, sent as source: they name nothing
 *  outside themselves. */

import type {HandleStore, HandleStoreOptions} from '@/data/internals/handleStore.js'

/** Private to the store and its handles. */
interface Inside {
  schedule: HandleStoreOptions['schedule']
  handles: Map<string, {refCount: number; dispose(): void}>
}

/** From now on only {@link dropUnheldHandles} collects. */
export const holdHandles = (store: HandleStore): void => {
  (store as unknown as Inside).schedule = () => () => {}
}

/** What the store's own timer does, seconds after the last holder let go. */
export const dropUnheldHandles = (store: HandleStore): void => {
  for (const handle of [...(store as unknown as Inside).handles.values()]) if (handle.refCount === 0) handle.dispose()
}
