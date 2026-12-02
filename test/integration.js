const path = require('path');
const { tests } = require('@iobroker/testing');
const { expect } = require('chai');

// The mock server is written in TypeScript and shared with the unit tests
process.env.TS_NODE_PROJECT = path.join(__dirname, '..', 'tsconfig.json');
process.env.TS_NODE_TRANSPILE_ONLY = 'TRUE';
require('ts-node/register');
const { MockKuma, API_KEY } = require('./mock-kuma.ts');

/** Waits until `check` returns a truthy value or the time is up. */
async function waitFor(check, timeoutMs = 20000) {
    const end = Date.now() + timeoutMs;
    for (;;) {
        const v = await check();
        if (v) {
            return v;
        }
        if (Date.now() > end) {
            throw new Error('timed out');
        }
        await new Promise(r => setTimeout(r, 250));
    }
}

// Run integration tests - See https://github.com/ioBroker/testing for a detailed explanation and further options
tests.integration(path.join(__dirname, '..'), {
    // The harness defaults to the "dev" js-controller, whose 8.0 betas no longer create iobroker.json in
    // prepareTests. Test against the stable release until that is sorted out, then remove this line.
    controllerVersion: 'latest',
    defineAdditionalTests({ suite }) {
        suite('against a mock Uptime Kuma 3', getHarness => {
            const mock = new MockKuma('3');
            let harness;

            const valueOf = async id => (await harness.states.getStateAsync(`uptime-kuma.0.${id}`))?.val;
            const until = (id, expected, ms) => waitFor(async () => (await valueOf(id)) === expected, ms);

            before(async function () {
                this.timeout(60000);
                await mock.start();
                harness = getHarness();
                await harness.changeAdapterConfig('uptime-kuma', {
                    native: { url: mock.url, authMode: 'apiKey', apiKey: API_KEY, offlineDelay: 0 },
                });
                await harness.startAdapterAndWait(true);
            });

            after(() => mock.stop());

            it('connects and fills the object tree', async function () {
                this.timeout(30000);
                await until('info.connection', true);
                await until('server.version', '3.0.0-beta.4');
                await until('monitors.2.statusText', 'UP');
                await until('monitors.6.up', false);
                await until('monitors.2.uptime24h', 100);
                await until('summary.down', 1);
                expect(await valueOf('summary.paused')).to.equal(1);
                expect(await valueOf('summary.downList')).to.equal('Dead host');
                const ch = await harness.objects.getObjectAsync('uptime-kuma.0.monitors.2');
                expect(ch.common.name).to.equal('Lab group / Proxmox UI');
            });

            it('follows live heartbeats', async function () {
                this.timeout(20000);
                mock.heartbeat({
                    monitorID: 6,
                    status: 1,
                    time: '2026-12-02 07:00:00.000',
                    msg: '',
                    ping: 3,
                    important: true,
                });
                await until('monitors.6.up', true);
                await until('summary.down', 0);
                expect(await valueOf('summary.anyDown')).to.equal(false);
                expect(await valueOf('monitors.6.lastStatusChange')).to.equal(Date.UTC(2026, 11, 2, 7));
            });

            it('pauses a monitor when its active state is switched off', async function () {
                this.timeout(20000);
                await harness.states.setStateAsync('uptime-kuma.0.monitors.3.active', { val: false, ack: false });
                await waitFor(() => mock.callsOf('pauseMonitor').length === 1);
                expect(mock.callsOf('pauseMonitor')[0].args).to.deep.equal([3]);
                const st = await waitFor(async () => {
                    const s = await harness.states.getStateAsync('uptime-kuma.0.monitors.3.active');
                    return s && s.ack ? s : undefined;
                });
                expect(st.val).to.equal(false);
                await until('monitors.3.statusText', 'PAUSED');
            });

            it('answers sendTo commands', async function () {
                this.timeout(20000);
                const send = (cmd, msg) => new Promise(resolve => harness.sendTo('uptime-kuma.0', cmd, msg, resolve));
                const list = await send('getMonitors', {});
                expect(list.result).to.have.length(7);
                expect(list.result.find(m => m.id === 2)).to.include({ status: 'UP', path: 'Lab group / Proxmox UI' });
                expect(await send('resumeMonitor', { monitor: 'Example' })).to.deep.equal({ result: 'ok' });
                expect(mock.callsOf('resumeMonitor')[0].args).to.deep.equal([3]);
                expect(await send('pauseMonitor', { monitor: 'nope' })).to.have.property('error');
                expect(await send('nope', {})).to.have.property('error');
            });

            it('turns info.connection off when the server goes away, and back on', async function () {
                this.timeout(90000);
                await mock.stop();
                await until('info.connection', false, 30000);
                await mock.start();
                await until('info.connection', true, 70000);
            });

            it('removes the objects of a monitor deleted in Uptime Kuma', async function () {
                this.timeout(90000);
                delete mock.monitors['5'];
                // the full list after a reconnect no longer contains it
                await mock.stop();
                await until('info.connection', false, 30000);
                await mock.start();
                await until('info.connection', true, 70000);
                await waitFor(async () => !(await harness.objects.getObjectAsync('uptime-kuma.0.monitors.5')), 20000);
                await until('summary.total', 6);
            });
        });
    },
});
