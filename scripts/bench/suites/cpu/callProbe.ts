import type {Probe} from '../../core/measure.js'

/** Counts calls a case instruments itself. */
export class CallProbe implements Probe {
  private counts: Record<string, number> = {}

  start(): void { this.counts = {} }
  stop(): Record<string, number> { return this.counts }
  add(name: string, n = 1): void { this.counts[name] = (this.counts[name] ?? 0) + n }
}
