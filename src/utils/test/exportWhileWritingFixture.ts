import {dbFilenameForUser} from '@/data/localDbStorage'
import {exportRawSqliteDbToFile} from '@/utils/exportSqliteDb'

const TABLE = 'export_probe'
const COPY_NAME = 'export-probe-copy.db'
const ROWS_PER_WRITE = 100
const activeRepo = () => {
  const repo = window.__omniliner?.repo
  if (!repo) throw new Error('The app has no repo')
  return repo
}

const writeRows = (phase: 'before' | 'during', rows: number) => activeRepo().db.writeTransaction(async tx => {
  await tx.execute(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     INSERT INTO ${TABLE} (phase, filler) SELECT ?, randomblob(3000) FROM n`, [rows, phase])
  // Rows from before the copy change too: pages the copy has yet to read.
  await tx.execute(`UPDATE ${TABLE} SET filler = randomblob(3000) WHERE id <= ? AND phase = 'before'`, [rows])
})

/** A destination that takes one chunk and no more until `release` settles. */
const stallingAfterFirstChunk = (
  handle: FileSystemFileHandle, onStalled: () => void, release: Promise<void>,
): FileSystemFileHandle => ({
  name: handle.name,
  createWritable: async () => {
    const writable = await handle.createWritable()
    const writer = writable.getWriter()
    let chunks = 0
    return new WritableStream<Uint8Array<ArrayBuffer>>({
      write: async chunk => {
        await writer.write(chunk)
        if (++chunks === 1) { onStalled(); await release }
      },
      close: () => writer.close(),
      abort: reason => writer.abort(reason),
    })
  },
} as unknown as FileSystemFileHandle)

const toBase64 = async (blob: Blob): Promise<string> => {
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error ?? new Error('unreadable copy'))
    reader.readAsDataURL(blob)
  })
  return url.slice(url.indexOf(',') + 1)
}

let finish: (() => Promise<string>) | undefined

/** Starts exporting the app's database into a file that stops accepting bytes
 *  after the first chunk, and resolves once it has. */
export async function startStalledExport(rowsBefore: number): Promise<void> {
  const repo = activeRepo()
  await repo.db.execute(`CREATE TABLE IF NOT EXISTS ${TABLE} (id INTEGER PRIMARY KEY, phase TEXT, filler BLOB)`)
  await writeRows('before', rowsBefore)

  const root = await navigator.storage.getDirectory()
  const handle = await root.getFileHandle(COPY_NAME, {create: true})
  let release = () => {}
  const released = new Promise<void>(resolve => { release = resolve })
  await new Promise<void>((stalled, failed) => {
    const exporting = exportRawSqliteDbToFile(repo, stallingAfterFirstChunk(handle, stalled, released))
    exporting.catch(failed)
    finish = async () => {
      release()
      await exporting
      return toBase64(await handle.getFile())
    }
  })
}

/** Commits rows in this tab and returns how many it then reads back, from
 *  either tab. */
export async function writeDuringCopy(rows: number): Promise<number> {
  for (let written = 0; written < rows; written += ROWS_PER_WRITE) await writeRows('during', ROWS_PER_WRITE)
  return (await activeRepo().db.get<{n: number}>(`SELECT count(*) AS n FROM ${TABLE} WHERE phase = 'during'`)).n
}

/** Lets the copy go on; its bytes, in base64. */
export async function finishStalledExport(): Promise<string> {
  if (!finish) throw new Error('No export was started in this tab')
  return finish()
}

let second: Promise<Blob> | undefined

/** Starts another export in this tab, which has to wait for the stalled one. */
export async function startSecondExport(): Promise<void> {
  const root = await navigator.storage.getDirectory()
  const handle = await root.getFileHandle(`second-${COPY_NAME}`, {create: true})
  second = exportRawSqliteDbToFile(activeRepo(), handle).then(() => handle.getFile())
  second.catch(() => {})
}

export async function finishSecondExport(): Promise<string> {
  if (!second) throw new Error('No second export was started in this tab')
  return toBase64(await second)
}

/** Stops an export whose destination never answers, and resolves to what it
 *  rejected with. */
export async function stopExportIntoDeadDestination(): Promise<string> {
  const stop = new AbortController()
  let onWrite = () => {}
  const writing = new Promise<void>(resolve => { onWrite = resolve })
  const dead = {
    name: 'dead.db',
    createWritable: async () => new WritableStream({write: () => { onWrite(); return new Promise<void>(() => {}) }}),
  } as unknown as FileSystemFileHandle
  const exporting = exportRawSqliteDbToFile(activeRepo(), dead, {signal: stop.signal})
  await Promise.race([writing, exporting])
  stop.abort(new Error('stopped'))
  return exporting.then(() => 'exported', (error: Error) => error.message)
}

/** A digest of the main database file, without its write-ahead sidecars. */
export async function mainFileDigest(): Promise<string> {
  const root = await navigator.storage.getDirectory()
  const file = await (await root.getFileHandle(dbFilenameForUser(activeRepo().user.id))).getFile()
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer())
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}
