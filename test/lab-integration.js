// Manual end-to-end run against the lab Uptime Kuma servers (not part of `npm test`; needs .lab/).
// Usage: KUMA=3 npx mocha test/lab-integration.js --exit   (KUMA=2 for the 2.5 server with password login)
const fs = require('fs');
const path = require('path');
const { tests } = require('@iobroker/testing');
const { expect } = require('chai');

const root = path.join(__dirname, '..');
const env = Object.fromEntries(
    fs
        .readFileSync(path.join(root, '.lab/lab.env'), 'utf8')
        .trim()
        .split('\n')
        .map(l => l.split(/=(.*)/s).slice(0, 2)),
);
const v3 = process.env.KUMA !== '2';
const native = v3
    ? {
          url: `http://${env.KUMA_HOST}:3002`,
          authMode: 'apiKey',
          apiKey: fs.readFileSync(path.join(root, '.lab/apikey3.txt'), 'utf8').trim(),
      }
    : { url: `http://${env.KUMA_HOST}:3001`, authMode: 'password', username: env.KUMA_USER, password: env.KUMA_PASS };

tests.integration(root, {
    controllerVersion: 'latest',
    defineAdditionalTests({ suite }) {
        suite(`against the lab Uptime Kuma ${v3 ? '3' : '2'}`, getHarness => {
            it('fills the object tree from a real server', async function () {
                this.timeout(120000);
                const harness = getHarness();
                await harness.changeAdapterConfig('uptime-kuma', { native });
                await harness.startAdapterAndWait(true);
                // long enough for a beat of every monitor (interval 20 s) and 3.x's certInfo
                await new Promise(r => setTimeout(r, 70000));
                const keys = await new Promise((res, rej) =>
                    harness.states.getKeys('uptime-kuma.0.*', (e, k) => (e ? rej(e) : res(k))),
                );
                const states = {};
                for (const k of keys) {
                    states[k] = await harness.states.getStateAsync(k);
                }
                const rows = Object.entries(states)
                    .filter(([, s]) => s)
                    .map(([id, s]) => `${id.replace('uptime-kuma.0.', '').padEnd(36)} ${JSON.stringify(s.val).slice(0, 70)}`)
                    .sort();
                console.log(rows.join('\n'));
                expect(states['uptime-kuma.0.info.connection'].val).to.equal(true);
            });
        });
    },
});
