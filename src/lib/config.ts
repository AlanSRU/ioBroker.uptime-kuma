import type { ClientOptions } from './client';
import { isSha256Fingerprint, normalizeFingerprint } from './tls';
import { clamp, toStr } from './util';

/** Limits enforced in code; the admin UI uses the same numbers but is not relied upon. */
export const LIMITS = {
    requestTimeout: { min: 2, max: 60, def: 10 },
    offlineDelay: { min: 0, max: 600, def: 30 },
} as const;

/** Validated instance configuration. */
export interface Settings {
    client: ClientOptions;
    /** How long a dropped connection may stay down before info.connection turns false (ms). */
    offlineDelayMs: number;
}

/**
 * The server address as typed by the user, reduced to scheme://host[:port]. Uptime Kuma does not run
 * under a sub-path, so a path copied from the browser (/dashboard) is dropped. Returns '' when unusable.
 */
export function cleanUrl(raw: unknown): string {
    let s = (toStr(raw) ?? '').trim();
    if (!s) {
        return '';
    }
    if (!/^[a-z]+:\/\//i.test(s)) {
        s = `http://${s}`;
    }
    try {
        const u = new URL(s);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') {
            return '';
        }
        return `${u.protocol}//${u.host}`;
    } catch {
        return '';
    }
}

/** Validates and normalises the instance configuration. Returns the problems found instead of throwing. */
export function parseSettings(raw: ioBroker.AdapterConfig | Record<string, unknown>): {
    settings?: Settings;
    errors: string[];
} {
    const cfg = raw as Record<string, unknown>;
    const errors: string[] = [];

    const url = cleanUrl(cfg.url);
    if (!url) {
        errors.push('No valid Uptime Kuma address configured (for example http://192.168.1.10:3001).');
    }

    let auth: ClientOptions['auth'];
    if (cfg.authMode === 'password') {
        const username = (toStr(cfg.username) ?? '').trim();
        const password = toStr(cfg.password) ?? '';
        if (!username || !password) {
            errors.push('Login with user name and password is selected but one of them is missing.');
        }
        auth = { mode: 'password', username, password };
    } else if (cfg.authMode === 'none') {
        auth = { mode: 'none' };
    } else {
        const apiKey = (toStr(cfg.apiKey) ?? '').trim();
        if (!apiKey) {
            errors.push('No API key configured.');
        }
        auth = { mode: 'apiKey', apiKey };
    }

    const verifyTls = cfg.verifyTls !== false;
    // a pin only means something for HTTPS without CA verification
    let fingerprint = '';
    if (url.startsWith('https:') && !verifyTls) {
        fingerprint = normalizeFingerprint(toStr(cfg.certFingerprint) ?? '');
        if (fingerprint && !isSha256Fingerprint(fingerprint)) {
            errors.push(
                'The certificate fingerprint is not a SHA-256 fingerprint (64 hex digits). Use "Read certificate fingerprint" in the instance settings.',
            );
        }
    }

    if (errors.length) {
        return { errors };
    }
    return {
        errors,
        settings: {
            client: {
                url,
                auth,
                verifyTls,
                fingerprint,
                timeoutMs:
                    clamp(
                        cfg.requestTimeout,
                        LIMITS.requestTimeout.min,
                        LIMITS.requestTimeout.max,
                        LIMITS.requestTimeout.def,
                    ) * 1000,
            },
            offlineDelayMs:
                clamp(cfg.offlineDelay, LIMITS.offlineDelay.min, LIMITS.offlineDelay.max, LIMITS.offlineDelay.def) *
                1000,
        },
    };
}
