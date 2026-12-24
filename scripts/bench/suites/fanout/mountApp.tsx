/** Mounts the real app in Node on a happy-dom window, so a suite measures the
 *  handles, queries and row subscriptions an open page holds rather than a
 *  hand-kept list of them.
 *
 *  Nothing is laid out: every row of a page counts as on screen. Import this
 *  module only after {@link installDom} has run, since app modules read `window` when
 *  they load. */

import {Profiler, Suspense} from 'react'
import {createRoot} from 'react-dom/client'
import {PowerSyncContext} from '@powersync/react'
import type {CommonPowerSyncDatabase} from '@powersync/common'
import App from '@/App.js'
import {prepareInitialLayout} from '@/bootstrap/initialLayout.js'
import type {Block} from '@/data/block.js'
import {getPluginPrefsBlock} from '@/data/stateBlocks.js'
import {writeOverridesCache} from '@/extensions/overridesCache.js'
import {staticAppExtensions} from '@/extensions/staticAppExtensions.js'
import {resolveAppRuntimeSync} from '@/facets/resolveAppRuntime.js'
import {extensionsOverridesProp, extensionsPrefsType} from '@/plugins/extensions-settings/config.js'
import {Login} from '@/components/Login.js'
import {RepoContext} from '@/context/repo.js'
import type {Repo} from '@/data/repo.js'
import {setModePin} from '@/sync/keys/modePin.js'
import {settleRepo} from '../../fixture/graph.js'

export interface MountedApp {
  /** The rows holding each panel's focus and scroll state, left to right. */
  panels: readonly Block[]
  /** React commits so far. */
  commits: () => number
  /** Resolves once the Repo is at rest, `busy` is false and React has stopped
   *  committing. */
  settle: (busy: () => boolean) => Promise<void>
  unmount: () => void
}

/** Opens `blockIds` side by side, one panel each. `before` runs once the app's
 *  properties are defined and nothing is rendered. */
export const mountApp = async (
  repo: Repo, workspaceId: string, blockIds: readonly string[], before: () => Promise<void>,
): Promise<MountedApp> => {
  window.location.hash = `#${[workspaceId, ...blockIds].join('/')}`
  setModePin(repo.user.id, workspaceId, 'plaintext')
  // Its mounts open the app's own OPFS database. The override's definition is
  // the app runtime's, which the provider installs only once it renders.
  repo.setFacetRuntime(resolveAppRuntimeSync(staticAppExtensions({repo}), {
    overrides: new Map(), context: {repo, workspaceId, safeMode: false},
  }))
  await repo.whenPropertyDefinitionsReady(workspaceId)
  const extensions = await getPluginPrefsBlock(repo, workspaceId, repo.user, extensionsPrefsType)
  const overrides = new Map([['system:attachments', false]])
  await extensions.set(extensionsOverridesProp, overrides)
  writeOverridesCache(workspaceId, overrides)
  await before()
  const layout = await prepareInitialLayout(repo, false)
  if (layout.kind !== 'ready') throw new Error(`The workspace opened ${layout.kind}`)
  const panels = await repo.query.childIds({id: layout.layoutSessionBlock.id, propertyChildren: 'none'}).load()
  if (panels.length !== blockIds.length) throw new Error(`Opened ${panels.length} panels for ${blockIds.length} pages`)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  let commits = 0
  root.render(
    <Profiler id="app" onRender={() => { commits++ }}>
      <Suspense fallback={null}>
        <Login>
          <RepoContext value={repo}>
            <PowerSyncContext value={repo.db as unknown as CommonPowerSyncDatabase}>
              <Suspense fallback={null}><App/></Suspense>
            </PowerSyncContext>
          </RepoContext>
        </Login>
      </Suspense>
    </Profiler>,
  )
  return {
    panels: panels.map(id => repo.block(id)),
    commits: () => commits,
    settle: async busy => {
      for (let [quiet, seen] = [0, -1]; quiet < 2;) {
        await settleRepo(repo)
        quiet = !busy() && commits === seen ? quiet + 1 : 0
        seen = commits
      }
    },
    unmount: () => { root.unmount(); host.remove() },
  }
}
