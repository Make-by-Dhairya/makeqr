/**
 * Keys managed from the Make admin portal.
 *
 * The portal writes Firestore document make_config/makeqr (project makebytechd) as
 *   { KEY_NAME: { value, updatedAt }, _meta: ... }
 * The server reads it with the Admin SDK (FIREBASE_SERVICE_ACCOUNT), ignores fields
 * starting with "_", and falls back to the environment variable of the same name.
 *
 * Key values are only ever held in memory here. They are never logged and never
 * returned from any route: getKeySource() / status() expose only where a key came from.
 */

export const SITE_NAME = 'makeqr';
export const MANAGED_KEYS = ['GEMINI_API_KEY', 'SAFE_BROWSING_API_KEY'] as const;
export type ManagedKey = (typeof MANAGED_KEYS)[number];
export type KeySource = 'portal' | 'env' | 'missing';

export type ConfigReader = () => Promise<Record<string, unknown> | null>;

const REFRESH_MS = 60_000;
const MIN_RELOAD_MS = 10_000;

export function createSiteConfig(read: ConfigReader, env: NodeJS.ProcessEnv = process.env) {
  let portal: Partial<Record<ManagedKey, string>> = {};
  let lastReloadAt = 0;
  let inflight: Promise<void> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  const listeners: Array<(name: ManagedKey) => void> = [];

  const fromEnv = (name: ManagedKey) => String(env[name] ?? '').trim();

  /** Current value of a key: portal first, then the env var of the same name. Empty string when missing. */
  function getKey(name: ManagedKey): string {
    return portal[name] || fromEnv(name);
  }

  function getKeySource(name: ManagedKey): KeySource {
    if (portal[name]) return 'portal';
    return fromEnv(name) ? 'env' : 'missing';
  }

  function status(): Record<ManagedKey, KeySource> {
    const out = {} as Record<ManagedKey, KeySource>;
    for (const k of MANAGED_KEYS) out[k] = getKeySource(k);
    return out;
  }

  /** Calls cb(name) whenever the effective value of a key changes after a reload. */
  function onChange(cb: (name: ManagedKey) => void) {
    listeners.push(cb);
  }

  function reload(): Promise<void> {
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const before = Object.fromEntries(MANAGED_KEYS.map((k) => [k, getKey(k)])) as Record<ManagedKey, string>;
        let doc: Record<string, unknown> | null;
        try {
          doc = await read();
        } catch {
          // Keep the last good values; never include the error detail (it could echo document content).
          console.warn('[site-config] could not read make_config/makeqr; keeping previous values.');
          return;
        }
        // Only the managed key names are read, so fields starting with "_" (e.g. _meta) are ignored by construction.
        const next: Partial<Record<ManagedKey, string>> = {};
        if (doc) {
          for (const k of MANAGED_KEYS) {
            const field = (doc as any)[k];
            const v = field && typeof field === 'object' ? (field as any).value : undefined;
            if (typeof v === 'string' && v.trim()) next[k] = v.trim();
          }
        }
        portal = next;
        for (const k of MANAGED_KEYS) {
          if (before[k] !== getKey(k)) for (const cb of listeners) { try { cb(k); } catch { /* listener errors must not break reload */ } }
        }
      } finally {
        lastReloadAt = Date.now();
        inflight = null;
      }
    })();
    return inflight;
  }

  /** Reload, but at most once every 10 seconds; otherwise keep the values already in memory. */
  async function reloadThrottled(): Promise<void> {
    if (inflight) return inflight;
    if (Date.now() - lastReloadAt < MIN_RELOAD_MS) return;
    return reload();
  }

  /** Initial load, then refresh every 60 seconds. */
  async function start(): Promise<void> {
    await reload();
    if (!timer) {
      timer = setInterval(() => { void reload(); }, REFRESH_MS);
      timer.unref?.();
    }
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { getKey, getKeySource, status, onChange, reload, reloadThrottled, start, stop };
}
