/** Operations over many rows: paste, import, copy, deletion of a quoted page,
 *  edits to a selection, rows arriving from sync, and reopening a workspace.
 *  Nothing is on screen: `fanout` has what these wake there. */

import type {Suite} from '../core/suite.js'
import {withRepo} from '../fixture/graph.js'
import {gestureCases} from './bulk/gestures.js'
import {reopenCases} from './bulk/reopen.js'
import {syncCases} from './bulk/sync.js'

const bulk: Suite = async bench => {
  await withRepo({blocks: bench.blocks, observer: true}, async open => {
    await gestureCases(bench, open)
    await syncCases(bench, open)
  })
  await reopenCases(bench)
}

export default bulk
