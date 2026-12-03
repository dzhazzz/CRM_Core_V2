import { FileStorageError } from './file-storage.client.js';
import type { FileFingerprint, FileStorageClient, UploadAttempt } from './file-storage.client.js';

export async function publishPreparedAvatar(
  storage: FileStorageClient, attempt: UploadAttempt, file: FileFingerprint, signal: AbortSignal, beforeRetry: () => void,
): Promise<void> {
  try {
    await storage.publish(attempt, file, signal);
  } catch (error) {
    if (!(error instanceof FileStorageError) ||
        !(['storage_timeout', 'storage_unavailable', 'invalid_storage_response'].includes(error.code) ||
          (error.code === 'unexpected_storage_status' && (error.status ?? 0) >= 500))) throw error;
    beforeRetry();
    await storage.publish(attempt, file, signal);
  }
}
