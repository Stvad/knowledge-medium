/** What this process must undo however it ends: normally, by a throw, or by a
 *  signal. */

let steps: (() => void)[] = []
let installed = false

const undoAll = (): void => {
  for (const step of steps.reverse()) {
    try { step() } catch (error) { console.error('bench teardown:', error) }
  }
}

/** Runs the steps after every exit listener added so far. Call it once a
 *  library has added one that must go first, as Playwright's, which kills the
 *  browser whose profile a step deletes. */
export const undoLast = (): void => {
  process.off('exit', undoAll)
  process.on('exit', undoAll)
}

const install = (): void => {
  installed = true
  undoLast()
  // Without a listener a signal ends the process with no `exit` event.
  for (const [signal, code] of [['SIGHUP', 129], ['SIGINT', 130], ['SIGTERM', 143]] as const) {
    process.on(signal, () => process.exit(code))
  }
}

/** Registers a synchronous step, last registered first run. Returns its removal. */
export const atExit = (step: () => void): (() => void) => {
  if (!installed) install()
  steps.push(step)
  return () => { steps = steps.filter(other => other !== step) }
}
