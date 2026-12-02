import { expect } from 'chai';
import { cleanUrl, parseSettings } from './config';
import { parseKumaTime, ratioToPercent } from './util';

describe('config', () => {
    it('reduces the address to scheme, host and port', () => {
        expect(cleanUrl('http://192.168.1.10:3001/dashboard')).to.equal('http://192.168.1.10:3001');
        expect(cleanUrl(' status.example.com ')).to.equal('http://status.example.com');
        expect(cleanUrl('https://status.example.com/')).to.equal('https://status.example.com');
        expect(cleanUrl('http://[fd00::1]:3001')).to.equal('http://[fd00::1]:3001');
        expect(cleanUrl('ftp://x')).to.equal('');
        expect(cleanUrl('')).to.equal('');
        expect(cleanUrl(undefined)).to.equal('');
    });

    it('requires the credentials of the selected method', () => {
        expect(parseSettings({ url: 'http://k:3001', authMode: 'apiKey', apiKey: ' ' }).errors).to.have.length(1);
        expect(parseSettings({ url: 'http://k:3001', authMode: 'password', username: 'a' }).errors).to.have.length(1);
        expect(parseSettings({ url: '', authMode: 'none' }).errors).to.have.length(1);
        const { settings } = parseSettings({ url: 'http://k:3001', authMode: 'none' });
        expect(settings?.client.auth).to.deep.equal({ mode: 'none' });
    });

    it('clamps numbers and defaults to verifying certificates', () => {
        const { settings } = parseSettings({
            url: 'https://k',
            authMode: 'apiKey',
            apiKey: 'uk_1',
            requestTimeout: 0,
            offlineDelay: 99999,
        });
        expect(settings).to.deep.include({ offlineDelayMs: 600_000 });
        expect(settings?.client).to.deep.include({ verifyTls: true, timeoutMs: 2000, url: 'https://k' });
        const s2 = parseSettings({
            url: 'https://k',
            authMode: 'apiKey',
            apiKey: 'x',
            verifyTls: false,
            offlineDelay: 'x',
        });
        expect(s2.settings?.client.verifyTls).to.equal(false);
        expect(s2.settings?.offlineDelayMs).to.equal(30_000);
    });

    it('normalises a pinned fingerprint and uses it only for HTTPS without CA verification', () => {
        const base = { url: 'https://k', authMode: 'none', verifyTls: false };
        const hex = 'a3e2dbf9e2121b78c25eed0496c9a2c5208e622fed363af9381a940a6f4cd685';
        const fp = parseSettings({ ...base, certFingerprint: ` ${hex} ` }).settings?.client.fingerprint;
        expect(fp).to.equal(hex.toUpperCase().match(/../g)!.join(':'));
        expect(
            parseSettings({ ...base, certFingerprint: `sha256 Fingerprint=${fp}` }).settings?.client.fingerprint,
        ).to.equal(fp);
        expect(parseSettings({ ...base, certFingerprint: 'abc' }).errors).to.have.length(1);
        expect(parseSettings({ ...base, certFingerprint: '' }).settings?.client.fingerprint).to.equal('');
        // ignored (and not validated) where it means nothing
        expect(
            parseSettings({ ...base, verifyTls: true, certFingerprint: 'abc' }).settings?.client.fingerprint,
        ).to.equal('');
        expect(
            parseSettings({ ...base, url: 'http://k', certFingerprint: 'abc' }).settings?.client.fingerprint,
        ).to.equal('');
    });
});

describe('util', () => {
    it('parses Uptime Kuma times as UTC', () => {
        expect(parseKumaTime('2026-12-02 06:34:18.725')).to.equal(Date.UTC(2026, 11, 2, 6, 34, 18, 725));
        expect(parseKumaTime('2026-12-02 06:34:18')).to.equal(Date.UTC(2026, 11, 2, 6, 34, 18));
        expect(parseKumaTime('2026-12-02T06:34:18+01:00')).to.equal(Date.UTC(2026, 11, 2, 5, 34, 18));
        expect(parseKumaTime('yesterday')).to.equal(undefined);
        expect(parseKumaTime(null)).to.equal(undefined);
    });

    it('turns ratios into percentages', () => {
        expect(ratioToPercent(0.96341)).to.equal(96.34);
        expect(ratioToPercent(1)).to.equal(100);
        expect(ratioToPercent(null)).to.equal(undefined);
        expect(ratioToPercent(1.5)).to.equal(undefined);
    });
});
