import type { IncomingMessage } from 'node:http';

export type RequestDeadline = { signal: AbortSignal; check: () => void };

// Only raw routes with an explicit request budget opt into interruptible Auth I/O.
export const requestDeadlines = new WeakMap<IncomingMessage, RequestDeadline>();
