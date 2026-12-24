/**
 * Loading the app: a returning visit, one that lands on a long page, one on a
 * slow processor, and the first visit of a browser that has never opened it.
 *
 * `painted.*` is what had happened when the page's own text and one more row
 * were on screen; `settled.*` is the whole boot, up to the app's `interactive`.
 */

import {withSession} from '../browser/session.js'
import {measure, type MeasureOptions} from '../core/measure.js'
import type {CaseResult} from '../core/report.js'
import type {Suite} from '../core/suite.js'
import {BootProbe, forgetApp, interactive, load, scriptUse} from './boot/load.js'
import {installBootRecorder} from './boot/recorder.js'

/** About a mid-range phone, against a desktop. */
const SLOW_CPU = 4

const boot: Suite = ({blocks, reps, only, explain}) => withSession(blocks, async session => {
  const {page, cdp, manifest} = session
  const {origin} = new URL(page.url())
  const cases: CaseResult[] = []
  const probe = new BootProbe(session)
  await page.addInitScript(installBootRecorder)
  const add = async (name: string, options: Omit<MeasureOptions<void>, 'id' | 'probes' | 'settle'>) => {
    const id = `boot/${name}`
    if (!only(id)) return
    let loaded = false
    cases.push(await measure<void>({
      warmup: 0,
      ...options,
      id,
      reps: Math.min(reps, options.reps ?? 3),
      probes: [probe],
      run: async () => {
        await options.run()
        loaded = true
      },
      settle: async () => {
        if (loaded) await interactive(session)
        loaded = false
      },
    }))
    explain(id, probe)
  }
  const visit = (blockId: string) => () => load(page, `${origin}/#${manifest.workspaceId}/${blockId}`)

  await add('return-visit', {what: 'Reload on an ordinary page', run: visit(manifest.page)})
  // More repetitions: the title arrives at one of two times, 300 ms apart, by
  // whether React throttles its reveal.
  await add('return-visit-daily-note', {what: 'Reload on the latest daily note', reps: 5, run: visit(manifest.days.at(-1)![1])})
  await add('return-visit-long-page', {what: 'Reload on a page of 1,500 blocks', run: visit(manifest.longPage)})
  await cdp.send('Emulation.setCPUThrottlingRate', {rate: SLOW_CPU})
  await add('return-visit-slow-cpu', {what: `Reload on an ordinary page, main thread slowed ${SLOW_CPU} times`, reps: 2, run: visit(manifest.page)})
  await cdp.send('Emulation.setCPUThrottlingRate', {rate: 1})

  if (only('boot/script-use')) {
    await visit(manifest.page)()
    cases.push(await measure({
      id: 'boot/script-use', what: 'Characters of script loaded and run by first content', reps: 1, warmup: 0,
      probes: [{start: () => {}, stop: async () => {
        const {total, run} = await scriptUse(session)
        return {loadedKb: Math.round(total / 1000), runKb: Math.round(run / 1000)}
      }}],
      run: () => {},
    }))
  }

  // Last: it deletes the profile's graph.
  await add('first-visit', {
    what: 'Open the app in a browser that has never stored anything for it',
    reps: 2,
    prepare: () => forgetApp(session),
    run: () => load(page, `${origin}/`),
  })
  return cases
})

export default boot
