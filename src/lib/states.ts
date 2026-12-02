import { type KumaModel, type MonitorInfo, STATUS, STATUS_NAMES } from './model';
import type { ObjectWriter, StateSpec } from './objects';

/** Relative object id of a monitor's channel. */
export function monitorId(id: number): string {
    return `monitors.${id}`;
}

const SPEC = {
    name: { name: 'Name', type: 'string', role: 'text' },
    type: { name: 'Monitor type', type: 'string', role: 'text' },
    active: {
        name: 'Active (false = paused)',
        type: 'boolean',
        role: 'switch.enable',
        write: true,
        def: true,
    },
    status: {
        name: 'Status',
        type: 'number',
        role: 'value',
        states: STATUS_NAMES,
    },
    statusText: { name: 'Status as text', type: 'string', role: 'info.status' },
    up: { name: 'Up', type: 'boolean', role: 'indicator.reachable' },
    message: { name: 'Last message', type: 'string', role: 'text' },
    responseTime: { name: 'Response time', type: 'number', role: 'value', unit: 'ms' },
    lastCheck: { name: 'Last check', type: 'number', role: 'value.time' },
    lastStatusChange: { name: 'Last status change', type: 'number', role: 'value.time' },
    uptime24h: { name: 'Uptime 24 hours', type: 'number', role: 'value', unit: '%', min: 0, max: 100 },
    uptime30d: { name: 'Uptime 30 days', type: 'number', role: 'value', unit: '%', min: 0, max: 100 },
    uptime1y: { name: 'Uptime 1 year', type: 'number', role: 'value', unit: '%', min: 0, max: 100 },
    avgResponseTime24h: { name: 'Average response time 24 hours', type: 'number', role: 'value', unit: 'ms' },
    certValid: { name: 'Certificate valid', type: 'boolean', role: 'indicator' },
    certDaysRemaining: { name: 'Certificate days remaining', type: 'number', role: 'value', unit: 'days' },
    certExpires: { name: 'Certificate expires', type: 'number', role: 'value.time' },
} satisfies Record<string, StateSpec>;

/** Writes one monitor's states. Values not reported yet are skipped, not written as placeholders. */
export async function writeMonitor(w: ObjectWriter, m: MonitorInfo): Promise<void> {
    const base = monitorId(m.id);
    await w.folder('monitors', 'Monitors');
    await w.channel(base, m.pathName);
    await w.state(`${base}.name`, SPEC.name, m.name);
    await w.state(`${base}.type`, SPEC.type, m.type);
    await w.state(`${base}.active`, SPEC.active, m.active);
    await w.state(`${base}.status`, SPEC.status, m.status);
    await w.state(
        `${base}.statusText`,
        SPEC.statusText,
        m.active ? (m.status === undefined ? undefined : STATUS_NAMES[m.status]) : 'PAUSED',
    );
    await w.state(`${base}.up`, SPEC.up, m.status === undefined ? undefined : m.active && m.status === STATUS.UP);
    await w.state(`${base}.message`, SPEC.message, m.message);
    // a beat without response time (down, push) has none: write null rather than keep the old figure
    await w.state(
        `${base}.responseTime`,
        SPEC.responseTime,
        m.lastCheck === undefined ? undefined : (m.responseTime ?? null),
    );
    await w.state(`${base}.lastCheck`, SPEC.lastCheck, m.lastCheck);
    await w.state(`${base}.lastStatusChange`, SPEC.lastStatusChange, m.lastStatusChange);
    await w.state(`${base}.uptime24h`, SPEC.uptime24h, m.uptime24h);
    await w.state(`${base}.uptime30d`, SPEC.uptime30d, m.uptime30d);
    await w.state(`${base}.uptime1y`, SPEC.uptime1y, m.uptime1y);
    await w.state(`${base}.avgResponseTime24h`, SPEC.avgResponseTime24h, m.avgResponseTime24h);
    await w.state(`${base}.certValid`, SPEC.certValid, m.certValid);
    await w.state(`${base}.certDaysRemaining`, SPEC.certDaysRemaining, m.certDaysRemaining);
    await w.state(`${base}.certExpires`, SPEC.certExpires, m.certExpires);
}

/** Writes the counters over all monitors. */
export async function writeSummary(w: ObjectWriter, model: KumaModel): Promise<void> {
    const s = model.summary();
    const n = (name: string): StateSpec => ({ name, type: 'number', role: 'value' });
    await w.channel('summary', 'Summary over all monitors');
    await w.state('summary.total', n('Monitors'), s.total);
    await w.state('summary.up', n('Monitors up'), s.up);
    await w.state('summary.down', n('Monitors down'), s.down);
    await w.state('summary.pending', n('Monitors pending'), s.pending);
    await w.state('summary.maintenance', n('Monitors in maintenance'), s.maintenance);
    await w.state('summary.paused', n('Monitors paused'), s.paused);
    await w.state(
        'summary.anyDown',
        { name: 'At least one active monitor is down', type: 'boolean', role: 'indicator.alarm' },
        s.down > 0,
    );
    await w.state(
        'summary.downList',
        { name: 'Monitors down (comma-separated)', type: 'string', role: 'text' },
        s.downNames.join(', '),
    );
}

/** Writes the server's version information. */
export async function writeServer(w: ObjectWriter, model: KumaModel): Promise<void> {
    await w.channel('server', 'Uptime Kuma server');
    await w.state('server.version', { name: 'Version', type: 'string', role: 'text' }, model.version);
}
