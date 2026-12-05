import { getSession } from './auth-api';
import type { AuthResult, Session } from './auth-api';

const lockName = 'crm-auth-session';
const databaseName = 'crm-session-coordination';
const storeName = 'coordination';
const recordKey = 'session';
const initialGeneration = 'initial';
const lockWaitBudget = 65_000;

type Marker = { generation: string; state: 'stable' | 'pending' };

export class SessionCoordinationError extends Error {
  constructor(readonly kind: 'pending' | 'unavailable') {
    super(kind);
  }
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    let blocked = false;
    request.onupgradeneeded = () => { request.result.createObjectStore(storeName); };
    request.onerror = () => reject(new SessionCoordinationError('unavailable'));
    request.onblocked = () => {
      blocked = true;
      reject(new SessionCoordinationError('unavailable'));
    };
    request.onsuccess = () => {
      const database = request.result;
      if (blocked) {
        database.close();
        return;
      }
      database.onversionchange = () => database.close();
      resolve(database);
    };
  });
}

function transact<T>(
  database: IDBDatabase, mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>, signal?: AbortSignal,
) {
  return new Promise<T>((resolve, reject) => {
    signal?.throwIfAborted();
    const transaction = database.transaction(storeName, mode, { durability: 'strict' });
    const request = run(transaction.objectStore(storeName));
    const abort = () => {
      try { transaction.abort(); } catch { /* The native transaction may already have finished. */ }
    };
    signal?.addEventListener('abort', abort, { once: true });
    transaction.oncomplete = () => {
      signal?.removeEventListener('abort', abort);
      resolve(request.result);
    };
    transaction.onabort = () => {
      signal?.removeEventListener('abort', abort);
      reject(new SessionCoordinationError('unavailable'));
    };
    if (signal?.aborted) abort();
  });
}

async function stableGeneration(database: IDBDatabase): Promise<string> {
  const marker: unknown = await transact(database, 'readonly', store => store.get(recordKey));
  if (marker === undefined) return initialGeneration;
  if (!marker || typeof marker !== 'object' || Object.keys(marker).length !== 2 ||
      !('generation' in marker) || typeof marker.generation !== 'string' ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(marker.generation) ||
      !('state' in marker) || (marker.state !== 'pending' && marker.state !== 'stable')) {
    throw new SessionCoordinationError('unavailable');
  }
  if (marker.state === 'pending') throw new SessionCoordinationError('pending');
  return marker.generation;
}

async function locked<T>(
  mode: LockMode, signal: AbortSignal, operation: (database: IDBDatabase, generation: string) => Promise<T>,
): Promise<T> {
  const wait = new AbortController();
  const cancel = () => wait.abort();
  const timer = setTimeout(cancel, lockWaitBudget);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    if (!isSecureContext || !navigator.locks?.request || !globalThis.indexedDB) {
      throw new SessionCoordinationError('unavailable');
    }
    return await navigator.locks.request(lockName, { mode, signal: wait.signal }, async () => {
      clearTimeout(timer);
      signal.throwIfAborted();
      const database = await openDatabase();
      try {
        signal.throwIfAborted();
        const generation = await stableGeneration(database);
        signal.throwIfAborted();
        return await operation(database, generation);
      } finally {
        database.close();
      }
    });
  } catch (error) {
    if (signal.aborted || error instanceof SessionCoordinationError) throw error;
    throw new SessionCoordinationError('unavailable');
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }
}

export function readSessionGeneration<T>(signal: AbortSignal, operation: (generation: string) => Promise<T>) {
  return locked('shared', signal, (_database, generation) => operation(generation));
}

type SessionChange<T> = {
  before: (generation: string) => Promise<boolean>;
  exchange: (onFinalHeaders: () => void) => Promise<AuthResult<T>>;
  onPending: () => void;
  onReconcile: (result: AuthResult<T>) => void;
  publish: (generation: string, result: AuthResult<T>, session: AuthResult<Session>) => void;
};

export function changeSession<T>(signal: AbortSignal, change: SessionChange<T>) {
  return locked('exclusive', signal, async (database, generation) => {
    if (!(await change.before(generation))) return;
    signal.throwIfAborted();
    const next = crypto.randomUUID();
    const save = (state: Marker['state'], commitSignal?: AbortSignal) =>
      transact(database, 'readwrite', store => store.put({ generation: next, state } satisfies Marker, recordKey), commitSignal);
    await save('pending');
    change.onPending();
    signal.throwIfAborted();
    const reconciliation: { session?: ReturnType<typeof getSession> } = {};
    const result = await change.exchange(() => {
      // Start the read under this exclusive lock while the POST body can still be in flight.
      reconciliation.session = getSession(signal);
    });
    signal.throwIfAborted();
    if (!reconciliation.session) throw new SessionCoordinationError('pending');
    change.onReconcile(result);
    const session = await reconciliation.session;
    signal.throwIfAborted();
    if (!session.ok && session.code !== 'session_required') throw new SessionCoordinationError('pending');
    try { await save('stable', signal); } catch { throw new SessionCoordinationError('pending'); }
    if (!signal.aborted) change.publish(next, result, session);
  });
}
