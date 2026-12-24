import type {CaseResult} from './report.js'
import type {SqlProbe} from './sqlProbe.js'

export interface SuiteOptions {
  /** Approximate size of the graph to measure against. */
  blocks: number
  reps: number
  /** Under `--explain`, prints the statements the case's last repetition sent,
   *  then `notes`, a line each. */
  explain: (caseId: string, sql: Pick<SqlProbe, 'statements'>, notes?: readonly string[]) => void
  /** Runs only the cases whose id contains this. */
  only: (caseId: string) => boolean
}

export type Suite = (options: SuiteOptions) => Promise<CaseResult[]>
