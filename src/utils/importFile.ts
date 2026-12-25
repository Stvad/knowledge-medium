import type { Repo } from '@/data/repo'
import { activeWorkspaceIdPreferringHash } from '@/utils/navigation.js'
import { showError } from '@/utils/toast.js'

/** Ask for a file to import and hand its text to `run`, with the workspace open
 *  when the user asked: another can open while the picker is up. */
export const pickImportFile = (
  repo: Repo, {accept, noWorkspace}: {accept: string; noWorkspace: string},
  run: (text: string, workspaceId: string) => Promise<void>,
): void => {
  const workspaceId = activeWorkspaceIdPreferringHash(repo)
  if (!workspaceId) {
    showError(noWorkspace)
    return
  }
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = accept
  input.onchange = async () => {
    const file = input.files?.[0]
    if (file) await run(await file.text(), workspaceId)
  }
  input.click()
}
