# Alerts and monitoring

## What you receive

| Email | From | Means | Do |
| --- | --- | --- | --- |
| "[Uptime Kuma] <monitor> DOWN/UP" immediately | the lab's alert Gmail account via Kuma | One of the 7 critical media monitors failed a check (Plex, Emby, Sonarr, Radarr, Prowlarr, SABnzbd, Requests). qBittorrent via PIA left this list on 2026-12-06: the tunnel drops a few times a week, the sysadmin restarts gluetun itself, and a VPN that stays down has the email below | Open `status.tail9af84.ts.net`; if the whole VM is down, check Proxmox; autoheal usually fixes single containers within a minute |
| "[CRITICAL] <app>: login changed / API key changed / holds a stale key / failed web login(s)" at once | n8n sysadmin | The 15-minute reporter saw a credential move or 3+ failed form logins in a quarter hour; the text says whether the stored login changed | [Locked out of an app](locked-out.md) |
| "[Homelab] <what is down>" once | n8n sysadmin | Something is down and the automatic fix, if there is one, did not bring it back within about half an hour: a VM or host, the NAS or pool, a failing disk, a service that will not start, Plex signed out or missing from plex.tv for two hours, Tailscale, every indexer. One email per issue, no repeats; the summaries list it while it stays open (`EMAIL_NOW` in settings.js) | The email says what was tried; the investigator's note may follow as a second email |
| "[Homelab] The torrent VPN has been down for over 1 h" once | n8n sysadmin | gluetun has had no exit through PIA for an hour while the media VM itself is online (`VPN_DOWN_CRIT_MIN` in settings.js). Shorter drops are normal and stay a warning in the summary; the hourly automatic gluetun restart has already been tried. Torrents and the MAM seeding job are stopped until it is back | [Troubleshooting](troubleshooting.md), "VPN cannot connect": on 2026-11-13 PIA replaced its Vancouver servers (new addresses, port and cipher) and the tunnel stayed down for 8 days |
| "Homelab summary, <date> morning/evening: ..." at 8:00 and 20:00 Pacific | n8n sysadmin | Everything else since the last summary: what is down, what the sysadmin fixed, what is new and needs you (in full), what is still waiting on you (one line each), what cleared by itself, and one line each for image updates, pending packages and waiting restarts | Skim the subject: "all services up" and "0 new" means nothing to do |
| healthchecks.io "RicksGarage is down" (once configured) | healthchecks.io | That host has not pinged for 10 minutes: power cut, network down, or host frozen | Physically check; see [Power outage](power-outage.md) |

Instant alerts and the digest both use `smtp.gmail.com:465` with SSL, sending from the separate Gmail
account to Goobs's main inbox. The app password lives only inside n8n's credential store and Kuma's
notification; if it is rotated, re-enter it in both (Kuma: Settings > Notifications > "Email now
(critical)"; n8n: Credentials > "Gmail SMTP").

## The 27 Kuma monitors

Created by `docs/kuma_setup.py`. HTTP checks every 60 s with 2 retries unless noted.

| Group | Monitors |
| --- | --- |
| Critical (instant email) | Plex `/identity`, Emby `/emby/System/Ping`, Sonarr `/ping`, Radarr `/ping`, Prowlarr `/ping`, SABnzbd `/`, qBittorrent `/api/v2/app/version` (any 2xx to 4xx counts as up, since 403 means both gluetun and qBittorrent answered), Requests `/api/v1/status` |
| Digest | Bazarr, Audiobookshelf `/healthcheck`, Storyteller, RomM, MeTube, Tautulli `/status`, Nextcloud `/status.php`, Paperless, Stirling PDF, n8n `/healthz`, Huginn `/users/sign_in`, Homepage, Scrutiny `/api/health`, Edge (TCP 192.168.1.50:80), Piper (TCP 10200), AnythingLLM `/api/ping`, TrueNAS (HTTPS UI), Proxmox RicksGarage and RicksShip (HTTPS 8006) |
| Digest, added 2026-10-28 (re-run the script) | ErsatzTV `/`, Immich `/api/server/ping`, Tdarr `/`, Unmanic `/` |
| Missing | wg-easy (off), Open WebUI (unreachable from the apps VM by design); the NFS mount and pool health are the sysadmin's checks, not Kuma's |

To add monitors: append to `MONITORS` in `docs/kuma_setup.py` and have Goobs run
`~/.local/share/homelab-ansible/bin/python docs/kuma_setup.py` on the Mac. It tunnels over SSH to the
apps VM (Kuma's port is not reachable from the LAN), prompts for the Kuma login and optionally the
Gmail app password, skips existing names, and stores nothing. Kuma 2 needs `conditions="[]"` on every
monitor (the script handles it).

## The digest workflow

Since 2026-10-22 the digest is built by the "Homelab sysadmin" workflow, which also runs the
15-minute checks and the safe fixes: see [The junior sysadmin](sysadmin.md). The webhook paths below
are unchanged.

n8n workflow "Homelab digest" (`stacks/apps/n8n/homelab-digest.workflow.json`), active. Webhook
paths, all POST on `http://n8n:5678` inside the apps stack or `http://192.168.1.53:5678` from other VMs:

| Path | Sender | Payload shape handled |
| --- | --- | --- |
| `/webhook/homelab/kuma` | Uptime Kuma notification "digest" | Kuma's JSON (`monitor.name`, `heartbeat.status`, `msg`) |
| `/webhook/homelab/diun` | Diun on the apps VM | Diun JSON (`image`, `status`, `hostname`) |
| `/webhook/homelab/scrutiny` | Scrutiny shoutrrr generic webhook | `message`/`title` |
| `/webhook/homelab/backup` | `homelab-backup` on any VM | `{"message": ...}` |
| `/webhook/homelab/other` | anything else | first 300 chars of the body |

Events are kept in the workflow's static data (max 500) and cleared when a summary email is sent.
To test: open the workflow, click the "Every day 08:00 and 20:00" node, "Execute step"; expect a "nothing to
report" or a grouped email within a minute.

## Dashboards

- **Homepage** `home.tail9af84.ts.net`: every app with a live dot (LAN siteMonitor). No API widgets
  yet; adding Sonarr/Radarr/SABnzbd/Plex widgets needs their API keys in the Homepage config, which
  would have to move into the secrets.
- **Uptime Kuma** `status.tail9af84.ts.net`: history, response times, the notification settings.
- **Scrutiny** `disks.tail9af84.ts.net`: SMART for 9 disks, refreshed daily at 04:15 by the host
  collectors. Watch `ZVTAM9MF`.
- **Tautulli** `tautulli.tail9af84.ts.net`: Plex streams and history.
- **Proxmox** UIs for host CPU, RAM, swap (RicksGarage should stay out of swap) and VM state.

## Quiet gaps to be aware of

- Only the apps VM runs Diun; image updates on the other VMs are not reported.
- No alert on pool capacity (about 80% full) or on a DEGRADED pool beyond what Scrutiny implies.
- No alert if TSDProxy's names lose their certificate or the Tailscale key expires.
- The heartbeat is the only out-of-band signal, and it is not live yet. Everything that alerts runs on
  the apps VM, so once it is live the apps VM pings its own check too (only while n8n answers):
  `docs/heartbeat_setup.py` creates the four checks and writes the URLs.
