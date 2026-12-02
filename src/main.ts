/*
 * ioBroker adapter for Uptime Kuma, using the Socket.IO API of its dashboard (Uptime Kuma 2.x and 3.x).
 */
import * as utils from '@iobroker/adapter-core';
import { KumaClient, KumaError } from './lib/client';
import { cleanUrl, parseSettings, type Settings } from './lib/config';
import { KumaModel, STATUS_NAMES } from './lib/model';
import { ObjectWriter } from './lib/objects';
import { monitorId, writeMonitor, writeServer, writeSummary } from './lib/states';
import { fetchFingerprint } from './lib/tls';
import { errorMessage, toNumber } from './lib/util';

/** After a rejected login the same credentials are tried again after this long (they may have been fixed). */
const AUTH_RETRY_MS = 5 * 60_000;
/** Back-off for restarting the client after a connection error it does not retry by itself. */
const RESTART_MIN_MS = 5_000;
const RESTART_MAX_MS = 5 * 60_000;

class UptimeKuma extends utils.Adapter {
    private settings?: Settings;
    private client?: KumaClient;
    private writer!: ObjectWriter;
    private readonly model = new KumaModel();
    private unloaded = false;

    private isConnected = false;
    private offlineTimer?: ioBroker.Timeout;
    private retryTimer?: ioBroker.Timeout;
    private lastErrorText = '';
    /** A connection failure was logged as a warning; reset by the next successful connection. */
    private connectWarned = false;
    private connectedOnce = false;
    private restartDelay = RESTART_MIN_MS;

    /** Monitors whose states need writing, and whether summary/server do; flushed one at a time. */
    private readonly dirty = new Set<number>();
    private readonly removed = new Set<number>();
    private dirtySummary = false;
    private dirtyServer = false;
    private flushing?: Promise<void>;
    /** Channel name written per monitor, to follow renames in Uptime Kuma. */
    private readonly channelNames = new Map<number, string>();

    public constructor(options: Partial<utils.AdapterOptions> = {}) {
        super({ ...options, name: 'uptime-kuma' });
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    // ---- lifecycle --------------------------------------------------------------------------

    private async onReady(): Promise<void> {
        this.writer = new ObjectWriter(this, () => this.unloaded);
        await this.setState('info.connection', false, true);

        const { settings, errors } = parseSettings(this.config);
        if (!settings) {
            for (const e of errors) {
                this.log.error(`Configuration: ${e}`);
            }
            this.log.error('Not connecting. Fix the instance settings and save them.');
            return;
        }
        this.settings = settings;
        if (settings.client.url.startsWith('http:') && settings.client.auth.mode !== 'none') {
            this.log.warn('Using plain HTTP: the API key or password is sent unencrypted.');
        }
        if (settings.client.url.startsWith('https:') && !settings.client.verifyTls) {
            if (settings.client.fingerprint) {
                this.log.info(`Accepting only the Uptime Kuma certificate ${settings.client.fingerprint}`);
            } else {
                this.log.warn(
                    'Certificate verification is turned off: any server can pose as Uptime Kuma. Pin the certificate fingerprint in the instance settings.',
                );
            }
        }

        await this.writer.load();
        if (this.unloaded) {
            return;
        }
        this.subscribeStates('monitors.*.active');
        this.log.info(`Connecting to Uptime Kuma at ${settings.client.url}`);
        this.startClient();
    }

    private onUnload(callback: () => void): void {
        this.unloaded = true;
        try {
            if (this.offlineTimer) {
                this.clearTimeout(this.offlineTimer);
            }
            if (this.retryTimer) {
                this.clearTimeout(this.retryTimer);
            }
            this.client?.removeAllListeners();
            this.client?.close();
            this.setState('info.connection', false, true).catch(() => {
                // the states database may already be closed
            });
        } catch {
            // nothing left to clean up
        }
        callback();
    }

    // ---- connection -------------------------------------------------------------------------

    private startClient(): void {
        if (this.unloaded || !this.settings) {
            return;
        }
        this.retryTimer = undefined;
        const c = new KumaClient(this.settings.client);
        this.client = c;
        const m = this.model;

        c.on('ready', () => this.onClientReady());
        c.on('disconnected', (reason: string) => this.onClientDown(`connection lost (${reason})`));
        c.on('failed', (err: KumaError) => this.onClientFailed(err));

        c.on('info', (info: unknown) => {
            if (m.applyInfo(info)) {
                this.dirtyServer = true;
                this.scheduleFlush();
            }
        });
        c.on('monitorList', (list: unknown) => {
            const r = m.applyMonitorList(list, true);
            this.markDirty(r.changed, r.removed);
        });
        c.on('updateMonitorIntoList', (list: unknown) => this.markDirty(m.applyMonitorList(list, false).changed));
        c.on('deleteMonitorFromList', (id: unknown) => {
            const r = m.applyDelete(id);
            this.markDirty(r.changed, r.removed);
        });
        c.on('heartbeat', (beat: unknown) => this.markDirty(m.applyHeartbeat(beat)));
        c.on('heartbeatList', (id: unknown, list: unknown) => this.markDirty(m.applyHeartbeatList(id, list)));
        c.on('heartbeatLists', (lists: unknown) => this.markDirty(m.applyHeartbeatLists(lists)));
        c.on('uptime', (id: unknown, period: unknown, ratio: unknown) =>
            this.markDirty(m.applyUptime(id, period, ratio)),
        );
        c.on('avgPing', (id: unknown, ms: unknown) => this.markDirty(m.applyAvgPing(id, ms)));
        c.on('stats', (map: unknown) => this.markDirty(m.applyStatsMap(map)));
        c.on('certInfo', (id: unknown, json: unknown) => this.markDirty(m.applyCertInfo(id, json)));
        c.start();
    }

    private onClientReady(): void {
        if (this.offlineTimer) {
            this.clearTimeout(this.offlineTimer);
            this.offlineTimer = undefined;
        }
        this.lastErrorText = '';
        this.connectWarned = false;
        this.restartDelay = RESTART_MIN_MS;
        if (!this.isConnected) {
            this.isConnected = true;
            this.setState('info.connection', true, true).catch(e =>
                this.log.debug(`Cannot set info.connection: ${errorMessage(e)}`),
            );
            this.log.info(
                `${this.connectedOnce ? 'Connection to Uptime Kuma restored' : 'Connected to Uptime Kuma'}` +
                    ` (${this.model.monitors.size} monitors)`,
            );
            this.connectedOnce = true;
        }
    }

    /** A dropped connection only counts as offline when it stays down for the configured delay. */
    private onClientDown(text: string): void {
        if (this.unloaded || !this.isConnected || this.offlineTimer) {
            return;
        }
        this.log.debug(`Uptime Kuma: ${text}`);
        this.offlineTimer = this.setTimeout(() => {
            this.offlineTimer = undefined;
            if (this.client?.isReady || !this.isConnected) {
                return;
            }
            this.isConnected = false;
            this.setState('info.connection', false, true).catch(e =>
                this.log.debug(`Cannot set info.connection: ${errorMessage(e)}`),
            );
            this.log.warn(`Lost the connection to Uptime Kuma: ${text}; reconnecting`);
        }, this.settings?.offlineDelayMs ?? 0);
    }

    private onClientFailed(err: KumaError): void {
        if (this.unloaded) {
            return;
        }
        const text = err.message;
        // Connection failures warn once until the next successful connection (the texts vary from attempt to
        // attempt, e.g. the local port, so comparing them is not enough). Once connected, an outage is reported
        // by the offline timer instead. Auth errors are logged as errors whenever the reason changes.
        if (err.kind === 'auth') {
            if (text !== this.lastErrorText) {
                this.lastErrorText = text;
                this.log.error(`Uptime Kuma: ${text}`);
            } else {
                this.log.debug(`Uptime Kuma: ${text}`);
            }
        } else if (!this.connectedOnce && !this.connectWarned) {
            this.connectWarned = true;
            this.log.warn(`Cannot connect to Uptime Kuma: ${text}; retrying with back-off`);
        } else {
            this.log.debug(`Uptime Kuma: ${text}`);
        }
        if (!this.client?.isStopped) {
            // socket.io is retrying by itself
            if (this.isConnected) {
                this.onClientDown(text);
            }
            return;
        }
        // the client has stopped; nothing will come in until a new one is started
        this.client.removeAllListeners();
        this.client = undefined;
        let delay: number;
        if (err.kind === 'auth') {
            if (this.isConnected) {
                this.isConnected = false;
                this.setState('info.connection', false, true).catch(() => undefined);
            }
            delay = AUTH_RETRY_MS;
        } else {
            if (this.isConnected) {
                this.onClientDown(text);
            }
            delay = this.restartDelay;
            this.restartDelay = Math.min(this.restartDelay * 2, RESTART_MAX_MS);
        }
        if (!this.retryTimer) {
            this.retryTimer = this.setTimeout(() => this.startClient(), delay);
        }
    }

    // ---- writing states ---------------------------------------------------------------------

    private markDirty(changed: number[], removed: number[] = []): void {
        if (!changed.length && !removed.length) {
            return;
        }
        for (const id of changed) {
            this.dirty.add(id);
        }
        for (const id of removed) {
            this.dirty.delete(id);
            this.removed.add(id);
        }
        this.dirtySummary = true;
        this.scheduleFlush();
    }

    private scheduleFlush(): void {
        if (this.flushing || this.unloaded) {
            return;
        }
        this.flushing = this.flush()
            .catch(e => this.log.warn(`Writing states failed: ${errorMessage(e)}`))
            .finally(() => {
                this.flushing = undefined;
                if (this.dirty.size || this.removed.size || this.dirtySummary || this.dirtyServer) {
                    this.scheduleFlush();
                }
            });
    }

    /** Writes everything marked dirty; events arriving meanwhile are picked up by the next round. */
    private async flush(): Promise<void> {
        const w = this.writer;
        if (this.removed.size) {
            const ids = [...this.removed];
            this.removed.clear();
            for (const id of ids) {
                if (w.has(monitorId(id))) {
                    this.channelNames.delete(id);
                    if (await w.remove(monitorId(id))) {
                        this.log.info(`Monitor ${id} was deleted in Uptime Kuma; removed its objects`);
                    }
                }
            }
        }
        if (this.model.listComplete) {
            // objects of monitors deleted while the adapter was not running
            const keep = [...this.model.monitors.keys()].map(String);
            for (const key of await w.removeStale('monitors', keep)) {
                this.log.info(`Monitor ${key} no longer exists in Uptime Kuma; removed its objects`);
            }
        }
        if (this.dirty.size) {
            const ids = [...this.dirty];
            this.dirty.clear();
            for (const id of ids) {
                const m = this.model.monitors.get(id);
                if (!m || this.unloaded) {
                    continue;
                }
                await writeMonitor(w, m);
                const prevName = this.channelNames.get(id);
                if (prevName !== undefined && prevName !== m.pathName) {
                    await this.extendObject(monitorId(id), { common: { name: m.pathName } });
                }
                this.channelNames.set(id, m.pathName);
            }
        }
        if (this.dirtySummary && this.model.listComplete) {
            this.dirtySummary = false;
            await writeSummary(w, this.model);
        }
        if (this.dirtyServer) {
            this.dirtyServer = false;
            await writeServer(w, this.model);
        }
    }

    // ---- commands ---------------------------------------------------------------------------

    private async onStateChange(id: string, state: ioBroker.State | null | undefined): Promise<void> {
        if (!state || state.ack || this.unloaded) {
            return;
        }
        const rel = id.slice(this.namespace.length + 1);
        const m = /^monitors\.(\d+)\.active$/.exec(rel);
        if (!m) {
            this.log.debug(`No handler for ${rel}`);
            return;
        }
        const monitor = this.model.monitors.get(Number(m[1]));
        try {
            if (!monitor) {
                throw new Error('unknown monitor');
            }
            await this.setMonitorActive(monitor.id, !!state.val);
            await this.setState(rel, { val: !!state.val, ack: true });
        } catch (err) {
            this.log.warn(`Cannot ${state.val ? 'resume' : 'pause'} monitor ${m[1]}: ${errorMessage(err)}`);
            // show the real value again
            if (monitor) {
                await this.setState(rel, { val: monitor.active, ack: true });
            }
        }
    }

    private async setMonitorActive(id: number, active: boolean): Promise<void> {
        if (!this.client) {
            throw new KumaError('connection', 'Not connected to Uptime Kuma');
        }
        const name = this.model.monitors.get(id)?.pathName ?? id;
        this.log.info(`${active ? 'Resuming' : 'Pausing'} monitor "${name}"`);
        if (active) {
            await this.client.resumeMonitor(id);
        } else {
            await this.client.pauseMonitor(id);
        }
    }

    // ---- messages ---------------------------------------------------------------------------

    private async onMessage(obj: ioBroker.Message): Promise<void> {
        if (!obj || typeof obj !== 'object') {
            return;
        }
        const reply = (res: unknown): void => {
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, res as ioBroker.MessagePayload, obj.callback);
            }
        };
        const msg = (obj.message && typeof obj.message === 'object' ? obj.message : {}) as Record<string, unknown>;
        try {
            switch (obj.command) {
                case 'testConnection':
                    return reply({ result: await this.testConnection(msg) });
                case 'readFingerprint': {
                    const url = cleanUrl(msg.url);
                    if (!url.startsWith('https:')) {
                        return reply({ error: 'Enter an https:// address first' });
                    }
                    const u = new URL(url);
                    // URL keeps the brackets of an IPv6 literal; tls.connect wants the bare address
                    const host = u.hostname.replace(/^\[(.*)\]$/, '$1');
                    const fp = await fetchFingerprint(host, Number(u.port) || 443, 10_000);
                    // `native` makes the admin put the value into the form field
                    return reply({ native: { certFingerprint: fp }, result: fp });
                }
                case 'getMonitors':
                    return reply({
                        result: [...this.model.monitors.values()].map(m => ({
                            id: m.id,
                            name: m.name,
                            path: m.pathName,
                            type: m.type,
                            active: m.active,
                            status: m.status === undefined ? null : STATUS_NAMES[m.status],
                            message: m.message ?? null,
                            responseTime: m.responseTime ?? null,
                            uptime24h: m.uptime24h ?? null,
                        })),
                    });
                case 'pauseMonitor':
                case 'resumeMonitor': {
                    const ref = msg.monitor ?? msg.id ?? msg.name;
                    const monitor = this.model.find(typeof ref === 'string' ? (toNumber(ref) ?? ref) : ref);
                    if (!monitor) {
                        return reply({ error: 'monitor not found (give its id or its unique name in "monitor")' });
                    }
                    await this.setMonitorActive(monitor.id, obj.command === 'resumeMonitor');
                    return reply({ result: 'ok' });
                }
                default:
                    return reply({ error: `Unknown command ${obj.command}` });
            }
        } catch (err) {
            reply({ error: errorMessage(err) });
        }
    }

    /** "Test connection" in the instance settings: uses the values in the form, not the saved ones. */
    private async testConnection(form: Record<string, unknown>): Promise<string> {
        const merged = { ...this.config, ...form } as Record<string, unknown>;
        const { settings, errors } = parseSettings(merged);
        if (!settings) {
            throw new Error(errors.join(' '));
        }
        const info = await KumaClient.probe(settings.client);
        return `Connected: Uptime Kuma ${typeof info.version === 'string' ? info.version : '(version not reported)'}`;
    }
}

if (require.main !== module) {
    module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new UptimeKuma(options);
} else {
    (() => new UptimeKuma())();
}
