import { expect } from 'chai';
import {
    certInfo,
    history,
    INFO_2,
    v2Heartbeat,
    v2MonitorList,
    v3Heartbeat,
    v3MonitorList,
    v3Stats,
} from '../../test/fixtures/kuma';
import { KumaModel, STATUS } from './model';

describe('KumaModel', () => {
    describe('2.x events', () => {
        function model(): KumaModel {
            const m = new KumaModel();
            m.applyMonitorList(v2MonitorList(), true);
            for (const [id, list] of Object.entries(history())) {
                m.applyHeartbeatList(id, list);
            }
            return m;
        }

        it('reads the monitor list without keeping secrets', () => {
            const m = model();
            expect(m.monitors.size).to.equal(7);
            const ui = m.monitors.get(2)!;
            expect(ui).to.include({ name: 'Proxmox UI', type: 'http', pathName: 'Lab group / Proxmox UI', parent: 1 });
            expect(JSON.stringify([...m.monitors.values()])).not.to.contain('hunter2');
            expect(m.monitors.get(7)!.active).to.equal(false);
            expect(m.listComplete).to.equal(true);
        });

        it('takes the newest beat of the history as current state', () => {
            const ui = model().monitors.get(2)!;
            expect(ui.status).to.equal(STATUS.UP);
            expect(ui.responseTime).to.equal(15);
            expect(ui.lastCheck).to.equal(Date.UTC(2026, 11, 2, 6, 34, 38, 470));
            // the last important beat, not the newest one
            expect(ui.lastStatusChange).to.equal(Date.UTC(2026, 11, 2, 6, 34, 18, 464));
        });

        it('applies uptime per period, average ping and certificate info', () => {
            const m = model();
            expect(m.applyUptime('2', 24, 0.9634)).to.deep.equal([2]);
            m.applyUptime('2', 720, 1);
            m.applyUptime('2', '1y', 0.5);
            expect(m.applyUptime('2', 'weird', 0.5)).to.deep.equal([]);
            expect(m.applyUptime('2', 24, 7)).to.deep.equal([]); // not a ratio
            m.applyAvgPing('2', 18.2234);
            m.applyCertInfo('2', certInfo(false));
            expect(m.monitors.get(2)).to.include({
                uptime24h: 96.34,
                uptime30d: 100,
                uptime1y: 50,
                avgResponseTime24h: 18.22,
                certValid: false,
                certDaysRemaining: 708,
                certExpires: Date.UTC(2028, 10, 10, 12),
            });
        });

        it('applies a live heartbeat and marks an important one as status change', () => {
            const m = model();
            expect(m.applyHeartbeat(v2Heartbeat())).to.deep.equal([3]);
            const ex = m.monitors.get(3)!;
            expect(ex.status).to.equal(STATUS.DOWN);
            expect(ex.message).to.equal('timeout of 16000ms exceeded');
            expect(ex.responseTime).to.equal(undefined);
            expect(ex.lastStatusChange).to.equal(Date.UTC(2026, 11, 2, 6, 35, 0, 100));
        });

        it('does not let an older history replace a newer live beat', () => {
            const m = model();
            m.applyHeartbeat(v2Heartbeat());
            m.applyHeartbeatList(3, history()[3]);
            expect(m.monitors.get(3)!.status).to.equal(STATUS.DOWN);
        });

        it('reads the server version', () => {
            const m = new KumaModel();
            expect(m.applyInfo({ serverTimezone: 'UTC' })).to.equal(false);
            expect(m.applyInfo(INFO_2)).to.equal(true);
            expect(m.applyInfo(INFO_2)).to.equal(false);
            expect(m.version).to.equal('2.5.13');
        });
    });

    describe('3.x events', () => {
        function model(): KumaModel {
            const m = new KumaModel();
            m.applyMonitorList(v3MonitorList(), true);
            m.applyHeartbeatLists(history());
            m.applyStatsMap(v3Stats());
            return m;
        }

        it('reads the compact list, heartbeatLists and stats', () => {
            const m = model();
            expect(m.monitors.size).to.equal(7);
            expect(m.monitors.get(2)).to.include({ status: STATUS.UP, uptime24h: 100, avgResponseTime24h: 85 });
            expect(m.monitors.get(6)).to.include({ status: STATUS.DOWN, uptime24h: 0 });
            expect(m.monitors.get(6)!.avgResponseTime24h).to.equal(undefined);
        });

        it('takes statistics from the heartbeat', () => {
            const m = model();
            m.applyHeartbeat(v3Heartbeat());
            expect(m.monitors.get(2)).to.include({
                responseTime: 14,
                uptime24h: 96.3,
                uptime30d: 99,
                avgResponseTime24h: 18.22,
            });
        });
    });

    describe('list changes', () => {
        it('updates one monitor without dropping the others', () => {
            const m = new KumaModel();
            m.applyMonitorList(v3MonitorList(), true);
            m.applyHeartbeatLists(history());
            const r = m.applyMonitorList({ 5: { ...v3MonitorList()[5], active: false } }, false);
            expect(r).to.deep.equal({ changed: [5], removed: [] });
            expect(m.monitors.size).to.equal(7);
            expect(m.monitors.get(5)).to.include({ active: false, status: STATUS.UP });
        });

        it('reports monitors missing from a full list as removed', () => {
            const m = new KumaModel();
            m.applyMonitorList(v3MonitorList(), true);
            const list = v3MonitorList();
            delete list[6];
            expect(m.applyMonitorList(list, true).removed).to.deep.equal([6]);
            expect(m.applyDelete('5')).to.deep.equal({ changed: [], removed: [5] });
            expect(m.applyDelete(99)).to.deep.equal({ changed: [], removed: [] });
            expect([...m.monitors.keys()]).to.deep.equal([1, 2, 3, 4, 7]);
        });

        it('renames the monitors inside a group when the group is renamed, moved or deleted', () => {
            // Uptime Kuma sends an update only for the edited monitor; the paths of its children must follow
            const mon = (id: number, name: string, parent: number | null, pathName: string): object => ({
                id,
                name,
                type: id === 2 ? 'http' : 'group',
                active: true,
                parent,
                pathName,
            });
            const m = new KumaModel();
            m.applyMonitorList(
                {
                    8: mon(8, 'Outer', null, 'Outer'),
                    1: mon(1, 'Home', 8, 'Outer / Home'),
                    2: mon(2, 'Proxmox', 1, 'Outer / Home / Proxmox'),
                },
                true,
            );
            // group 1 moved to the top level
            const r = m.applyMonitorList({ 1: mon(1, 'Home', null, 'Home') }, false);
            expect(r.changed).to.have.members([1, 2]);
            expect(m.monitors.get(2)!.pathName).to.equal('Home / Proxmox');
            // group 1 renamed
            m.applyMonitorList({ 1: mon(1, 'House', null, 'House') }, false);
            expect(m.monitors.get(2)!.pathName).to.equal('House / Proxmox');
            // group 1 moved under 8 again, then 8 deleted: Uptime Kuma 2.x leaves the child at the top level
            m.applyMonitorList({ 1: mon(1, 'House', 8, 'Outer / House') }, false);
            expect(m.monitors.get(2)!.pathName).to.equal('Outer / House / Proxmox');
            expect(m.applyDelete(8)).to.deep.equal({ changed: [1, 2], removed: [8] });
            expect(m.monitors.get(1)!.pathName).to.equal('House');
            expect(m.monitors.get(2)!.pathName).to.equal('House / Proxmox');
        });

        it('ignores events for unknown monitors and junk payloads', () => {
            const m = new KumaModel();
            m.applyMonitorList(v3MonitorList(), true);
            expect(m.applyHeartbeat({ monitorID: 99, status: 1 })).to.deep.equal([]);
            expect(m.applyHeartbeat(null)).to.deep.equal([]);
            expect(m.applyCertInfo(2, '{not json')).to.deep.equal([]);
            expect(m.applyStatsMap('x')).to.deep.equal([]);
            expect(m.applyMonitorList(null, true)).to.deep.equal({ changed: [], removed: [] });
        });
    });

    describe('summary and lookup', () => {
        it('counts paused monitors separately and lists down ones by path', () => {
            const m = new KumaModel();
            m.applyMonitorList(v3MonitorList(), true);
            m.applyHeartbeatLists(history());
            expect(m.summary()).to.deep.equal({
                total: 7,
                up: 5,
                down: 1,
                pending: 0,
                maintenance: 0,
                paused: 1,
                downNames: ['Dead host'],
            });
        });

        it('finds monitors by id, name or path, and only unambiguously', () => {
            const m = new KumaModel();
            m.applyMonitorList(v3MonitorList(), true);
            expect(m.find(3)?.id).to.equal(3);
            expect(m.find('3')?.id).to.equal(3);
            expect(m.find('lab ssh')?.id).to.equal(5);
            expect(m.find('Lab group / Proxmox ping')?.id).to.equal(4);
            m.applyMonitorList({ 9: { id: 9, name: 'Example', type: 'http', active: true } }, false);
            expect(m.find('Example')).to.equal(undefined);
        });
    });
});
