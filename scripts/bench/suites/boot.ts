/**
 * Loading the app: a returning visit, one that lands on a long page, one on a
 * slow processor, and the first visit of a browser that has never opened it.
 *
 * `painted.*` is what had happened when the page's own text and one more row
 * were on screen; `settled.*` is the whole boot, up to the app's `interactive`.
 */

import {withSession} from '../browser/session.js'
import type {MeasureOptions} from '../core/measure.js'
import type {Suite} from '../core/suite.js'
import {BootProbe, forgetApp, interactive, load, scriptUse} from './boot/load.js'
import {installBootRecorder} from './boot/recorder.js'

/** About a mid-range phone, against a desktop. */
const SLOW_CPU = 4

const boot: Suite = ({blocks, run}) => withSession(blocks, async session => {
  const {page, cdp, manifest} = session
  const {origin} = new URL(page.url())
  const probe = new BootProbe(session)
  await page.addInitScript(installBootRecorder)
  const measured = async (options: Omit<MeasureOptions<void>, 'probes' | 'settle' | 'warmup'>) => {
    let loaded = false
    await run<void>({
      reps: 3,
      ...options,
      // Queries race the definitions they read through, and one that loses is
      // sent again.
      steady: () => false,
      warmup: 0,
      probes: [probe],
      run: async () => {
        await options.run()
        loaded = true
      },
      settle: async () => {
        if (loaded) await interactive(session)
        loaded = false
      },
    })
  }
  const visit = (blockId: string) => ({
    run: () => load(page, `${origin}/#${manifest.workspaceId}/${blockId}`),
    landed: () => session.shows(blockId),
  })

  await measured({id: 'return-visit', what: 'Reload on an ordinary page', ...visit(manifest.page)})
  await measured({id: 'return-visit-daily-note', what: 'Reload on the latest daily note', ...visit(manifest.days.at(-1)![1])})
  await measured({id: 'return-visit-long-page', what: 'Reload on a page of 1,500 blocks', ...visit(manifest.longPage)})
  await cdp.send('Emulation.setCPUThrottlingRate', {rate: SLOW_CPU})
  await measured({id: 'return-visit-slow-cpu', what: `Reload on an ordinary page, main thread slowed ${SLOW_CPU} times`, reps: 2, ...visit(manifest.page)})
  await cdp.send('Emulation.setCPUThrottlingRate', {rate: 1})

  let used = {files: 0, total: 0, run: 0}
  await run({
    id: 'script-use', what: 'Characters of script loaded and run by first content', reps: 1, warmup: 0,
    // Which functions run is a matter of frames; which files load is not.
    probes: [{start: () => {}, stop: () => ({scriptFiles: used.files, loadedKb: Math.round(used.total / 1000)}), gauges: () => ({runKb: used.run / 1000})}],
    prepare: visit(manifest.page).run,
    run: async () => { used = await scriptUse(session) },
    landed: () => used.run > 0,
  })

  // Last: it deletes the profile's graph.
  await measured({
    id: 'first-visit',
    what: 'Open the app in a browser that has never stored anything for it',
    reps: 2,
    prepare: () => forgetApp(session),
    run: () => load(page, `${origin}/`),
  })
})

export default boot
