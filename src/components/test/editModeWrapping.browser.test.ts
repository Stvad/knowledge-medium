import type {Browser, Locator} from 'playwright'
import {afterAll, beforeAll, expect, it} from 'vitest'
import {
  APP_BOOT_WAIT_MS,
  APP_COLD_BOOT_WAIT_MS,
  APP_WARM_UP_TIMEOUT_MS,
  fixtureModule,
  launchChromium,
  openApp,
} from '@/test/browserApp'

const fixtureCall = fixtureModule<typeof import('./editModeWrappingFixture')>('/src/components/test/editModeWrappingFixture.ts')

const PROSE = 'The harbour was quiet in the early morning, and the boats that had come in overnight sat low in the water. '
  + 'Nobody had unloaded them yet, so the smell of salt and diesel hung over the whole length of the pier.'

/** Steps smaller than a space, so at some of them a line's last word fits and
 *  the space after it doesn't. */
const VIEWPORT_WIDTHS = Array.from({length: 40}, (_, step) => 560 + step * 2)

let browser: Browser | undefined

const openRow = async (content: string, {tagged = false, bootWaitMs}: {tagged?: boolean; bootWaitMs?: number} = {}) => {
  if (!browser) throw new Error('Chromium did not start')
  const page = await openApp(browser, {
    user: {id: 'wrapping-fixture', name: 'Wrapping Tester'},
    context: {viewport: {width: VIEWPORT_WIDTHS[0], height: 800}},
    bootWaitMs,
  })
  const id = await fixtureCall(page, 'seedRow', content, tagged)
  const row = page.locator(`[data-panel-active="true"] [data-block-shell][data-block-id="${id}"]`).first()
  await row.locator('.block-read-text').waitFor({timeout: 10_000})
  if (tagged) await row.getByRole('group', {name: 'Block types'}).waitFor({timeout: 10_000})
  await page.evaluate(() => document.fonts.ready.then(() => undefined))
  return {page, row}
}

const edit = async (row: Locator) => {
  await row.locator('.block-content').first().click({timeout: 10_000})
  await row.locator('.cm-content').waitFor({timeout: 10_000})
}

/** Every word and where the row draws it, one text for each viewport width. */
const wordPlaces = async (row: Locator, textSelector: string) => {
  const places: string[] = []
  for (const width of VIEWPORT_WIDTHS) {
    await row.page().setViewportSize({width, height: 800})
    places.push(await row.locator(textSelector).first().evaluate(async element => {
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      const shell = element.closest('[data-block-shell]')!.getBoundingClientRect()
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
      const words: string[] = []
      while (walker.nextNode()) {
        const node = walker.currentNode as Text
        for (const {index, 0: word} of node.data.matchAll(/\S+/g)) {
          const range = new Range()
          range.setStart(node, index)
          range.setEnd(node, index + word.length)
          const {left, top} = range.getBoundingClientRect()
          words.push(`${word}@${Math.round(left - shell.left)},${Math.round(top - shell.top)}`)
        }
      }
      return `${Math.round(shell.height)}px high: ${words.join(' ')}`
    }))
  }
  return places
}

beforeAll(async () => {
  browser = await launchChromium()
  await (await openRow('warm up', {bootWaitMs: APP_COLD_BOOT_WAIT_MS})).page.close()
}, APP_WARM_UP_TIMEOUT_MS)

afterAll(() => browser?.close())

it.each<{text: string; content: string; tagged?: boolean}>([
  {text: 'prose', content: PROSE},
  {text: 'a row with a type chip', content: PROSE, tagged: true},
  {text: 'a double space', content: PROSE.replaceAll(' ', '  ')},
  {text: 'a token too long for a line', content: `See ${'abcdefghij'.repeat(15)} for more. ${PROSE}`},
])('entering edit mode moves no word of $text', async ({content, tagged}) => {
  const {page, row} = await openRow(content, {tagged})
  try {
    const read = await wordPlaces(row, '.block-read-text')
    expect(new Set(read).size).toBeGreaterThan(1)
    await edit(row)
    expect(await wordPlaces(row, '.cm-content')).toEqual(read)
  } finally {
    await page.close()
  }
}, APP_BOOT_WAIT_MS + 60_000)

it('wrapped lines of a right-aligned table cell end at one edge', async () => {
  const words = 'several plain words that wrap onto many short lines '.repeat(6)
  const {page, row} = await openRow(`| a | b |\n|---:|---|\n| ${words}| ${words}|`)
  try {
    const ends = await row.locator('.markdown-table td').first().evaluate(cell => {
      const lineEnds = new Map<number, number>()
      const text = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT).nextNode() as Text
      for (const {index, 0: word} of text.data.matchAll(/\S+/g)) {
        const range = new Range()
        range.setStart(text, index)
        range.setEnd(text, index + word.length)
        const {right, top} = range.getBoundingClientRect()
        lineEnds.set(Math.round(top), Math.max(right, lineEnds.get(Math.round(top)) ?? 0))
      }
      return [...lineEnds.values()]
    })
    expect(ends.length).toBeGreaterThan(2)
    expect(Math.max(...ends) - Math.min(...ends)).toBeLessThan(1)
  } finally {
    await page.close()
  }
}, APP_BOOT_WAIT_MS + 60_000)
