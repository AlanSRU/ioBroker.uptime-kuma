import { EventEmitter } from 'node:events';
import * as http from 'node:http';
import * as https from 'node:https';
import { io, type Socket } from 'socket.io-client';
import { PinnedAgent } from './tls';
import { errorMessage } from './util';

export type AuthMode = 'apiKey' | 'password' | 'none';

/** Connection settings of the client. */
export interface ClientOptions {
    /** Base URL of the Uptime Kuma server, without trailing slash. */
    url: string;
    auth:
        | { mode: 'apiKey'; apiKey: string }
        | { mode: 'password'; username: string; password: string }
        | { mode: 'none' };
    /** false accepts any certificate (self-signed), unless `fingerprint` pins one. */
    verifyTls: boolean;
    /** With verifyTls false: SHA-256 fingerprint of the only certificate accepted ('' = any). */
    fingerprint: string;
    timeoutMs: number;
}

/** Login flavour, found on the first password login: 3.x signs in over HTTP, 2.x on the socket. */
type Flavor = 'socketLogin' | 'httpSession';

/** Server events the adapter consumes; the payloads are passed on untouched. */
export const DATA_EVENTS = [
    'info',
    'monitorList',
    'updateMonitorIntoList',
    'deleteMonitorFromList',
    'heartbeat',
    'heartbeatList',
    'heartbeatLists',
    'uptime',
    'avgPing',
    'certInfo',
    'stats',
] as const;

/**
 * Error from the client.
 * kinds: `auth` = credentials rejected or method not usable (retrying the same way will not help),
 * `connection` = server unreachable or connection lost, `command` = the server refused an action.
 */
export class KumaError extends Error {
    /**
     * @param kind - what failed (see the class description)
     * @param message - user-facing text
     */
    public constructor(
        public readonly kind: 'auth' | 'connection' | 'command',
        message: string,
    ) {
        super(message);
        this.name = 'KumaError';
    }
}

interface Ack {
    ok?: boolean;
    msg?: string;
    msgi18n?: boolean;
    token?: string;
    tokenRequired?: boolean;
}

/**
 * Socket.IO client for the Uptime Kuma dashboard API (2.x and 3.x).
 *
 * Emits:
 * - `ready` once logged in and the first monitor list has arrived (again after every reconnect),
 * - `disconnected` (reason) when an established connection drops; socket.io then reconnects by itself,
 * - `failed` (KumaError) when connecting or logging in failed. After a transport error socket.io keeps
 *   retrying; after any other error the client stops (`isStopped`) and the owner must start a new one,
 * - one event per entry of DATA_EVENTS with the server's arguments.
 */
export class KumaClient extends EventEmitter {
    private socket?: Socket;
    private flavor?: Flavor;
    private jwt?: string;
    private cookie?: string;
    private closed = false;
    private authenticated = false;
    private ready = false;
    /** One re-sign-in per connection attempt when a 3.x session cookie expired. */
    private resignedIn = false;

    /** Accepts only the pinned certificate; set when the settings pin one. */
    private readonly pinnedAgent?: PinnedAgent;

    /** @param opts - validated connection settings */
    public constructor(private readonly opts: ClientOptions) {
        super();
        if (opts.url.startsWith('https:') && !opts.verifyTls && opts.fingerprint) {
            this.pinnedAgent = new PinnedAgent(opts.fingerprint, opts.timeoutMs);
        }
    }

    /** Connects and logs in. Errors are reported through `failed`, never thrown. */
    public start(): void {
        this.closed = false;
        this.open().catch(err => this.fail(err));
    }

    /** Closes the connection for good. */
    public close(): void {
        this.closed = true;
        this.socket?.removeAllListeners();
        this.socket?.io.removeAllListeners();
        this.socket?.close();
        this.socket = undefined;
        this.ready = false;
    }

    /** True after `close()` or an error that the client does not recover from by itself. */
    public get isStopped(): boolean {
        return this.closed;
    }

    /** True while logged in and the monitor list has arrived. */
    public get isReady(): boolean {
        return this.ready;
    }

    /** Pauses a monitor. */
    public async pauseMonitor(id: number): Promise<void> {
        await this.command('pauseMonitor', id);
    }

    /** Resumes a paused monitor. */
    public async resumeMonitor(id: number): Promise<void> {
        await this.command('resumeMonitor', id);
    }

    /**
     * Connects once, logs in and resolves with the server's `info` payload, then closes.
     * Used by "Test connection" in the instance settings.
     */
    public static async probe(opts: ClientOptions): Promise<Record<string, unknown>> {
        const c = new KumaClient(opts);
        let info: Record<string, unknown> = {};
        c.on('info', (i: Record<string, unknown>) => {
            info = { ...info, ...i };
        });
        try {
            await new Promise<void>((resolve, reject) => {
                c.once('ready', () => resolve());
                c.once('failed', (e: KumaError) => reject(e));
                c.start();
                // `info` with the version may come just after the monitor list
            });
            if (!info.version) {
                await new Promise<void>(resolve => {
                    const done = (): void => resolve();
                    c.once('info', done);
                    c.socket?.timeout(2000).emit('getMonitorList', () => {
                        c.off('info', done);
                        resolve();
                    });
                });
            }
            return info;
        } finally {
            c.close();
        }
    }

    // ---- internals ----------------------------------------------------------------------------

    private async open(): Promise<void> {
        const headers: Record<string, string> = {};
        const a = this.opts.auth;
        if (a.mode === 'apiKey') {
            headers.authorization = `Bearer ${a.apiKey}`;
        } else if (a.mode === 'password') {
            if (!this.flavor) {
                this.flavor = await this.detectFlavor();
            }
            if (this.flavor === 'httpSession') {
                this.cookie ??= await this.signIn();
                headers.cookie = this.cookie;
            }
        }
        if (this.closed) {
            return;
        }
        this.connect(headers);
    }

    private connect(headers: Record<string, string>): void {
        this.socket?.removeAllListeners();
        this.socket?.io.removeAllListeners();
        this.socket?.close();
        const socket = io(this.opts.url, {
            transports: ['websocket'],
            extraHeaders: headers,
            rejectUnauthorized: this.opts.verifyTls,
            // The WebSocket upgrade goes through this agent, so the pin also guards the socket. The socket.io
            // types only allow string | boolean, but in Node the value is handed to `ws`, which takes an http.Agent.
            ...(this.pinnedAgent ? { agent: this.pinnedAgent as unknown as boolean } : {}),
            timeout: this.opts.timeoutMs,
            reconnection: true,
            reconnectionDelay: 2000,
            reconnectionDelayMax: 60_000,
        });
        this.socket = socket;

        socket.on('connect', () => {
            this.authenticated = false;
            this.ready = false;
        });
        socket.on('connect_error', err => {
            this.emit('failed', new KumaError('connection', describeConnectError(err)));
        });
        socket.on('disconnect', reason => {
            const wasReady = this.ready;
            this.ready = false;
            this.authenticated = false;
            if (wasReady && !this.closed) {
                this.emit('disconnected', reason);
            }
            // Uptime Kuma drops all sessions after a password or auth settings change. socket.io does not
            // reconnect after a server-side disconnect by itself; logging in again shows whether we still may.
            if (reason === 'io server disconnect' && !this.closed) {
                socket.connect();
            }
        });
        // 3.x: emitted on connect when the API key or session cookie was accepted
        socket.on('session', () => {
            this.authenticated = true;
        });
        // 2.x: emitted on connect when authentication is disabled on the server
        socket.on('autoLogin', () => {
            this.authenticated = true;
        });
        // Uptime Kuma registers its `login` handler only after async work on connect and drops events sent
        // earlier; `loginRequired` comes after all handlers are in place, so 2.x logs in from there.
        socket.on('loginRequired', () => {
            this.onLoginRequired(socket).catch(err => this.fail(err));
        });
        // registered first, so listeners of `ready` already see the monitor list
        for (const ev of DATA_EVENTS) {
            socket.on(ev, (...args: unknown[]) => this.emit(ev, ...args));
        }
        socket.on('monitorList', () => {
            if (!this.ready) {
                this.ready = true;
                this.authenticated = true;
                // 3.x sends heartbeat history and statistics only after the dashboard says it has rendered
                socket.emit('dashboardRendered');
                this.emit('ready');
            }
        });
    }

    /** 2.x login on the socket: with the token of an earlier login, else with user name and password. */
    private async socketLogin(socket: Socket, a: { username: string; password: string }): Promise<void> {
        if (this.jwt) {
            const res = await this.ack(socket, 'loginByToken', this.jwt);
            if (res.ok) {
                return;
            }
            this.jwt = undefined; // expired or password changed: log in properly
        }
        const res = await this.ack(socket, 'login', { username: a.username, password: a.password, token: '' });
        if (res.tokenRequired) {
            throw new KumaError(
                'auth',
                'This account uses two-factor authentication, which the adapter cannot answer. Use an account without 2FA, or an API key on Uptime Kuma 3.',
            );
        }
        if (!res.ok) {
            throw new KumaError('auth', `Login rejected: ${res.msg ?? 'unknown reason'}`);
        }
        this.jwt = res.token;
    }

    /** The server says it does not know us. What that means depends on the login method. */
    private async onLoginRequired(socket: Socket): Promise<void> {
        const a = this.opts.auth;
        if (a.mode === 'password' && this.flavor === 'socketLogin') {
            return this.socketLogin(socket, a); // 2.x says so on every connect
        }
        // Give a 'session' that may follow on the same tick a chance (3.x sends it before loginRequired otherwise)
        if (this.authenticated) {
            return;
        }
        if (a.mode === 'password' && this.flavor === 'httpSession' && !this.resignedIn) {
            // session cookie expired: sign in again once
            this.resignedIn = true;
            this.cookie = await this.signIn();
            if (!this.closed) {
                this.connect({ cookie: this.cookie });
            }
            return;
        }
        if (a.mode === 'apiKey') {
            throw new KumaError(
                'auth',
                'The API key was not accepted. API keys need Uptime Kuma 3 with "API and MCP" enabled under Settings > General, and the key must be active.',
            );
        }
        if (a.mode === 'none') {
            throw new KumaError(
                'auth',
                'Uptime Kuma requires a login. Configure an API key or user name and password.',
            );
        }
        throw new KumaError('auth', 'Uptime Kuma did not accept the session after signing in.');
    }

    /** 3.x answers the better-auth sign-in route with JSON; 2.x does not know it (HTML 404). */
    private async detectFlavor(): Promise<Flavor> {
        const res = await this.post('/api/auth/sign-in/username', {});
        return res.json ? 'httpSession' : 'socketLogin';
    }

    /** Signs in on 3.x and returns the session cookie header value. */
    private async signIn(): Promise<string> {
        const a = this.opts.auth;
        if (a.mode !== 'password') {
            throw new KumaError('auth', 'no credentials');
        }
        const res = await this.post('/api/auth/sign-in/username', { username: a.username, password: a.password });
        const body = (res.json ?? {}) as Record<string, unknown>;
        if (body.twoFactorRedirect) {
            throw new KumaError(
                'auth',
                'This account uses two-factor authentication, which the adapter cannot answer. Use an API key instead.',
            );
        }
        if (res.status === 401 || res.status === 403) {
            throw new KumaError(
                'auth',
                `Login rejected: ${typeof body.message === 'string' ? body.message : res.status}`,
            );
        }
        if (res.status === 429) {
            throw new KumaError('connection', 'Uptime Kuma rate-limited the login; retrying later');
        }
        if (res.status !== 200 || !res.cookies.length) {
            throw new KumaError('connection', `Sign-in failed with HTTP ${res.status}`);
        }
        this.resignedIn = false;
        return res.cookies.map(c => c.split(';')[0]).join('; ');
    }

    private post(path: string, body: unknown): Promise<{ status: number; json?: unknown; cookies: string[] }> {
        const url = new URL(path, `${this.opts.url}/`);
        const lib = url.protocol === 'https:' ? https : http;
        const data = JSON.stringify(body);
        return new Promise((resolve, reject) => {
            const req = lib.request(
                url,
                {
                    method: 'POST',
                    headers: {
                        'content-type': 'application/json',
                        'content-length': Buffer.byteLength(data),
                        // better-auth checks the origin of browser-style requests
                        origin: new URL(this.opts.url).origin,
                    },
                    rejectUnauthorized: this.opts.verifyTls,
                    // one-off request: no keep-alive socket left open (it would outlive a stop in compact mode);
                    // the pinned agent does not keep sockets either
                    agent: this.pinnedAgent ?? false,
                },
                res => {
                    const chunks: Buffer[] = [];
                    res.on('data', (c: Buffer) => chunks.push(c));
                    res.on('end', () => {
                        let json: unknown;
                        if (/application\/json/.test(res.headers['content-type'] ?? '')) {
                            try {
                                json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                            } catch {
                                json = undefined;
                            }
                        }
                        resolve({ status: res.statusCode ?? 0, json, cookies: res.headers['set-cookie'] ?? [] });
                    });
                },
            );
            // socket-level timeout also covers the connect phase
            req.setTimeout(this.opts.timeoutMs, () => req.destroy(new Error('timed out')));
            req.on('error', err => reject(new KumaError('connection', describeConnectError(err))));
            req.end(data);
        });
    }

    private async ack(socket: Socket, event: string, ...args: unknown[]): Promise<Ack> {
        try {
            const res: unknown = await socket.timeout(this.opts.timeoutMs).emitWithAck(event, ...args);
            return res && typeof res === 'object' ? res : {};
        } catch {
            throw new KumaError('connection', `No answer to ${event} within ${this.opts.timeoutMs / 1000} s`);
        }
    }

    private async command(event: string, ...args: unknown[]): Promise<void> {
        const socket = this.socket;
        if (!socket || !this.ready) {
            throw new KumaError('connection', 'Not connected to Uptime Kuma');
        }
        const res = await this.ack(socket, event, ...args);
        if (!res.ok) {
            throw new KumaError('command', res.msg ?? `${event} failed`);
        }
    }

    private fail(err: unknown): void {
        if (this.closed) {
            return;
        }
        const e = err instanceof KumaError ? err : new KumaError('connection', errorMessage(err));
        // Errors that reach here (HTTP sign-in, socket login, re-sign-in) are not retried by socket.io, which
        // only reconnects after transport errors (`connect_error`). Stop, so the owner starts a fresh client.
        this.close();
        this.emit('failed', e);
    }
}

function describeConnectError(err: unknown): string {
    // socket.io wraps the network error: TransportError "websocket error" with the cause in `description`
    const e = err as { message?: string; description?: { message?: string } };
    if (e.message === 'timeout') {
        return 'no answer (timeout)';
    }
    const text = e.description?.message ?? e.message ?? String(err);
    if (/self[- ]signed|unable to verify|unable to get local issuer|certificate has expired|altnames/i.test(text)) {
        return `${text}. For a self-signed certificate, turn off "Verify the server certificate" and pin its fingerprint in the instance settings.`;
    }
    return text;
}
