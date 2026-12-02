import { createHash } from 'node:crypto';
import * as https from 'node:https';
import { isIP } from 'node:net';
import type { Duplex } from 'node:stream';
import * as tls from 'node:tls';

/**
 * Normalises a fingerprint to upper-case hex pairs separated by colons ("AB:CD:…"). A pasted
 * `openssl x509 -fingerprint` line ("sha256 Fingerprint=AB:…") is reduced to the part after "=",
 * since its label contains hex letters too.
 */
export function normalizeFingerprint(fp: string): string {
    const hex = fp
        .slice(fp.lastIndexOf('=') + 1)
        .replace(/[^0-9a-fA-F]/g, '')
        .toUpperCase();
    return hex.match(/.{1,2}/g)?.join(':') ?? '';
}

/** True for a complete SHA-256 fingerprint (32 bytes) in the {@link normalizeFingerprint} format. */
export function isSha256Fingerprint(fp: string): boolean {
    return /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(fp);
}

/** SHA-256 fingerprint of a DER certificate, in the {@link normalizeFingerprint} format. */
export function certFingerprint(raw: Buffer): string {
    return normalizeFingerprint(createHash('sha256').update(raw).digest('hex'));
}

/**
 * HTTPS agent that accepts exactly one server certificate, identified by its SHA-256 fingerprint.
 *
 * The socket is handed to the HTTP layer only after the fingerprint matched, so no request byte
 * (no password, API key or cookie) is ever written to a server that failed the check. Chain and
 * host name validation are replaced by the pin, which makes a self-signed certificate usable
 * without turning verification off. Used for both the HTTP sign-in and the WebSocket upgrade.
 * No keep-alive: a pooled socket would outlive an instance stop in compact mode.
 */
export class PinnedAgent extends https.Agent {
    /**
     * @param expected - fingerprint in {@link normalizeFingerprint} format
     * @param timeoutMs - limit for TCP connect plus TLS handshake. The request's own timeout starts only once it
     *   has its socket, which this agent hands over after the handshake, so the handshake needs a limit here.
     */
    public constructor(
        private readonly expected: string,
        private readonly timeoutMs: number,
    ) {
        super({ keepAlive: false });
    }

    /**
     * Asynchronous form of createConnection: returning undefined makes the agent wait for the callback.
     *
     * @param options - connection options from the HTTP layer (host, port, servername)
     * @param callback - receives the socket once the fingerprint matched, or the error
     */
    public createConnection(
        options: tls.ConnectionOptions,
        callback: (err: Error | null, socket?: Duplex) => void,
    ): Duplex | undefined {
        // rejectUnauthorized is false only so the handshake can finish with a self-signed certificate.
        // The connection is accepted only if the certificate's fingerprint matches the pin exactly, and the
        // HTTP layer gets the socket from the callback below, after that comparison.
        const socket = tls.connect({ ...options, rejectUnauthorized: false });
        const onError = (err: Error): void => callback(err);
        socket.once('error', onError);
        socket.setTimeout(this.timeoutMs, () =>
            socket.destroy(new Error(`No TLS handshake within ${this.timeoutMs / 1000} s`)),
        );
        socket.once('secureConnect', () => {
            socket.setTimeout(0);
            socket.removeListener('error', onError);
            const actual = certFingerprint(socket.getPeerCertificate().raw);
            if (actual !== this.expected) {
                socket.destroy();
                callback(
                    new Error(
                        `Certificate fingerprint mismatch: the server presented ${actual}, the settings expect ${this.expected}`,
                    ),
                );
                return;
            }
            callback(null, socket);
        });
        return undefined;
    }
}

/**
 * Connects once and returns the SHA-256 fingerprint of the certificate the server presents,
 * without sending any request. Used by "Read certificate fingerprint" in the instance settings.
 *
 * @param host - host name or IP address
 * @param port - TLS port
 * @param timeoutMs - limit for connect plus handshake
 */
export function fetchFingerprint(host: string, port: number, timeoutMs: number): Promise<string> {
    return new Promise((resolve, reject) => {
        const socket = tls.connect({
            host,
            port,
            servername: isIP(host) ? undefined : host,
            // Nothing is ever sent on this socket: it only reads the certificate so the user can compare and pin it.
            // Verification cannot be on here, because reading an untrusted (self-signed) certificate is the purpose.
            rejectUnauthorized: false,
        });
        socket.setTimeout(timeoutMs, () => socket.destroy(new Error(`No TLS handshake within ${timeoutMs / 1000} s`)));
        socket.once('secureConnect', () => {
            const fp = certFingerprint(socket.getPeerCertificate().raw);
            socket.end();
            resolve(fp);
        });
        socket.once('error', reject);
    });
}
