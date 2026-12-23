// Last answers of slow console reads, kept across page switches and reloads. A page shows what it read last
// at once and reads again only when that is older than its interval, on its timer, or when the
// operator asks: opening a page never blanks it into "loading" a second time.
import { useCallback, useEffect, useRef, useState } from 'react';

const store = new Map<string, { value: unknown; at: number }>();
const PREFIX = 'acm.cached.';
// The name of this build's script: what another version of the console kept may lack what this one
// reads, so it is not shown.
const BUILD = import.meta.url.split('/').pop()?.split('?')[0] ?? '';
// Large answers are kept in memory only, so the browser's storage stays small.
const MAX_SAVED = 400_000;

// Also kept in the browser, so a reload shows the last state too, marked with when it was read.
function recall(key: string): { value: unknown; at: number } | undefined {
  const held = store.get(key);
  if (held !== undefined) {
    return held;
  }
  try {
    const text = window.localStorage.getItem(PREFIX + key);
    if (text === null) {
      return undefined;
    }
    const saved = JSON.parse(text) as { value: unknown; at: number; build?: string };
    if (saved.build !== BUILD) {
      window.localStorage.removeItem(PREFIX + key);
      return undefined;
    }
    store.set(key, saved);
    return saved;
  } catch {
    return undefined;
  }
}

function keep(key: string, entry: { value: unknown; at: number }) {
  store.set(key, entry);
  try {
    const text = JSON.stringify({ ...entry, build: BUILD });
    if (text.length <= MAX_SAVED) {
      window.localStorage.setItem(PREFIX + key, text);
    } else {
      window.localStorage.removeItem(PREFIX + key);
    }
  } catch {
    // Storage full or switched off: memory still holds it.
  }
}

/** Forgets every kept answer, here and in the browser. */
export function forgetCached() {
  store.clear();
  try {
    for (const key of Object.keys(window.localStorage).filter((one) => one.startsWith(PREFIX))) {
      window.localStorage.removeItem(key);
    }
  } catch {
    // Storage switched off: nothing is kept there.
  }
}

export const REFRESH_MS = 60_000;
/** After a reading that failed (the service restarting, say), the next one comes this soon. */
const RETRY_MS = 10_000;
/** A reading older than this says nothing about now: its clocks stand still at when it was read. */
export const OLD_MS = 3 * REFRESH_MS;
export const isOld = (at: number | null) => at !== null && Date.now() - at > OLD_MS;

export function useCached<T>(key: string | undefined, load: (() => Promise<T>) | undefined, everyMs = REFRESH_MS) {
  const kept = key === undefined ? undefined : recall(key);
  const [value, setValue] = useState<T | null>(kept === undefined ? null : (kept.value as T));
  const [at, setAt] = useState<number | null>(kept?.at ?? null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const loader = useRef(load);
  loader.current = load;
  const tried = useRef({ at: 0, failed: false });

  // Keeps what is shown and what is stored in step: after an action that returns the new state.
  const put = useCallback((next: T) => {
    const now = Date.now();
    if (key !== undefined) {
      keep(key, { value: next, at: now });
    }
    setValue(next);
    setAt(now);
    setFailed(false);
  }, [key]);

  // Rejects on failure so that a caller can say why; the shown value stays as it was.
  const refresh = useCallback(async (): Promise<T | undefined> => {
    const run = loader.current;
    if (key === undefined || run === undefined) {
      return undefined;
    }
    setLoading(true);
    tried.current = { at: Date.now(), failed: false };
    try {
      const next = await run();
      put(next);
      return next;
    } catch (error) {
      setFailed(true);
      tried.current = { at: Date.now(), failed: true };
      throw error;
    } finally {
      setLoading(false);
    }
  }, [key, put]);

  useEffect(() => {
    if (key === undefined) {
      return undefined;
    }
    const last = recall(key);
    if (last === undefined || Date.now() - last.at >= everyMs) {
      void refresh().catch(() => undefined);
    } else {
      setValue(last.value as T);
      setAt(last.at);
      tried.current = { at: last.at, failed: false };
    }
    // Read when due, and at once when the page is looked at again: nothing is read while it is hidden,
    // so what it shows then may be hours old.
    const read = () => {
      const wait = tried.current.failed ? Math.min(RETRY_MS, everyMs) : everyMs;
      if (document.visibilityState === 'visible' && Date.now() - tried.current.at >= wait) {
        void refresh().catch(() => undefined);
      }
    };
    const timer = window.setInterval(read, Math.min(RETRY_MS, everyMs));
    document.addEventListener('visibilitychange', read);
    window.addEventListener('focus', read);
    window.addEventListener('online', read);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', read);
      window.removeEventListener('focus', read);
      window.removeEventListener('online', read);
    };
  }, [key, everyMs, refresh]);

  return { value, at, failed, loading, refresh, put };
}
