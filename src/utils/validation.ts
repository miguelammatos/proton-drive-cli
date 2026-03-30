import * as fs from 'fs/promises';
import { AppError, ErrorCode } from '../errors/types';

/**
 * Validate file path exists and is a file
 */
export async function validateFilePath(filePath: string): Promise<void> {
  try {
    await fs.access(filePath);
  } catch {
    throw new AppError(
      `File not found: ${filePath}`,
      ErrorCode.FILE_NOT_FOUND,
      { path: filePath },
      false
    );
  }

  const stats = await fs.stat(filePath);
  if (!stats.isFile()) {
    throw new AppError(
      `Not a file: ${filePath}`,
      ErrorCode.INVALID_FILE,
      { path: filePath },
      false
    );
  }
}

/**
 * Validate destination path format
 */
export function validateDestinationPath(destination: string): void {
  if (!destination.startsWith('/') && destination !== '') {
    throw new AppError(
      'Destination path must start with / or be empty for root',
      ErrorCode.INVALID_PATH,
      { path: destination },
      false
    );
  }

  // Check for invalid characters
  const invalid = /[<>:"|?*\x00-\x1F]/.test(destination);
  if (invalid) {
    throw new AppError(
      'Destination path contains invalid characters',
      ErrorCode.INVALID_PATH,
      { path: destination },
      false
    );
  }
}

/**
 * Validate file size
 *
 * Note: Proton Drive's actual limit is based on user's storage quota.
 * The CLI uses block-based uploads which can handle very large files.
 * We set a generous default (4 TB) but this can be overridden.
 * The server will reject uploads that exceed the user's quota.
 */
export function validateFileSize(
  size: number,
  maxSize: number = 4 * 1024 * 1024 * 1024 * 1024 // 4TB default (practical limit for block uploads)
): void {
  if (size === 0) {
    throw new AppError(
      'File is empty',
      ErrorCode.INVALID_FILE,
      { size: 0 },
      false
    );
  }

  if (size > maxSize) {
    const maxSizeTB = maxSize / (1024 * 1024 * 1024 * 1024);
    const maxSizeStr = maxSizeTB >= 1
      ? `${maxSizeTB.toFixed(0)} TB`
      : `${(maxSize / (1024 * 1024 * 1024)).toFixed(0)} GB`;
    throw new AppError(
      `File too large (max: ${maxSizeStr})`,
      ErrorCode.FILE_TOO_LARGE,
      { size, maxSize },
      false
    );
  }
}

/**
 * Validate email format
 */
export function validateEmail(email: string): boolean {
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return emailRegex.test(email);
}
