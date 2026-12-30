import { dbFilenameForUser } from '@/data/localDbStorage.js'
import { appEffectsFacet, type AppEffect } from '@/extensions/core.js'
import { startHiddenTabPause } from '@/utils/hiddenTabPause.js'

const hiddenTabPauseEffect: AppEffect = {
  id: 'hidden-tab-pause',
  start: ({repo}) => startHiddenTabPause({dbFilename: dbFilenameForUser(repo.user.id), repo}),
}

export const hiddenTabPauseExtension = appEffectsFacet.of(hiddenTabPauseEffect, {source: 'kernel'})
