![Logo](admin/uptime-kuma.png)

# ioBroker.uptime-kuma

[![NPM version](https://img.shields.io/npm/v/iobroker.uptime-kuma.svg)](https://www.npmjs.com/package/iobroker.uptime-kuma)
[![Downloads](https://img.shields.io/npm/dm/iobroker.uptime-kuma.svg)](https://www.npmjs.com/package/iobroker.uptime-kuma)
![Number of Installations](https://iobroker.live/badges/uptime-kuma-installed.svg)
![Current version in stable repository](https://iobroker.live/badges/uptime-kuma-stable.svg)

[![NPM](https://nodei.co/npm/iobroker.uptime-kuma.png?downloads=true)](https://nodei.co/npm/iobroker.uptime-kuma/)

**Tests:** ![Test and Release](https://github.com/AlanSRU/ioBroker.uptime-kuma/workflows/Test%20and%20Release/badge.svg)

## Uptime Kuma adapter for ioBroker

Brings the monitors of an [Uptime Kuma](https://github.com/louislam/uptime-kuma) server into ioBroker. The adapter keeps a
live connection to Uptime Kuma, the same one its dashboard uses, so status changes arrive the moment Uptime Kuma sees
them, without polling. One adapter instance talks to one Uptime Kuma server.

What it gives you:

- **Per monitor**: up/down/pending/maintenance status, last message, response time, time of the last check and of the
  last status change, uptime over 24 hours, 30 days and 1 year, average response time, certificate validity and days
  remaining (HTTPS monitors)
- **Pause and resume**: switch a monitor's `active` state, or use `sendTo`
- **Summary**: how many monitors are up, down, pending, in maintenance or paused, an alarm flag when any is down, and
  the names of the ones that are down
- **Server**: Uptime Kuma version

This adapter is a community project and is not affiliated with or endorsed by the Uptime Kuma project.

## Requirements

- Uptime Kuma 2.x, or 3.x (beta at the time of writing)
- Node.js 22 or newer, js-controller 6.0.11 or newer, admin 7.6.20 or newer

## Setting up Uptime Kuma

Choose one way to log in:

- **API key (Uptime Kuma 3, recommended).** In Uptime Kuma, turn on **Settings > General > API and MCP**, then create a
  key under **Settings > API Keys**. The key gives the adapter a session of its own; your password is not stored in
  ioBroker.
- **User name and password (Uptime Kuma 2 and 3).** The account must not use two-factor authentication, because the
  adapter cannot answer the second factor. Uptime Kuma 2 has only one user, so this is the admin account.
- **None.** Only when authentication is turned off in Uptime Kuma (**Settings > Security > Disable Auth**).

API keys created in Uptime Kuma 2 are for its `/metrics` endpoint only and cannot be used here.

Over plain `http://` the password or API key crosses the network readable by anyone on the way. Use HTTPS where you can:
Uptime Kuma serves it itself when given a certificate (`UPTIME_KUMA_SSL_CERT` and `UPTIME_KUMA_SSL_KEY`), or put it behind
a reverse proxy.

## Setting up the adapter

| Setting | Meaning |
| --- | --- |
| Server address | As in the browser, e.g. `http://192.168.1.10:3001` or `https://status.example.com`. A path is ignored. |
| Verify the server certificate | HTTPS only. Leave on for a certificate from a public CA such as Let's Encrypt. Turn off for a self-signed certificate. |
| Certificate fingerprint (SHA-256) | Shown when verification is off. With a fingerprint, the adapter accepts only that one certificate and sends nothing (no password or key) to a server presenting another. **Read certificate fingerprint** fetches it from the server; compare it with the one Uptime Kuma or your reverse proxy uses before saving. Empty: any certificate is accepted, which is insecure. |
| Authentication | API key, user name and password, or none (see above). **Test connection** checks the values in the form. |
| Request timeout | How long to wait for Uptime Kuma to answer (2-60 s). |
| Report offline after | A dropped connection only sets `info.connection` to false when it stays down this long (0-600 s, default 30). Short restarts of Uptime Kuma then do not trigger alarms. |

## Objects

| Object | Contents |
| --- | --- |
| `info.connection` | Connected and logged in to Uptime Kuma |
| `server.version` | Uptime Kuma version |
| `summary.*` | `total`, `up`, `down`, `pending`, `maintenance`, `paused`; `anyDown` (alarm when an active monitor is down); `downList` (names of the monitors that are down) |
| `monitors.<id>` | One channel per monitor, named like the monitor (with its group, e.g. "Servers / Web"). `<id>` is Uptime Kuma's monitor id, so renaming a monitor keeps its history. |
| `monitors.<id>.status` | 0 = down, 1 = up, 2 = pending, 3 = maintenance; `statusText` gives the same as text, or `PAUSED` |
| `monitors.<id>.up` | true only while the monitor is active and up |
| `monitors.<id>.active` | **Writable**: false pauses the monitor in Uptime Kuma, true resumes it |
| `monitors.<id>.message` | Message of the last check (shortened to 1000 characters) |
| `monitors.<id>.responseTime` | Response time of the last check in ms (empty when the check had none, e.g. when down) |
| `monitors.<id>.lastCheck`, `lastStatusChange` | Times as epoch milliseconds |
| `monitors.<id>.uptime24h`, `uptime30d`, `uptime1y` | Uptime in % |
| `monitors.<id>.avgResponseTime24h` | Average response time over 24 hours in ms |
| `monitors.<id>.certValid`, `certDaysRemaining`, `certExpires` | Only for monitors that check a TLS certificate |

Group monitors appear like any other monitor. When a monitor is deleted in Uptime Kuma, its objects are deleted too,
unless you set up history or another custom setting on one of its states; then they stay and the log says so.

## Script commands

All commands answer with `{ result }` or `{ error }`. `monitor` is the monitor id or its unique name.

```js
// All monitors with their current status
sendTo('uptime-kuma.0', 'getMonitors', {}, res => log(JSON.stringify(res.result)));

// Pause and resume (e.g. during planned maintenance)
sendTo('uptime-kuma.0', 'pauseMonitor', { monitor: 'Web server' }, res => log(JSON.stringify(res)));
sendTo('uptime-kuma.0', 'resumeMonitor', { monitor: 12 }, res => log(JSON.stringify(res)));
```

## Known limitations

- The adapter uses the Socket.IO interface of the Uptime Kuma dashboard. Uptime Kuma does not document it as a public API,
  so a future Uptime Kuma release may change it. The adapter is tested against Uptime Kuma 2.5.13 and 3.0.0-beta.4.
- Accounts with two-factor authentication cannot be used with a password; use an API key (Uptime Kuma 3).
- Uptime Kuma 3 sends certificate details at most once a minute per monitor, so `cert*` states can take a minute to appear.

## Changelog
<!--
    Placeholder for the next version (at the beginning of the line):
    ### **WORK IN PROGRESS**
-->
### **WORK IN PROGRESS**

- (Alan Paris) Certificate pinning: with verification off, accept only the server certificate with the configured SHA-256 fingerprint
- (Alan Paris) Monitors inside a group are renamed when the group is renamed, moved or deleted
- (Alan Paris) Uptime Kuma 2: log in only once the server is ready for it; right after a server start the first login could go unanswered

### 0.0.2 (2026-12-02)

- (Alan Paris) Initial version: live monitor status, statistics, certificate info, summary, pause and resume

## License

MIT License

Copyright (c) 2026 Alan Paris <alan.paris@scottish.rugby>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
