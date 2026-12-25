import { vi } from 'vitest'

/** Open whatever file picker `openPicker` clicks, and hold it: the returned
 *  function delivers a file with `content` as the user's choice. */
export const holdFilePicker = async (openPicker: () => unknown): Promise<(content: string) => void> => {
  const inputs: HTMLInputElement[] = []
  const click = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
    inputs.push(this)
  })
  try {
    await openPicker()
  } finally {
    click.mockRestore()
  }
  const [input] = inputs
  if (!input) throw new Error('no file picker was opened')
  return content => {
    Object.defineProperty(input, 'files', {value: [new File([content], 'import.json')]})
    input.dispatchEvent(new Event('change'))
  }
}
