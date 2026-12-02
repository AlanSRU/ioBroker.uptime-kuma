import { parseKumaTime, ratioToPercent, toNumber, toStr } from './util';

/** Heartbeat status codes as Uptime Kuma defines them. */
export const STATUS = { DOWN: 0, UP: 1, PENDING: 2, MAINTENANCE: 3 } as const;
export const STATUS_NAMES: Record<number, string> = { 0: 'DOWN', 1: 'UP', 2: 'PENDING', 3: 'MAINTENANCE' };

/** Longest heartbeat message kept; ping and DNS monitors report whole command outputs. */
const MAX_MESSAGE = 1000;

/** What the adapter knows about one monitor. Undefined = not reported (yet). */
export interface MonitorInfo {
    id: number;
    name: string;
    type: string;
    /** false = paused in Uptime Kuma. */
    active: boolean;
    /** "Group / Name" for monitors inside groups. */
    pathName: string;
    parent?: number;
    status?: number;
    message?: string;
    /** Response time of the last check in ms. */
    responseTime?: number;
    lastCheck?: number;
    /** Time of the last heartbeat that changed the status ("important" in Uptime Kuma). */
    lastStatusChange?: number;
    uptime24h?: number;
    uptime30d?: number;
    uptime1y?: number;
    avgResponseTime24h?: number;
    certValid?: boolean;
    certDaysRemaining?: number;
    certExpires?: number;
}

/** Counts over all monitors; paused monitors count only as paused. */
export interface Summary {
    total: number;
    up: number;
    down: number;
    pending: number;
    maintenance: number;
    paused: number;
    /** Names of active monitors that are down. */
    downNames: string[];
}

interface Beat {
    status?: unknown;
    msg?: unknown;
    ping?: unknown;
    time?: unknown;
    important?: unknown;
    monitorID?: unknown;
    monitor_id?: unknown;
    stats?: unknown;
}

/**
 * Folds Uptime Kuma's socket events (both the 2.x and the 3.x flavour) into one record per monitor.
 * Every apply* method returns the ids of the monitors it changed.
 */
export class KumaModel {
    public readonly monitors = new Map<number, MonitorInfo>();
    /** True once a full monitor list was applied, so missing ids really mean "deleted". */
    public listComplete = false;
    public version?: string;

    /** `monitorList` (full = replaces the list) or `updateMonitorIntoList` (full = false). */
    public applyMonitorList(list: unknown, full: boolean): { changed: number[]; removed: number[] } {
        const changed: number[] = [];
        const removed: number[] = [];
        if (!list || typeof list !== 'object') {
            return { changed, removed };
        }
        const seen = new Set<number>();
        for (const raw of Object.values(list as Record<string, unknown>)) {
            const m = raw as Record<string, unknown>;
            const id = toNumber(m?.id);
            const name = toStr(m?.name);
            // ids are SQLite row ids; anything else would make a malformed object id
            if (id === undefined || !Number.isInteger(id) || id <= 0 || name === undefined) {
                continue;
            }
            seen.add(id);
            const prev = this.monitors.get(id);
            const next: MonitorInfo = {
                ...prev,
                id,
                name,
                type: toStr(m.type) ?? prev?.type ?? '',
                active: typeof m.active === 'boolean' ? m.active : m.active === 1 || m.active === undefined,
                pathName: toStr(m.pathName) ?? name,
                parent: toNumber(m.parent),
            };
            // 2.x marks monitors under maintenance in the list; the next heartbeat confirms it
            if (m.maintenance === true) {
                next.status = STATUS.MAINTENANCE;
            }
            this.monitors.set(id, next);
            changed.push(id);
        }
        if (full) {
            for (const id of [...this.monitors.keys()]) {
                if (!seen.has(id)) {
                    this.monitors.delete(id);
                    removed.push(id);
                }
            }
            this.listComplete = true;
        }
        for (const id of this.refreshPaths()) {
            if (!changed.includes(id)) {
                changed.push(id);
            }
        }
        return { changed, removed };
    }

    /** `deleteMonitorFromList`. Uptime Kuma moves the children of a deleted group to the top level. */
    public applyDelete(id: unknown): { changed: number[]; removed: number[] } {
        const n = toNumber(id);
        if (n === undefined || !this.monitors.delete(n)) {
            return { changed: [], removed: [] };
        }
        for (const m of this.monitors.values()) {
            if (m.parent === n) {
                m.parent = undefined;
            }
        }
        return { changed: this.refreshPaths(), removed: [n] };
    }

    /**
     * Rebuilds the "Group / Name" paths from the parent chain. Uptime Kuma sends an update only for the
     * monitor that was edited, so the paths of the monitors inside a renamed or moved group would go stale.
     * A path with a parent we do not know keeps what the server sent.
     *
     * @returns ids whose path changed
     */
    private refreshPaths(): number[] {
        const changed: number[] = [];
        const pathOf = (m: MonitorInfo, depth: number): string | undefined => {
            if (m.parent === undefined) {
                return m.name;
            }
            const p = this.monitors.get(m.parent);
            const pp = p && depth < 32 ? pathOf(p, depth + 1) : undefined;
            return pp === undefined ? undefined : `${pp} / ${m.name}`;
        };
        for (const m of this.monitors.values()) {
            const path = pathOf(m, 0);
            if (path !== undefined && path !== m.pathName) {
                m.pathName = path;
                changed.push(m.id);
            }
        }
        return changed;
    }

    /** Live `heartbeat`. 3.x carries the monitor's statistics along. */
    public applyHeartbeat(beat: unknown): number[] {
        const b = (beat ?? {}) as Beat;
        const id = toNumber(b.monitorID ?? b.monitor_id);
        const m = id === undefined ? undefined : this.monitors.get(id);
        if (!m) {
            return [];
        }
        this.applyBeat(m, b);
        if (b.stats && typeof b.stats === 'object') {
            applyStats(m, b.stats as Record<string, unknown>);
        }
        return [m.id];
    }

    /** 2.x `heartbeatList` (one monitor, oldest first). Only the newest beat matters here. */
    public applyHeartbeatList(id: unknown, list: unknown): number[] {
        const m = this.get(id);
        if (!m || !Array.isArray(list) || !list.length) {
            return [];
        }
        this.applyHistory(m, list as Beat[]);
        return [m.id];
    }

    /** 3.x `heartbeatLists`: { monitorId: beats[] }. */
    public applyHeartbeatLists(lists: unknown): number[] {
        const changed: number[] = [];
        if (!lists || typeof lists !== 'object') {
            return changed;
        }
        for (const [id, list] of Object.entries(lists as Record<string, unknown>)) {
            changed.push(...this.applyHeartbeatList(id, list));
        }
        return changed;
    }

    /** 2.x `uptime` (id, period 24 | 720 | "1y", ratio). */
    public applyUptime(id: unknown, period: unknown, ratio: unknown): number[] {
        const m = this.get(id);
        const pct = ratioToPercent(ratio);
        if (!m || pct === undefined) {
            return [];
        }
        if (period === 24 || period === '24') {
            m.uptime24h = pct;
        } else if (period === 720 || period === '720') {
            m.uptime30d = pct;
        } else if (period === '1y') {
            m.uptime1y = pct;
        } else {
            return [];
        }
        return [m.id];
    }

    /** 2.x `avgPing` (id, ms over 24 h). */
    public applyAvgPing(id: unknown, ms: unknown): number[] {
        const m = this.get(id);
        const v = toNumber(ms);
        if (!m || v === undefined) {
            return [];
        }
        m.avgResponseTime24h = round(v);
        return [m.id];
    }

    /** 3.x `stats`: { monitorId: { avgPing, uptime24, uptime720, uptime1y, ... } }. */
    public applyStatsMap(map: unknown): number[] {
        const changed: number[] = [];
        if (!map || typeof map !== 'object') {
            return changed;
        }
        for (const [id, s] of Object.entries(map as Record<string, unknown>)) {
            const m = this.get(id);
            if (m && s && typeof s === 'object') {
                applyStats(m, s as Record<string, unknown>);
                changed.push(m.id);
            }
        }
        return changed;
    }

    /** `certInfo` (id, JSON string { valid, certInfo: { daysRemaining, validTo } }). */
    public applyCertInfo(id: unknown, json: unknown): number[] {
        const m = this.get(id);
        if (!m) {
            return [];
        }
        let info: Record<string, unknown>;
        try {
            info = (typeof json === 'string' ? JSON.parse(json) : json) as Record<string, unknown>;
        } catch {
            return [];
        }
        if (!info || typeof info !== 'object') {
            return [];
        }
        const cert = (info.certInfo ?? {}) as Record<string, unknown>;
        if (typeof info.valid === 'boolean') {
            m.certValid = info.valid;
        }
        const days = toNumber(cert.daysRemaining);
        if (days !== undefined) {
            m.certDaysRemaining = days;
        }
        const validTo = toStr(cert.validTo);
        const expires = validTo ? Date.parse(validTo) : NaN;
        if (Number.isFinite(expires)) {
            m.certExpires = expires;
        }
        return [m.id];
    }

    /** `info`: server version. Returns true when something changed. */
    public applyInfo(info: unknown): boolean {
        const i = (info ?? {}) as Record<string, unknown>;
        const version = toStr(i.version);
        if (version && version !== this.version) {
            this.version = version;
            return true;
        }
        return false;
    }

    /** Counts over all monitors. */
    public summary(): Summary {
        const s: Summary = { total: 0, up: 0, down: 0, pending: 0, maintenance: 0, paused: 0, downNames: [] };
        for (const m of this.monitors.values()) {
            s.total++;
            if (!m.active) {
                s.paused++;
                continue;
            }
            switch (m.status) {
                case STATUS.UP:
                    s.up++;
                    break;
                case STATUS.DOWN:
                    s.down++;
                    s.downNames.push(m.pathName);
                    break;
                case STATUS.PENDING:
                    s.pending++;
                    break;
                case STATUS.MAINTENANCE:
                    s.maintenance++;
                    break;
            }
        }
        s.downNames.sort((a, b) => a.localeCompare(b));
        return s;
    }

    /** Finds a monitor by id or (case-insensitive) name or path name. */
    public find(ref: unknown): MonitorInfo | undefined {
        const byId = this.get(ref);
        if (byId) {
            return byId;
        }
        if (typeof ref !== 'string') {
            return undefined;
        }
        const r = ref.trim().toLowerCase();
        const hits = [...this.monitors.values()].filter(
            m => m.name.toLowerCase() === r || m.pathName.toLowerCase() === r,
        );
        return hits.length === 1 ? hits[0] : undefined;
    }

    private get(id: unknown): MonitorInfo | undefined {
        const n = toNumber(id);
        return n === undefined ? undefined : this.monitors.get(n);
    }

    private applyHistory(m: MonitorInfo, beats: Beat[]): void {
        // newest beat sets the current values; the newest important one the time of the last status change
        let newest: Beat | undefined;
        let newestAt = -Infinity;
        let lastImportant = m.lastStatusChange ?? -Infinity;
        for (const b of beats) {
            const at = parseKumaTime(b?.time);
            if (at === undefined) {
                continue;
            }
            if (at >= newestAt) {
                newest = b;
                newestAt = at;
            }
            if (b.important && at > lastImportant) {
                lastImportant = at;
            }
        }
        if (newest && (m.lastCheck === undefined || newestAt >= m.lastCheck)) {
            this.applyBeat(m, { ...newest, important: false });
        }
        if (Number.isFinite(lastImportant)) {
            m.lastStatusChange = lastImportant;
        }
    }

    private applyBeat(m: MonitorInfo, b: Beat): void {
        const status = toNumber(b.status);
        if (status !== undefined && status in STATUS_NAMES) {
            m.status = status;
        }
        const msg = toStr(b.msg);
        if (msg !== undefined) {
            m.message = msg.trim().slice(0, MAX_MESSAGE);
        }
        const ping = toNumber(b.ping);
        // a beat without a response time (down, push) clears the old one instead of keeping a stale value
        m.responseTime = ping === undefined ? undefined : round(ping);
        const at = parseKumaTime(b.time);
        if (at !== undefined) {
            m.lastCheck = at;
            if (b.important) {
                m.lastStatusChange = at;
            }
        }
    }
}

function applyStats(m: MonitorInfo, s: Record<string, unknown>): void {
    const set = <K extends keyof MonitorInfo>(key: K, v: MonitorInfo[K] | undefined): void => {
        if (v !== undefined) {
            m[key] = v;
        }
    };
    set('uptime24h', ratioToPercent(s.uptime24));
    set('uptime30d', ratioToPercent(s.uptime720));
    set('uptime1y', ratioToPercent(s.uptime1y));
    const avg = toNumber(s.avgPing);
    set('avgResponseTime24h', avg === undefined ? undefined : round(avg));
}

function round(v: number): number {
    return Math.round(v * 100) / 100;
}
