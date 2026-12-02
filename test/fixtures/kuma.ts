// Event payloads as Uptime Kuma 2.5.13 and 3.0.0-beta.4 sent them in the lab (2026-12-02), trimmed.
// Times are UTC as Uptime Kuma sends them.

/** A 2.x monitor list entry carries the whole monitor, secrets included. */
function v2Monitor(
    id: number,
    name: string,
    type: string,
    extra: Record<string, unknown> = {},
): Record<string, unknown> {
    return {
        id,
        name,
        description: '',
        path: [name],
        pathName: name,
        parent: null,
        childrenIDs: [],
        url: 'https://',
        hostname: null,
        port: null,
        active: true,
        type,
        interval: 20,
        maintenance: false,
        tags: [],
        basic_auth_user: null,
        basic_auth_pass: null,
        ...extra,
    };
}

/** 3.x sends a compact list without targets or secrets. */
function v3Monitor(
    id: number,
    name: string,
    type: string,
    extra: Record<string, unknown> = {},
): Record<string, unknown> {
    return {
        id,
        name,
        type,
        active: true,
        parent: null,
        childrenIDs: [],
        tags: [],
        path: [name],
        pathName: name,
        interval: 20,
        weight: 2000,
        ...extra,
    };
}

export function v2MonitorList(): Record<string, Record<string, unknown>> {
    return {
        1: v2Monitor(1, 'Lab group', 'group', { childrenIDs: [2, 4] }),
        2: v2Monitor(2, 'Proxmox UI', 'http', {
            parent: 1,
            path: ['Lab group', 'Proxmox UI'],
            pathName: 'Lab group / Proxmox UI',
            url: 'https://admin:hunter2@192.168.11.18:8006',
            basic_auth_pass: 'hunter2',
        }),
        3: v2Monitor(3, 'Example', 'http', { url: 'https://example.com' }),
        4: v2Monitor(4, 'Proxmox ping', 'ping', {
            parent: 1,
            path: ['Lab group', 'Proxmox ping'],
            pathName: 'Lab group / Proxmox ping',
            hostname: '192.168.11.18',
        }),
        5: v2Monitor(5, 'Lab SSH', 'port', { hostname: '192.168.11.143', port: 22 }),
        6: v2Monitor(6, 'Dead host', 'ping', { hostname: '192.168.11.254' }),
        7: v2Monitor(7, 'Backup job', 'push', { active: false }),
    };
}

export function v3MonitorList(): Record<string, Record<string, unknown>> {
    return {
        1: v3Monitor(1, 'Lab group', 'group', { childrenIDs: [2, 4] }),
        2: v3Monitor(2, 'Proxmox UI', 'http', {
            parent: 1,
            path: ['Lab group', 'Proxmox UI'],
            pathName: 'Lab group / Proxmox UI',
        }),
        3: v3Monitor(3, 'Example', 'http'),
        4: v3Monitor(4, 'Proxmox ping', 'ping', {
            parent: 1,
            path: ['Lab group', 'Proxmox ping'],
            pathName: 'Lab group / Proxmox ping',
        }),
        5: v3Monitor(5, 'Lab SSH', 'port'),
        6: v3Monitor(6, 'Dead host', 'ping'),
        7: v3Monitor(7, 'Backup job', 'push', { active: false }),
    };
}

/** History rows as both versions send them (2.x per monitor in heartbeatList, 3.x all in heartbeatLists). */
export function history(): Record<string, Array<Record<string, unknown>>> {
    const row = (
        id: number,
        status: number,
        time: string,
        ping: number | null,
        msg: string,
        important = 0,
    ): Record<string, unknown> => ({
        id: id * 10,
        monitor_id: id,
        status,
        msg,
        time,
        ping,
        important,
        duration: 0,
        down_count: 0,
        retries: 0,
    });
    return {
        1: [row(1, 2, '2026-12-02 06:34:18.434', 1, 'Group empty', 1), row(1, 1, '2026-12-02 06:34:38.440', 1, '', 1)],
        2: [
            row(2, 1, '2026-12-02 06:34:18.464', 85, '200 - OK', 1),
            row(2, 1, '2026-12-02 06:34:38.470', 15, '200 - OK'),
        ],
        3: [row(3, 1, '2026-12-02 06:34:18.494', 150, '200 - OK', 1)],
        4: [row(4, 1, '2026-12-02 06:34:18.525', 0.081, '', 1)],
        5: [row(5, 1, '2026-12-02 06:34:18.567', 2, '2 ms', 1)],
        6: [
            row(
                6,
                0,
                '2026-12-02 06:34:18.605',
                null,
                'PING 192.168.11.254 (192.168.11.254) 56(84) bytes of data.\nFrom 192.168.11.143 icmp_seq=1 Destination Host Unreachable\n',
                1,
            ),
        ],
        7: [row(7, 0, '2026-12-02 06:34:18.736', null, 'No heartbeat in the time window', 1)],
    };
}

/** A live 2.x heartbeat. */
export function v2Heartbeat(): Record<string, unknown> {
    return {
        monitorID: 3,
        status: 0,
        time: '2026-12-02 06:35:00.100',
        msg: 'timeout of 16000ms exceeded',
        ping: null,
        important: true,
        retries: 1,
    };
}

/** A live 3.x heartbeat carries the monitor's statistics. */
export function v3Heartbeat(): Record<string, unknown> {
    return {
        monitorID: 2,
        status: 1,
        time: '2026-12-02 06:35:00.478',
        msg: '200 - OK',
        ping: 14,
        important: false,
        retries: 0,
        stats: { avgPing: 18.22, avgPing720: 18.22, avgPing1y: 18.22, uptime24: 0.963, uptime720: 0.99, uptime1y: 1 },
    };
}

export function v3Stats(): Record<string, Record<string, number | null>> {
    return {
        2: { avgPing: 85, avgPing720: 85, avgPing1y: 85, uptime24: 1, uptime720: 1, uptime1y: 1 },
        6: { avgPing: null, avgPing720: null, avgPing1y: null, uptime24: 0, uptime720: 0, uptime1y: 0 },
    };
}

/** certInfo payload (a JSON string), as for the Proxmox self-signed certificate. */
export function certInfo(valid = false): string {
    return JSON.stringify({
        valid,
        certInfo: {
            subject: { CN: 'tolbooth.sru.net' },
            issuer: { CN: 'Proxmox Virtual Environment' },
            validTo: 'Nov 10 12:00:00 2028 GMT',
            daysRemaining: 708,
        },
    });
}

export const INFO_2 = {
    primaryBaseURL: null,
    serverTimezone: 'UTC',
    serverTimezoneOffset: '+00:00',
    version: '2.5.13',
    latestVersion: '2.5.5',
    isContainer: true,
    dbType: 'sqlite',
};

export const INFO_3 = { ...INFO_2, version: '3.0.0-beta.4' };
