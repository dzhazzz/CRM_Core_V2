export const requestOptions = {
  mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
} as const;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isJson(response: Response): boolean {
  return response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json';
}

export async function withinRequestBudget<T>(
  timeout: number, signal: AbortSignal | undefined, exchange: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, timeout);
  const cancel = () => rejectOnAbort(new Error('Request cancelled'));
  let rejectOnAbort: (reason: Error) => void;
  const cancelled = new Promise<never>((_resolve, reject) => { rejectOnAbort = reject; });
  controller.signal.addEventListener('abort', cancel, { once: true });
  try {
    controller.signal.throwIfAborted();
    return await Promise.race([cancelled, exchange(controller.signal)]);
  } finally {
    clearTimeout(timer);
    controller.signal.removeEventListener('abort', cancel);
    signal?.removeEventListener('abort', abort);
  }
}
