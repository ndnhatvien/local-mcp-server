/**
 * Structured error codes shared by every tool on every platform.
 * Tools are never hidden on a platform; instead an unsupported operation
 * fails with one of these codes so clients can react consistently.
 */
export type ToolErrorCode =
  | 'UNSUPPORTED_ON_PLATFORM'
  | 'DEPENDENCY_MISSING'
  | 'DISABLED'
  | 'PRIVILEGE_REQUIRED'
  | 'ACCESS_DENIED'
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'ALREADY_EXISTS'
  | 'PERMISSION_DENIED'
  | 'IO_ERROR'
  | 'COMMAND_FAILED';

export interface ToolErrorDetails {
  platform?: string;
  hint?: string;
  [key: string]: unknown;
}

export class ToolError extends Error {
  readonly code: ToolErrorCode;
  readonly details: ToolErrorDetails;

  constructor(code: ToolErrorCode, message: string, details: ToolErrorDetails = {}) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
    this.details = details;
  }

  toJSON() {
    return { code: this.code, message: this.message, ...this.details };
  }
}

export function isToolError(err: unknown): err is ToolError {
  return err instanceof ToolError;
}

/** Node.js / libuv error codes → stable tool error codes. */
const ERRNO_CODES: Record<string, ToolErrorCode> = {
  ENOENT: 'NOT_FOUND',
  EEXIST: 'ALREADY_EXISTS',
  ERR_FS_CP_EEXIST: 'ALREADY_EXISTS',
  EACCES: 'PERMISSION_DENIED',
  EPERM: 'PERMISSION_DENIED',
  EROFS: 'PERMISSION_DENIED',
  EISDIR: 'INVALID_ARGUMENT',
  ENOTDIR: 'INVALID_ARGUMENT',
  ENOTEMPTY: 'INVALID_ARGUMENT',
  EINVAL: 'INVALID_ARGUMENT',
  ENAMETOOLONG: 'INVALID_ARGUMENT',
  ELOOP: 'INVALID_ARGUMENT',
  ERR_FS_EISDIR: 'INVALID_ARGUMENT',
  ERR_FS_CP_EINVAL: 'INVALID_ARGUMENT',
  ERR_FS_CP_DIR_TO_NON_DIR: 'INVALID_ARGUMENT',
  ERR_FS_CP_NON_DIR_TO_DIR: 'INVALID_ARGUMENT',
  ERR_FS_CP_SYMLINK_TO_SUBDIRECTORY: 'INVALID_ARGUMENT',
  ERR_FS_CP_UNKNOWN: 'INVALID_ARGUMENT',
  ERR_INVALID_ARG_VALUE: 'INVALID_ARGUMENT',
  ERR_INVALID_ARG_TYPE: 'INVALID_ARGUMENT',
};

/**
 * Normalize anything thrown by a tool into a ToolError so every error reaches
 * the client in the same `Error [CODE]: message` + structuredContent form.
 * Plain strings are tool-level validation messages (INVALID_ARGUMENT).
 */
export function toToolError(err: unknown): ToolError {
  if (isToolError(err)) return err;
  if (typeof err === 'string') return new ToolError('INVALID_ARGUMENT', err);
  if (err instanceof SyntaxError) return new ToolError('INVALID_ARGUMENT', err.message);
  const e = err as NodeJS.ErrnoException | undefined;
  const message = e instanceof Error ? e.message : String(err);
  const errno = typeof e?.code === 'string' ? e.code : undefined;
  const code = (errno && ERRNO_CODES[errno]) || 'IO_ERROR';
  return new ToolError(code, message, errno ? { errno } : {});
}
