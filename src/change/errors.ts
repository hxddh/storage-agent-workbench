export type ChangeErrorCode =
  | 'invalid'
  | 'not_found'
  /** The target is not what the caller last saw. */
  | 'conflict'
  /** Nothing would change. */
  | 'noop'
  | 'unreadable'
  | 'unsupported'
  /** It would break a goal. */
  | 'goal'
  | 'confirm_required'
  /** Already applied, rejected, expired or cannot be undone. */
  | 'state'

export class ChangeError extends Error {
  constructor(
    readonly code: ChangeErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'ChangeError'
  }
}
