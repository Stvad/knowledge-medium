/** Names of the cases `app.ts` runs, for the suite that starts it. */
export const APP_CASES = [
  'markdown', 'actions', 'actions-overridden', 'key-matchers',
  'app/open-page', 'app/move-focus', 'app/edit-row', 'app/press-unbound-key',
] as const

export type AppCase = typeof APP_CASES[number]

export interface AppRequest {
  blocks: number
  reps: number
  cases: AppCase[]
}
