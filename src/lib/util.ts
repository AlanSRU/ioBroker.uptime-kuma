/**
 * Strict number conversion: `null`, `undefined`, blank strings, booleans and non-finite values
 * are "not reported" (undefined), never 0.
 */
export function toNumber(v: unknown): number | undefined {
    if (typeof v === 'number') {
        return Number.isFinite(v) ? v : undefined;
    }
    if (typeof v === 'string' && v.trim() !== '') {
        const n = Number(v);
        return Number.isFinite(n) ? n : undefined;
    }
    return undefined;
}

/** Strict string conversion: only real strings pass, so `null` never becomes "null". */
export function toStr(v: unknown): string | undefined {
    return typeof v === 'string' ? v : undefined;
}

/** Clamps a configured number into [min, max]; non-numbers and NaN fall back to `def`. */
export function clamp(value: unknown, min: number, max: number, def: number): number {
    const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
    if (!Number.isFinite(n)) {
        return def;
    }
    return Math.min(max, Math.max(min, n));
}

/**
 * Uptime Kuma heartbeat time ("2026-12-02 06:34:18.725", always UTC) as epoch milliseconds.
 * ISO strings with an offset are accepted too. Garbage gives undefined.
 */
export function parseKumaTime(v: unknown): number | undefined {
    if (typeof v !== 'string') {
        return undefined;
    }
    const t = v.trim();
    const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(\.\d+)?$/.exec(t);
    if (m) {
        const ms = m[7] ? Math.round(Number(m[7]) * 1000) : 0;
        return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], ms);
    }
    if (/^\d{4}-\d{2}-\d{2}T.*([zZ]|[+-]\d{2}:?\d{2})$/.test(t)) {
        const ms = Date.parse(t);
        return Number.isFinite(ms) ? ms : undefined;
    }
    return undefined;
}

/** A 0..1 ratio as a percentage with two decimals; anything else gives undefined. */
export function ratioToPercent(v: unknown): number | undefined {
    const n = toNumber(v);
    if (n === undefined || n < 0 || n > 1) {
        return undefined;
    }
    return Math.round(n * 10_000) / 100;
}

/** Message of an Error, or the stringified value. */
export function errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}
