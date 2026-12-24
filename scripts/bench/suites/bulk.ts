/** Operations over many rows: paste, import, copy, delete, undo, edits to a
 *  selection, rows arriving from sync, and reopening a workspace. */

import type {Suite} from '../core/suite.js'
import {withBulk} from './bulk/context.js'
import {gestureCases} from './bulk/gestures.js'
import {reopenCases} from './bulk/reopen.js'
import {syncCases} from './bulk/sync.js'

const bulk: Suite = async options => [
  ...await withBulk(options, async context => {
    await gestureCases(context)
    await syncCases(context)
  }),
  ...await reopenCases(options),
]

export default bulk
