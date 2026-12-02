// Minimal Uptime Kuma stand-in for tests. Speaks the 2.x flavour (socket login + JWT) or the 3.x flavour
// (API key header, or HTTP sign-in + session cookie; history only after "dashboardRendered").
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { Server, type Socket } from 'socket.io';
import { history, INFO_2, INFO_3, v2MonitorList, v3MonitorList, v3Stats } from './fixtures/kuma';

export const USER = 'admin';
export const PASSWORD = 'secret-pw';
export const API_KEY = 'uk1_testkey';
const JWT = 'jwt-token';
const COOKIE = 'better-auth.session_token=sess123';

// self-signed test certificate for 127.0.0.1 (test use only)
const TLS_CERT = readFileSync(path.join(__dirname, 'fixtures', 'test-cert.pem'));
const TLS_KEY = readFileSync(path.join(__dirname, 'fixtures', 'test-key.pem'));
export const CERT_FINGERPRINT = new X509Certificate(TLS_CERT).fingerprint256;

export class MockKuma {
    public monitors: Record<string, Record<string, unknown>>;
    public readonly calls: Array<{ event: string; args: unknown[] }> = [];
    /** HTTP requests and WebSocket upgrades received (anything a client sent after the TLS handshake). */
    public requests = 0;
    /**
     * Delay between connect and registering the event handlers. Uptime Kuma 2.x awaits database reads
     * (sendInfo) before it registers `login`, so events a client sends earlier are dropped; it emits
     * `loginRequired` only after all handlers are in place.
     */
    public handlerDelayMs = 0;
    /** Set false to make the server refuse every login. */
    public acceptLogins = true;
    private server?: http.Server;
    private io?: Server;
    private port = 0;

    /**
     * @param flavor - Uptime Kuma major version to emulate
     * @param tls - serve HTTPS with the self-signed test certificate
     */
    public constructor(
        public readonly flavor: '2' | '3',
        public readonly tls = false,
    ) {
        this.monitors = flavor === '2' ? v2MonitorList() : v3MonitorList();
    }

    public get url(): string {
        return `${this.tls ? 'https' : 'http'}://127.0.0.1:${this.port}`;
    }

    /** Starts listening (on the previous port after a stop, so clients can reconnect). */
    public async start(): Promise<number> {
        const handler = (req: http.IncomingMessage, res: http.ServerResponse): void => this.onHttp(req, res);
        this.server = this.tls
            ? https.createServer({ cert: TLS_CERT, key: TLS_KEY }, handler)
            : http.createServer(handler);
        // registered before socket.io's own listeners, so upgrades are counted too
        this.server.prependListener('request', () => this.requests++);
        this.server.prependListener('upgrade', () => this.requests++);
        this.io = new Server(this.server);
        this.io.on('connection', socket => this.onConnection(socket));
        await new Promise<void>(resolve => this.server!.listen(this.port, '127.0.0.1', resolve));
        this.port = (this.server.address() as AddressInfo).port;
        return this.port;
    }

    public async stop(): Promise<void> {
        this.io?.disconnectSockets(true);
        await new Promise<void>(resolve => (this.io ? this.io.close(() => resolve()) : resolve()));
        this.server?.closeAllConnections();
        this.io = undefined;
        this.server = undefined;
    }

    /** Sends a live heartbeat to every logged-in client. */
    public heartbeat(beat: Record<string, unknown>): void {
        this.io?.to('auth').emit('heartbeat', beat);
    }

    public callsOf(event: string): Array<{ event: string; args: unknown[] }> {
        return this.calls.filter(c => c.event === event);
    }

    private onHttp(req: http.IncomingMessage, res: http.ServerResponse): void {
        if (this.flavor === '3' && req.method === 'POST' && req.url === '/api/auth/sign-in/username') {
            let body = '';
            req.on('data', (c: Buffer) => (body += c.toString()));
            req.on('end', () => {
                let creds: Record<string, unknown> = {};
                try {
                    creds = JSON.parse(body) as Record<string, unknown>;
                } catch {
                    // empty probe
                }
                this.calls.push({ event: 'http:sign-in', args: [creds.username] });
                if (this.acceptLogins && creds.username === USER && creds.password === PASSWORD) {
                    res.writeHead(200, {
                        'content-type': 'application/json',
                        'set-cookie': `${COOKIE}; Path=/; HttpOnly`,
                    });
                    res.end(JSON.stringify({ token: 'x', user: { username: USER } }));
                } else {
                    res.writeHead(401, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({ message: 'Invalid username or password' }));
                }
            });
            return;
        }
        if (req.url?.startsWith('/socket.io')) {
            return; // handled by socket.io
        }
        res.writeHead(404, { 'content-type': 'text/html' });
        res.end('<pre>Cannot POST</pre>');
    }

    private onConnection(socket: Socket): void {
        socket.onAny((event: string, ...args: unknown[]) => {
            this.calls.push({ event, args: args.filter(a => typeof a !== 'function') });
        });
        socket.emit('info', { primaryBaseURL: null, serverTimezone: 'UTC' });
        if (this.handlerDelayMs) {
            setTimeout(() => socket.connected && this.registerHandlers(socket), this.handlerDelayMs);
        } else {
            this.registerHandlers(socket);
        }
    }

    private registerHandlers(socket: Socket): void {
        if (this.flavor === '3') {
            const auth = socket.handshake.headers.authorization;
            const cookie = socket.handshake.headers.cookie ?? '';
            const ok = this.acceptLogins && (auth === `Bearer ${API_KEY}` || cookie.includes(COOKIE));
            if (ok) {
                socket.emit('session', USER);
                this.afterLogin(socket);
            } else {
                socket.emit('loginRequired');
            }
        } else {
            socket.on('login', (data: Record<string, unknown>, cb: (r: unknown) => void) => {
                if (this.acceptLogins && data?.username === USER && data?.password === PASSWORD) {
                    cb({ ok: true, token: JWT });
                    this.afterLogin(socket);
                } else {
                    cb({ ok: false, msg: 'authIncorrectCreds', msgi18n: true });
                }
            });
            socket.on('loginByToken', (token: string, cb: (r: unknown) => void) => {
                if (this.acceptLogins && token === JWT) {
                    cb({ ok: true });
                    this.afterLogin(socket);
                } else {
                    cb({ ok: false, msg: 'authInvalidToken' });
                }
            });
        }

        const setActive = (id: unknown, active: boolean, cb: (r: unknown) => void): void => {
            if (!socket.rooms.has('auth')) {
                return cb({ ok: false, msg: 'You are not logged in.' });
            }
            const m = this.monitors[String(id)];
            if (!m) {
                return cb({ ok: false, msg: 'Monitor not found' });
            }
            m.active = active;
            cb({ ok: true, msg: active ? 'Resumed Successfully.' : 'Paused Successfully.' });
            socket.emit('updateMonitorIntoList', { [String(id)]: m });
        };
        socket.on('pauseMonitor', (id: unknown, cb: (r: unknown) => void) => setActive(id, false, cb));
        socket.on('resumeMonitor', (id: unknown, cb: (r: unknown) => void) => setActive(id, true, cb));
        socket.on('getMonitorList', (cb: (r: unknown) => void) => {
            socket.emit('monitorList', this.monitors);
            cb?.({ ok: true });
        });
        if (this.flavor === '2') {
            // as in Uptime Kuma: only after every handler is registered
            socket.emit('loginRequired');
        }
    }

    private afterLogin(socket: Socket): void {
        void socket.join('auth');
        socket.emit('monitorList', this.monitors);
        socket.emit('info', this.flavor === '2' ? INFO_2 : INFO_3);
        const h = history();
        if (this.flavor === '2') {
            for (const id of Object.keys(this.monitors)) {
                socket.emit('heartbeatList', id, h[id] ?? [], true);
                socket.emit('uptime', id, 24, 1);
                socket.emit('uptime', id, 720, 1);
                socket.emit('avgPing', id, 42);
            }
            socket.emit('certInfo', '2', JSON.stringify({ valid: true, certInfo: { daysRemaining: 30 } }));
        } else {
            socket.once('dashboardRendered', () => {
                socket.emit('heartbeatLists', h);
                socket.emit('stats', v3Stats());
            });
        }
    }
}
