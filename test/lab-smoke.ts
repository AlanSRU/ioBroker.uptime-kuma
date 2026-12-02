// Manual smoke test against the lab Uptime Kuma servers (not part of `npm test`).
// Usage: npx ts-node test/lab-smoke.ts   (reads .lab/lab.env)
import * as fs from 'node:fs';
import { type ClientOptions, KumaClient, type KumaError } from '../src/lib/client';
import { KumaModel, STATUS_NAMES } from '../src/lib/model';

const env = Object.fromEntries(
    fs
        .readFileSync('.lab/lab.env', 'utf8')
        .trim()
        .split('\n')
        .map(l => l.split(/=(.*)/s).slice(0, 2)),
);
const host = env.KUMA_HOST;
const apiKey3 = fs.existsSync('.lab/apikey3.txt') ? fs.readFileSync('.lab/apikey3.txt', 'utf8').trim() : '';

async function run(label: string, opts: ClientOptions, ms = 25_000, pauseId?: number): Promise<void> {
    const c = new KumaClient(opts);
    const model = new KumaModel();
    const counts: Record<string, number> = {};
    const count = (ev: string): void => {
        counts[ev] = (counts[ev] ?? 0) + 1;
    };
    c.on('info', i => model.applyInfo(i));
    c.on('monitorList', l => (count('monitorList'), model.applyMonitorList(l, true)));
    c.on('updateMonitorIntoList', l => (count('updateMonitorIntoList'), model.applyMonitorList(l, false)));
    c.on('heartbeat', b => (count('heartbeat'), model.applyHeartbeat(b)));
    c.on('heartbeatList', (id, l) => (count('heartbeatList'), model.applyHeartbeatList(id, l)));
    c.on('heartbeatLists', l => (count('heartbeatLists'), model.applyHeartbeatLists(l)));
    c.on('uptime', (id, p, r) => (count('uptime'), model.applyUptime(id, p, r)));
    c.on('avgPing', (id, v) => (count('avgPing'), model.applyAvgPing(id, v)));
    c.on('stats', m => (count('stats'), model.applyStatsMap(m)));
    c.on('certInfo', (id, j) => (count('certInfo'), model.applyCertInfo(id, j)));
    let error: string | undefined;
    const t0 = Date.now();
    const ready = await new Promise<boolean>(resolve => {
        c.once('ready', () => resolve(true));
        c.once('failed', (e: KumaError) => {
            error = `${e.kind}: ${e.message}`;
            resolve(false);
        });
        c.start();
    });
    console.log(`\n=== ${label}: ${ready ? `ready after ${Date.now() - t0} ms` : `FAILED ${error}`}`);
    if (!ready) {
        c.close();
        return;
    }
    if (pauseId !== undefined) {
        await c.pauseMonitor(pauseId);
        console.log(`paused ${pauseId}`);
        await new Promise(r => setTimeout(r, 1500));
        console.log(`  model active after pause: ${model.monitors.get(pauseId)?.active}`);
        await c.resumeMonitor(pauseId);
        await new Promise(r => setTimeout(r, 1500));
        console.log(`  model active after resume: ${model.monitors.get(pauseId)?.active}`);
    }
    await new Promise(r => setTimeout(r, ms));
    c.close();
    console.log(`server ${model.version}; events`, counts);
    for (const m of model.monitors.values()) {
        console.log(
            `  ${m.id} ${m.pathName.padEnd(24)} ${m.type.padEnd(8)} ${m.active ? '' : 'PAUSED '}${
                m.status === undefined ? '?' : STATUS_NAMES[m.status]
            } rt=${m.responseTime} 24h=${m.uptime24h}% avg=${m.avgResponseTime24h} cert=${m.certValid}/${
                m.certDaysRemaining
            } last=${m.lastCheck ? new Date(m.lastCheck).toISOString() : ''}`,
        );
    }
    console.log('summary', model.summary());
}

void (async () => {
    const base = { verifyTls: true, fingerprint: '', timeoutMs: 10_000 };
    const pw = { mode: 'password' as const, username: env.KUMA_USER, password: env.KUMA_PASS };
    const only = process.argv[2];
    if (!only || only === 'pw2') {
        await run('2.5 password', { ...base, url: `http://${host}:3001`, auth: pw }, 25_000, 5);
    }
    if (!only || only === 'pw3') {
        await run('3.0 password', { ...base, url: `http://${host}:3002`, auth: pw });
    }
    if (!only || only === 'key3') {
        await run(
            '3.0 api key',
            { ...base, url: `http://${host}:3002`, auth: { mode: 'apiKey', apiKey: apiKey3 } },
            25_000,
            5,
        );
    }
    if (!only || only === 'bad') {
        await run(
            '2.5 api key (unsupported)',
            { ...base, url: `http://${host}:3001`, auth: { mode: 'apiKey', apiKey: 'x' } },
            0,
        );
        await run('2.5 wrong password', { ...base, url: `http://${host}:3001`, auth: { ...pw, password: 'wrong' } }, 0);
        await run('3.0 wrong password', { ...base, url: `http://${host}:3002`, auth: { ...pw, password: 'wrong' } }, 0);
        await run(
            '3.0 bad api key',
            { ...base, url: `http://${host}:3002`, auth: { mode: 'apiKey', apiKey: 'uk_bad' } },
            0,
        );
        await run('3.0 no auth', { ...base, url: `http://${host}:3002`, auth: { mode: 'none' } }, 0);
        await run('unreachable', { ...base, timeoutMs: 3000, url: `http://${host}:3999`, auth: { mode: 'none' } }, 0);
    }
    process.exit(0);
})();
