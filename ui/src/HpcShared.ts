// What the Cloud page and the settings of the supercomputer have in common.
import { ApiError, type HpcState } from './api';
import { useConsole } from './App';
import type { CloudTone } from './CloudParts';
import type { Messages } from './i18n';

export const yuan = (value: number) => `¥${value.toFixed(2)}`;
export const LOGIN_TONE: Record<string, CloudTone> = { ok: 'ok', unchecked: 'muted', logging_in: 'muted', waiting: 'warn', no_session: 'warn', no_tabby: 'warn', unreachable: 'warn' };
/** Under way: the page looks again every few seconds. */
export const UNDER_WAY = new Set(['logging_in', 'waiting']);
export const HELD = new Set(['denied', 'confirm', 'host_key', 'key_permissions', 'key_unreadable', 'expired']);

/** Runs a call whose answer is the new state, and shows it. */
export function useChange(onState: (next: HpcState) => void) {
  const { run } = useConsole();
  return (work: () => Promise<HpcState>, success?: string) => run(work, success).then((next) => {
    if (next !== undefined) onState(next);
    return next;
  });
}

/** A removal the register of folders is against, in the words the bucket's page has for it. */
export const notRemoved = (error: unknown, t: Messages) => (error instanceof ApiError && ['STAYS', 'BY_PLACE', 'REGISTER_UNREAD'].includes(error.code) ? new Error(t.b2.wasteErrors[error.code]) : error);
