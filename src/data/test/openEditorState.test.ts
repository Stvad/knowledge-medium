import { describe, expect, it } from 'vitest'
import type { Block } from '@/data/block'
import { storeTypedEdit, typeEdit, unstoredEdit } from '@/data/openEditorState'

describe('storeTypedEdit', () => {
  it('leaves an edit its write refused unstored', async () => {
    const block = {} as Block
    const edit = typeEdit(block, 'typed')
    await storeTypedEdit(block, edit, async () => false)
    expect(edit.stored).toBe(false)
    expect(unstoredEdit(block)).toBeUndefined()
  })
})
