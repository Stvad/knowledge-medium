import { useEffect, useState, useSyncExternalStore } from 'react'
import { Button } from '@/components/ui/button'
import { useSignOut, useUser } from '@/components/Login.js'
import type { FallbackProps } from 'react-error-boundary'
import { corruptErrorUserId } from '@/utils/localDbCorruption.js'
import { handoffErrorUserId, isLocalDbVfsHandoffError } from '@/data/localDbVfs.js'
import { LocalDbCorruptionFallback } from '@/components/util/LocalDbCorruptionFallback.js'
import { downloadLocalDbBackup, listWorkspacesOnDevice } from '@/utils/localDbRecovery.js'
import { recallRememberedWorkspace } from '@/utils/lastWorkspace.js'
import { buildAppHash, parseAppHash } from '@/utils/routing.js'
import {
  getLocalDbCorruptionSnapshot,
  subscribeLocalDbCorruption,
} from '@/data/localDbCorruptionSignal.js'

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/**
 * Bridges a RUNTIME local-DB corruption into the bootstrap ErrorBoundary. A
 * corrupt already-open DB surfaces inside the PowerSync sync worker, not as a
 * React render throw, so nothing would reach the boundary. Mounted as a sibling
 * of RepoProvider INSIDE the ErrorBoundary, this reads the latched signal and
 * throws it during render → BootstrapErrorFallback → LocalDbCorruptionFallback
 * (same Export + Reset flow as the open-time case). See localDbCorruptionSignal.
 */
export function LocalDbCorruptionSentinel(): null {
  const error = useSyncExternalStore(subscribeLocalDbCorruption, getLocalDbCorruptionSnapshot)
  if (error) throw error
  return null
}

export function FallbackComponent({error}: FallbackProps) {
  return <div>Something went wrong: {errorMessage(error)}</div>
}

// Top-level error fallback for bootstrap / app-shell failures. Anything that
// reaches here means we couldn't render the App at all — show a friendly UI
// with recovery actions instead of a blank screen or a raw stack trace.
//
// Reload is the cheap retry: if blocks for a recently-joined workspace
// finally arrived, the next bootstrap succeeds. Sign-out helps only with the
// session itself: the local database and the remembered workspace survive it,
// so a workspace that can't open fails again after signing back in. The way
// out of that is another workspace, chosen from the local list: forgetting the
// remembered one would open the default, which can be the broken one.
export function BootstrapErrorFallback({error}: FallbackProps) {
  // A corrupt local SQLite DB gets its own recovery UI (Export + Reset) — the
  // generic Reload/Sign out below can't fix a malformed file. See
  // localDbCorruption.ts for how the error is tagged at the DB-open boundary.
  const corruptUserId = corruptErrorUserId(error)
  if (corruptUserId !== null) {
    return <LocalDbCorruptionFallback userId={corruptUserId} detail={errorMessage(error)} />
  }

  // The storage-mode handoff failed. The data is intact and the usual cause is
  // another tab holding the file, so the generic screen's Sign out is a red
  // herring — it leaves the DB alone and reads as the escalation path.
  if (isLocalDbVfsHandoffError(error)) {
    return <LocalDbHandoffFallback detail={errorMessage(error)} userId={handoffErrorUserId(error)} />
  }

  return <GenericBootstrapErrorFallback error={error} />
}

/** The database backup, which works without an open connection. */
const useBackupExport = (userId: string | null) => {
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<string | null>(null)

  const handleExport = async () => {
    if (!userId) return
    setBusy(true)
    setStatus('Preparing download…')
    try {
      const {filename, size} = await downloadLocalDbBackup(userId)
      setStatus(`Download started for ${filename} (${(size / 1024 / 1024).toFixed(1)} MiB).`)
    } catch (err) {
      setStatus(`Couldn't export the database: ${errorMessage(err)}`)
    } finally {
      setBusy(false)
    }
  }
  return {busy, status, handleExport}
}

function LocalDbHandoffFallback({detail, userId}: {detail: string; userId: string | null}) {
  // Every one of these refusals leaves the user unable to open their database,
  // and some of them tell the user to take a backup — so offer the one action
  // that still works, rather than only Reload.
  const {busy, status, handleExport} = useBackupExport(userId)

  return (
    <div className="flex min-h-screen items-center justify-center px-6">
      <div className="w-full max-w-md space-y-4 rounded-lg border bg-card p-6 shadow-sm">
        <div className="space-y-1">
          <h1 className="text-lg font-semibold">Couldn&apos;t open your local database</h1>
          <p className="text-sm text-muted-foreground">
            Your notes are still on this device — this is about how they&apos;re stored, not the
            data itself.
          </p>
        </div>
        <pre className="max-h-32 overflow-auto rounded bg-muted p-2 text-xs text-muted-foreground">
          {detail}
        </pre>
        {userId && (
          <p className="text-sm text-muted-foreground">
            Close any other tabs of the app before exporting — a copy taken while another
            tab is writing can be inconsistent.
          </p>
        )}
        {status && <p className="text-sm text-muted-foreground">{status}</p>}
        <div className="flex gap-2">
          <Button onClick={() => window.location.reload()}>Reload</Button>
          {userId && (
            <Button variant="outline" onClick={handleExport} disabled={busy}>
              {busy ? 'Exporting…' : 'Export a backup'}
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}

/** The other workspaces on this device, empty until they load or when the
 *  database can't be read. */
const useOtherWorkspaces = (userId: string): readonly {id: string; name: string}[] => {
  const [others, setOthers] = useState<readonly {id: string; name: string}[]>([])
  useEffect(() => {
    let cancelled = false
    const failed = parseAppHash(window.location.hash).workspaceId ?? recallRememberedWorkspace()
    listWorkspacesOnDevice(userId)
      .then(all => { if (!cancelled) setOthers(all.filter(workspace => workspace.id !== failed)) })
      .catch(err => { console.warn('Could not list the workspaces on this device', err) })
    return () => { cancelled = true }
  }, [userId])
  return others
}

const openWorkspace = (workspaceId: string): void => {
  window.location.hash = buildAppHash(workspaceId)
  window.location.reload()
}

function GenericBootstrapErrorFallback({error}: {error: unknown}) {
  const signOut = useSignOut()
  const {id: userId} = useUser()
  const others = useOtherWorkspaces(userId)
  const {busy, status, handleExport} = useBackupExport(userId)

  const handleSignOut = async () => {
    try {
      await signOut()
    } catch (err) {
      console.error('Sign-out failed', err)
      window.location.reload()
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center px-6">
      <div className="w-full max-w-md space-y-4 rounded-lg border bg-card p-6 shadow-sm">
        <div className="space-y-1">
          <h1 className="text-lg font-semibold">Something went wrong</h1>
          <p className="text-sm text-muted-foreground">
            We couldn&apos;t open your workspace. Try reloading. Signing out keeps this
            device&apos;s data, so it won&apos;t fix a problem with the workspace itself.
          </p>
          <p className="text-sm text-muted-foreground">
            Don&apos;t clear this site&apos;s data in your browser: edits that aren&apos;t uploaded
            yet would be lost.
          </p>
        </div>
        <pre className="max-h-32 overflow-auto rounded bg-muted p-2 text-xs text-muted-foreground">
          {errorMessage(error)}
        </pre>
        {others.length > 0 && (
          <div className="space-y-2">
            <h2 className="text-sm font-medium">Open another workspace</h2>
            <div className="flex max-h-48 flex-col gap-1 overflow-y-auto">
              {others.map(workspace => (
                <Button key={workspace.id} variant="outline" onClick={() => openWorkspace(workspace.id)}>
                  <span className="truncate">{workspace.name}</span>
                </Button>
              ))}
            </div>
          </div>
        )}
        {status && <p className="text-sm text-muted-foreground">{status}</p>}
        <div className="flex flex-col gap-2 sm:flex-row">
          <Button onClick={() => window.location.reload()} className="flex-1">
            Reload
          </Button>
          <Button variant="outline" onClick={() => void handleExport()} disabled={busy} className="flex-1">
            {busy ? 'Exporting…' : 'Export a backup'}
          </Button>
          <Button variant="outline" onClick={() => void handleSignOut()} className="flex-1">
            Sign out
          </Button>
        </div>
      </div>
    </div>
  )
}
