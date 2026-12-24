import {exportRawSqliteDbToFile} from '@/utils/exportSqliteDb'

const TABLE = 'export_probe'
const COPY_NAME = 'export-probe-copy.db'
/** Enough rows of a page each to fill both files of the write-ahead log, so the
 *  writer looks for a checkpoint to run several times over. */
const ROWS_DURING_COPY = 4_000
const ROWS_PER_WRITE = 100

const activeRepo = () => {
  const repo = window.__omniliner?.repo
  if (!repo) throw new Error('The app has no repo')
  return repo
}

const writeRows = (phase: string, rows: number) => activeRepo().db.writeTransaction(async tx => {
  await tx.execute(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     INSERT INTO ${TABLE} (phase, filler) SELECT ?, randomblob(3000) FROM n`, [rows, phase])
  // Rows from before the copy change too: pages the copy has yet to read.
  await tx.execute(`UPDATE ${TABLE} SET filler = randomblob(3000) WHERE id <= ? AND phase = 'before'`, [rows])
})

export interface ExportWhileWritingResult {
  /** Rows committed, and read back, while the copy stood still. */
  rowsDuringCopy: number
  /** The copy's bytes, in base64. */
  copy: string
}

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

/** Exports the app's database into a file that stops accepting bytes after the
 *  first chunk, writes to the database meanwhile, then lets the copy finish. */
export async function exportWhileWriting(): Promise<ExportWhileWritingResult> {
  const repo = activeRepo()
  await repo.db.execute(`CREATE TABLE IF NOT EXISTS ${TABLE} (id INTEGER PRIMARY KEY, phase TEXT, filler BLOB)`)
  await writeRows('before', 2_000)

  const root = await navigator.storage.getDirectory()
  const handle = await root.getFileHandle(COPY_NAME, {create: true})
  let release = () => {}
  const released = new Promise<void>(resolve => { release = resolve })
  let exporting: Promise<unknown> | undefined
  await new Promise<void>((stalled, failed) => {
    exporting = exportRawSqliteDbToFile(repo, stallingAfterFirstChunk(handle, stalled, released))
    exporting.catch(failed)
  })
  try {
    for (let rows = 0; rows < ROWS_DURING_COPY; rows += ROWS_PER_WRITE) await writeRows('during', ROWS_PER_WRITE)
    const {n} = await repo.db.get<{n: number}>(`SELECT count(*) AS n FROM ${TABLE} WHERE phase = 'during'`)
    release()
    await exporting
    return {rowsDuringCopy: n, copy: await toBase64(await handle.getFile())}
  } finally {
    release()
  }
}
