import { vi } from 'vitest'

/** Run the gesture that opens a file picker and hold the picker open: `choose`
 *  is the user picking `file`, and `gesture` is what the gesture returned.
 *  Throws if no picker opened. */
export const holdFilePicker = <T>(openPicker: () => T): {choose: (file: File) => void; gesture: T} => {
  const inputs: HTMLInputElement[] = []
  const click = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
    inputs.push(this)
  })
  let gesture: T
  try {
    gesture = openPicker()
  } finally {
    click.mockRestore()
  }
  const [input] = inputs
  if (!input) throw new Error('no file picker was opened')
  return {
    gesture,
    choose: file => {
      Object.defineProperty(input, 'files', {value: [file]})
      input.dispatchEvent(new Event('change'))
    },
  }
}
