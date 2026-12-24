import type {CaseResult} from './report.js'
import type {SqlProbe} from './sqlProbe.js'

export interface SuiteOptions {
  /** Approximate size of the graph to measure against. */
  blocks: number
  reps: number
  /** Prints the statements the case's last repetition sent, under `--explain`. */
  explain: (caseId: string, sql: SqlProbe) => void
  /** Runs only the cases whose id contains this. */
  only: (caseId: string) => boolean
}

export type Suite = (options: SuiteOptions) => Promise<CaseResult[]>
