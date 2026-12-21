import type { DetailRef, Revision, SourceLocation } from './common'
import type { SettingDiagnostic } from './settings'

export type ApiErrorCode =
  | 'VALIDATION_ERROR'
  | 'NOT_FOUND'
  | 'PERMISSION_DENIED'
  | 'CONFLICT'
  | 'BLOCKED'
  | 'UNAVAILABLE'
  | 'INTERNAL_ERROR'

export interface ApiErrorDetails {
  target?: DetailRef
  currentRevision?: Revision
  location?: SourceLocation
  settingsDiagnostics?: SettingDiagnostic[]
}

export class ApiError extends Error {
  override readonly name = 'ApiError'

  constructor(
    readonly code: ApiErrorCode,
    message: string,
    readonly details: ApiErrorDetails = {},
  ) {
    super(message)
  }
}
