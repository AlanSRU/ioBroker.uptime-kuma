import { expect } from 'chai';
import { FakeAdapter } from '../../test/fake-adapter';
import { certInfo, history, INFO_2, v2MonitorList, v3Heartbeat } from '../../test/fixtures/kuma';
import { KumaModel } from './model';
import { ObjectWriter } from './objects';
import { writeMonitor, writeServer, writeSummary } from './states';

/**
 * Role constraints from ioBroker.repochecker lib/config_StateRoles.js (2026-12-02) for every role
 * the adapter uses. A role missing here fails the test: check the checker before adding one.
 */
const ROLES: Record<string, { types: string[]; read?: boolean; write?: boolean }> = {
    text: { types: ['string'] },
    indicator: { types: ['boolean'], read: true, write: false },
    'indicator.reachable': { types: ['boolean'], read: true, write: false },
    'indicator.alarm': { types: ['boolean'], read: true, write: false },
    'info.status': { types: ['string', 'number', 'boolean'], read: true },
    'switch.enable': { types: ['boolean'], read: true, write: true },
    value: { types: ['number'], read: true, write: false },
    'value.time': { types: ['number'], read: true, write: false },
};

async function writeAll(): Promise<FakeAdapter> {
    const fa = new FakeAdapter();
    const w = new ObjectWriter(fa.asAdapter(), () => false);
    const m = new KumaModel();
    m.applyInfo(INFO_2);
    m.applyMonitorList(v2MonitorList(), true);
    for (const [id, list] of Object.entries(history())) {
        m.applyHeartbeatList(id, list);
    }
    m.applyHeartbeat(v3Heartbeat());
    m.applyCertInfo(2, certInfo(true));
    for (const mon of m.monitors.values()) {
        await writeMonitor(w, mon);
    }
    await writeSummary(w, m);
    await writeServer(w, m);
    return fa;
}

describe('states', () => {
    it('uses only valid roles with matching type and access', async () => {
        const fa = await writeAll();
        for (const [id, obj] of fa.objects) {
            if (obj.type !== 'state') {
                continue;
            }
            const c = obj.common;
            const rule = ROLES[c.role];
            expect(rule, `${id}: role ${c.role} not in the checked list`).to.not.equal(undefined);
            expect(rule.types, `${id}: type ${c.type} for ${c.role}`).to.include(c.type);
            if (rule.read !== undefined) {
                expect(c.read, `${id}: read`).to.equal(rule.read);
            }
            if (rule.write !== undefined) {
                expect(c.write, `${id}: write`).to.equal(rule.write);
            }
            // numbers get no default: 0 would read as a real measurement
            if (c.type === 'number') {
                expect(c.def, `${id}: def`).to.equal(undefined);
            } else {
                expect(c.def, `${id}: def`).to.not.equal(undefined);
            }
        }
    });

    it('creates a channel for every parent of a state', async () => {
        const fa = await writeAll();
        for (const id of fa.objects.keys()) {
            const parts = id.split('.');
            for (let i = 1; i < parts.length; i++) {
                const parent = parts.slice(0, i).join('.');
                expect(fa.objects.has(parent), `parent ${parent} of ${id}`).to.equal(true);
            }
        }
    });

    it('writes monitor values, summary and version', async () => {
        const fa = await writeAll();
        const s = fa.states;
        expect(fa.objects.get('monitors.2')!.common!.name).to.equal('Lab group / Proxmox UI');
        expect(s.get('monitors.2.up')).to.equal(true);
        expect(s.get('monitors.2.statusText')).to.equal('UP');
        expect(s.get('monitors.2.responseTime')).to.equal(14);
        expect(s.get('monitors.2.uptime24h')).to.equal(96.3);
        expect(s.get('monitors.2.certValid')).to.equal(true);
        expect(s.get('monitors.2.certDaysRemaining')).to.equal(708);
        expect(s.get('monitors.6.up')).to.equal(false);
        expect(s.get('monitors.6.responseTime')).to.equal(null);
        expect(s.get('monitors.7.statusText')).to.equal('PAUSED');
        expect(s.get('monitors.7.up')).to.equal(false);
        expect(s.get('monitors.7.active')).to.equal(false);
        // only monitors that reported a certificate get the certificate states
        expect(fa.objects.has('monitors.6.certValid')).to.equal(false);
        expect(s.get('summary.down')).to.equal(1);
        expect(s.get('summary.paused')).to.equal(1);
        expect(s.get('summary.anyDown')).to.equal(true);
        expect(s.get('summary.downList')).to.equal('Dead host');
        expect(s.get('server.version')).to.equal('2.5.13');
        expect(JSON.stringify([...s.values()])).not.to.contain('hunter2');
    });

    it('removes deleted monitors but keeps (and does not report again) those with history settings', async () => {
        const fa = new FakeAdapter();
        const w = new ObjectWriter(fa.asAdapter(), () => false);
        const m = new KumaModel();
        m.applyMonitorList(v2MonitorList(), true);
        for (const mon of m.monitors.values()) {
            await writeMonitor(w, mon);
        }
        await fa.extendObject('monitors.3.up', { common: { custom: { 'history.0': { enabled: true } } } } as never);
        const keep = ['1', '2', '4', '5', '6'];
        expect(await w.removeStale('monitors', keep)).to.deep.equal(['7']);
        expect(fa.objects.has('monitors.7')).to.equal(false);
        expect(fa.objects.has('monitors.3.up')).to.equal(true);
        expect(fa.logs.filter(l => l.includes('monitors.3'))).to.have.length(1);
        // every later flush: nothing to report, no second log line
        expect(await w.removeStale('monitors', keep)).to.deep.equal([]);
        expect(await w.remove('monitors.3')).to.equal(false);
        expect(fa.logs.filter(l => l.includes('monitors.3'))).to.have.length(1);
    });
});
