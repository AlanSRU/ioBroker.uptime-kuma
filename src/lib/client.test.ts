import { expect } from 'chai';
import * as net from 'node:net';
import { API_KEY, CERT_FINGERPRINT, MockKuma, PASSWORD, USER } from '../../test/mock-kuma';
import { type ClientOptions, KumaClient, type KumaError } from './client';
import { fetchFingerprint, normalizeFingerprint } from './tls';

function waitFor(c: KumaClient, event: string): Promise<unknown[]> {
    return new Promise(resolve => c.once(event, (...args: unknown[]) => resolve(args)));
}

function ready(c: KumaClient): Promise<void> {
    return new Promise((resolve, reject) => {
        c.once('ready', () => resolve());
        c.once('failed', (e: KumaError) => reject(e));
        c.start();
    });
}

function failure(c: KumaClient): Promise<KumaError> {
    return new Promise((resolve, reject) => {
        c.once('ready', () => reject(new Error('unexpectedly connected')));
        c.once('failed', (e: KumaError) => resolve(e));
        c.start();
    });
}

describe('KumaClient', function () {
    this.timeout(10_000);
    const clients: KumaClient[] = [];
    const mocks: MockKuma[] = [];

    async function setup(flavor: '2' | '3', auth: ClientOptions['auth']): Promise<{ mock: MockKuma; c: KumaClient }> {
        const mock = new MockKuma(flavor);
        await mock.start();
        mocks.push(mock);
        const c = new KumaClient({ url: mock.url, auth, verifyTls: true, fingerprint: '', timeoutMs: 3000 });
        clients.push(c);
        return { mock, c };
    }

    afterEach(async () => {
        for (const c of clients.splice(0)) {
            c.close();
        }
        for (const m of mocks.splice(0)) {
            await m.stop();
        }
    });

    describe('Uptime Kuma 2.x', () => {
        it('logs in on the socket and receives the lists', async () => {
            const { c, mock } = await setup('2', { mode: 'password', username: USER, password: PASSWORD });
            const list = waitFor(c, 'monitorList');
            const uptime = waitFor(c, 'uptime');
            await ready(c);
            expect(Object.keys((await list)[0] as object)).to.have.length(7);
            expect((await uptime)[1]).to.equal(24);
            expect(mock.callsOf('login')).to.have.length(1);
            // 2.x does not know the 3.x sign-in route: the client found that out with one empty probe
            expect(mock.callsOf('http:sign-in')).to.have.length(0);
        });

        it('logs in again with the token after a reconnect', async () => {
            const { c, mock } = await setup('2', { mode: 'password', username: USER, password: PASSWORD });
            await ready(c);
            const down = waitFor(c, 'disconnected');
            await mock.stop();
            await down;
            const again = waitFor(c, 'ready');
            await mock.start();
            await again;
            expect(mock.callsOf('loginByToken')).to.have.length(1);
            expect(mock.callsOf('login')).to.have.length(1);
        });

        it('waits for loginRequired before logging in (a slow server drops earlier events)', async () => {
            const { c, mock } = await setup('2', { mode: 'password', username: USER, password: PASSWORD });
            mock.handlerDelayMs = 500;
            await ready(c);
            expect(mock.callsOf('login')).to.have.length(1);
        });

        it('reports wrong credentials as an auth error and stops', async () => {
            const { c } = await setup('2', { mode: 'password', username: USER, password: 'nope' });
            const e = await failure(c);
            expect(e.kind).to.equal('auth');
            expect(e.message).to.contain('authIncorrectCreds');
        });

        it('explains that API keys need Uptime Kuma 3', async () => {
            const { c } = await setup('2', { mode: 'apiKey', apiKey: API_KEY });
            const e = await failure(c);
            expect(e.kind).to.equal('auth');
            expect(e.message).to.contain('Uptime Kuma 3');
        });

        it('pauses and resumes a monitor', async () => {
            const { c, mock } = await setup('2', { mode: 'password', username: USER, password: PASSWORD });
            await ready(c);
            const update = waitFor(c, 'updateMonitorIntoList');
            await c.pauseMonitor(3);
            expect(((await update)[0] as Record<string, { active: boolean }>)['3'].active).to.equal(false);
            await c.resumeMonitor(3);
            expect(mock.monitors['3'].active).to.equal(true);
            let err: unknown;
            try {
                await c.pauseMonitor(99);
            } catch (e) {
                err = e;
            }
            expect((err as KumaError).kind).to.equal('command');
        });
    });

    describe('Uptime Kuma 3.x', () => {
        it('connects with an API key and asks for history', async () => {
            const { c, mock } = await setup('3', { mode: 'apiKey', apiKey: API_KEY });
            const lists = waitFor(c, 'heartbeatLists');
            const stats = waitFor(c, 'stats');
            await ready(c);
            await Promise.all([lists, stats]);
            expect(mock.callsOf('dashboardRendered')).to.have.length(1);
        });

        it('signs in over HTTP and uses the session cookie', async () => {
            const { c, mock } = await setup('3', { mode: 'password', username: USER, password: PASSWORD });
            await ready(c);
            // one empty probe to detect the flavour, one real sign-in
            expect(mock.callsOf('http:sign-in').map(x => x.args[0])).to.deep.equal([undefined, USER]);
        });

        it('rejects a wrong key and a wrong password as auth errors', async () => {
            const a = await setup('3', { mode: 'apiKey', apiKey: 'uk_wrong' });
            expect((await failure(a.c)).message).to.contain('API key was not accepted');
            const b = await setup('3', { mode: 'password', username: USER, password: 'nope' });
            const e = await failure(b.c);
            expect(e.kind).to.equal('auth');
            expect(e.message).to.contain('Invalid username or password');
        });

        it('says when the server wants a login but none is configured', async () => {
            const { c } = await setup('3', { mode: 'none' });
            expect((await failure(c)).message).to.contain('requires a login');
        });
    });

    describe('HTTPS with a self-signed certificate', () => {
        async function tlsSetup(
            flavor: '2' | '3',
            tls: Pick<ClientOptions, 'verifyTls' | 'fingerprint'>,
        ): Promise<{ mock: MockKuma; c: KumaClient }> {
            const mock = new MockKuma(flavor, true);
            await mock.start();
            mocks.push(mock);
            const auth = { mode: 'password' as const, username: USER, password: PASSWORD };
            const c = new KumaClient({ url: mock.url, auth, timeoutMs: 3000, ...tls });
            clients.push(c);
            return { mock, c };
        }

        it('connects when the pinned fingerprint matches (3.x sign-in and socket, 2.x socket login)', async () => {
            const a = await tlsSetup('3', { verifyTls: false, fingerprint: CERT_FINGERPRINT });
            await ready(a.c);
            expect(a.mock.callsOf('http:sign-in')).to.have.length(2);
            expect(a.mock.requests).to.be.greaterThan(2);
            const b = await tlsSetup('2', { verifyTls: false, fingerprint: CERT_FINGERPRINT });
            await ready(b.c);
            expect(b.mock.callsOf('login')).to.have.length(1);
        });

        it('sends nothing to a server whose certificate does not match the pin', async () => {
            const wrong = normalizeFingerprint('00'.repeat(32));
            for (const flavor of ['3', '2'] as const) {
                const { c, mock } = await tlsSetup(flavor, { verifyTls: false, fingerprint: wrong });
                const e = await failure(c);
                expect(e.kind).to.equal('connection');
                expect(e.message).to.contain('fingerprint mismatch');
                expect(mock.requests).to.equal(0);
            }
        });

        it('sends nothing on the WebSocket upgrade either when the pin does not match (API key)', async () => {
            const mock = new MockKuma('3', true);
            await mock.start();
            mocks.push(mock);
            const c = new KumaClient({
                url: mock.url,
                auth: { mode: 'apiKey', apiKey: API_KEY },
                verifyTls: false,
                fingerprint: normalizeFingerprint('00'.repeat(32)),
                timeoutMs: 3000,
            });
            clients.push(c);
            expect((await failure(c)).message).to.contain('fingerprint mismatch');
            expect(mock.requests).to.equal(0);
        });

        it('gives up on a server that accepts TCP but never answers the TLS handshake', async () => {
            const silent = net.createServer(() => undefined);
            await new Promise<void>(resolve => silent.listen(0, '127.0.0.1', resolve));
            const port = (silent.address() as net.AddressInfo).port;
            try {
                const c = new KumaClient({
                    url: `https://127.0.0.1:${port}`,
                    auth: { mode: 'password', username: USER, password: PASSWORD },
                    verifyTls: false,
                    fingerprint: CERT_FINGERPRINT,
                    timeoutMs: 1000,
                });
                clients.push(c);
                const started = Date.now();
                const e = await failure(c);
                expect(e.kind).to.equal('connection');
                expect(Date.now() - started).to.be.below(2500);
            } finally {
                silent.close();
            }
        });

        it('rejects the certificate with verification on and suggests pinning', async () => {
            const { c, mock } = await tlsSetup('2', { verifyTls: true, fingerprint: '' });
            const e = await failure(c);
            expect(e.message).to.contain('pin its fingerprint');
            expect(mock.requests).to.equal(0);
        });

        it('reads the certificate fingerprint', async () => {
            const mock = new MockKuma('2', true);
            const port = await mock.start();
            mocks.push(mock);
            expect(await fetchFingerprint('127.0.0.1', port, 2000)).to.equal(CERT_FINGERPRINT);
        });
    });

    it('reports an unreachable server as a connection error', async () => {
        const c = new KumaClient({
            url: 'http://127.0.0.1:1',
            auth: { mode: 'none' },
            verifyTls: true,
            fingerprint: '',
            timeoutMs: 2000,
        });
        clients.push(c);
        const e = await failure(c);
        expect(e.kind).to.equal('connection');
        expect(e.message).to.contain('ECONNREFUSED');
        // a socket error: socket.io keeps retrying
        expect(c.isStopped).to.equal(false);
    });

    it('stops when the sign-in request fails, so the owner can start again', async () => {
        const c = new KumaClient({
            url: 'http://127.0.0.1:1',
            auth: { mode: 'password', username: USER, password: PASSWORD },
            verifyTls: true,
            fingerprint: '',
            timeoutMs: 2000,
        });
        clients.push(c);
        const e = await failure(c);
        expect(e.kind).to.equal('connection');
        // no socket exists yet, so nothing would retry
        expect(c.isStopped).to.equal(true);
    });

    it('probe() returns the server info and closes', async () => {
        const mock = new MockKuma('3');
        await mock.start();
        mocks.push(mock);
        const info = await KumaClient.probe({
            url: mock.url,
            auth: { mode: 'apiKey', apiKey: API_KEY },
            verifyTls: true,
            fingerprint: '',
            timeoutMs: 3000,
        });
        expect(info.version).to.equal('3.0.0-beta.4');
    });
});
