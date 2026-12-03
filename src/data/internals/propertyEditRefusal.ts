export type PropertyEditRefusalReason = 'read-only' | 'resolve-in-outline' | 'would-change-stored-value' | 'invalid-text'

/** A property write refused before it changed anything; its message is for the user. */
export class PropertyEditRefusedError extends Error {
  constructor(readonly reason: PropertyEditRefusalReason, message: string) {
    super(message)
    this.name = 'PropertyEditRefusedError'
  }
}
