/** Reading a page's rows ahead of a navigation. The mounted panel says how, as
 *  it alone knows the property display it draws with; whoever changes its
 *  content says when: before the write that shows the page, since the main
 *  thread is too busy to take answers once the page renders. */

/** Never returns a promise: on a single connection, a caller that awaited these
 *  reads inside its write transaction would wait for itself. */
type ReadAhead = (blockId: string) => void

const readAheadByPanel = new Map<string, ReadAhead>()

/** Returns the unregister function. A remount may register before the
 *  outgoing mount unregisters, so that removes only its own. */
export const registerPanelReadAhead = (panelId: string, readAhead: ReadAhead): (() => void) => {
  readAheadByPanel.set(panelId, readAhead)
  return () => {
    if (readAheadByPanel.get(panelId) === readAhead) readAheadByPanel.delete(panelId)
  }
}

/** Starts the reads for `blockId`, about to be shown in `panelId`. Nothing for
 *  a panel that is not mounted. */
export const readAheadInPanel = (panelId: string, blockId: string): void =>
  readAheadByPanel.get(panelId)?.(blockId)
