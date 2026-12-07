// Shared constants for the "Homelab sysadmin" workflow. docs/build_sysadmin_workflow.py pastes
// this file at the top of every Code node, so change it here and rebuild, not inside n8n.
const SETTINGS = {
  // Automatic fixes run (within FIX_PER_HOUR / FIX_PER_DAY) since the 2026-10-23 digest review;
  // false = report-only, fixes are decided and logged as "would run", nothing is executed.
  FIXES_ENABLED: true,
  // arr-blocklist: dead downloads (0 bytes after 48 h) and "not an upgrade" imports stuck 48 h.
  // On since 2026-10-26 (Goobs: "blocklist"); false = those are only reported.
  BLOCKLIST_ENABLED: true,
  // Image updates (Goobs, 2026-10-26): Diun reports new images; services on a VM's auto-update
  // list (hosts.yml auto_update) get the "update" fix between UPDATE_HOURS (Pacific), the rest are
  // listed for a manual update. false = all of them are only listed.
  AUTO_UPDATE: true,
  UPDATE_HOURS: [3, 5],
  // Plex Remote Access stays on (see D05): when it is off, or plex.tv stops listing the
  // server, plex-remote-on puts it back. false = Plex is meant to be LAN/Tailscale-only.
  PLEX_REMOTE: true,
  // VMs that must report; a silent one is itself a critical issue.
  // transcode (VM 206, RicksPortalGun, the second Tdarr node) since 2026-10-27; drop it here and in
  // docs/build_sysadmin_workflow.py HOSTS when that VM is retired.
  HOSTS: ['edge', 'media', 'gpu', 'apps', 'ai', 'transcode'],
  HOST_IP: { edge: '192.168.1.50', media: '192.168.1.51', gpu: '192.168.1.52', apps: '192.168.1.53', ai: '192.168.1.54', transcode: '192.168.1.55' },
  SILENT_AFTER_MIN: 40,
  // Per target (host + verb + name): at most one fix an hour and three a day.
  FIX_PER_HOUR: 1,
  FIX_PER_DAY: 3,
  // Services the ops door never restarts (mirrors ops_never in ansible group_vars).
  NEVER_RESTART: ['n8n', 'postgres', 'redis', 'tailscale', 'immich-db', 'immich-redis', 'romm-db', 'authentik-db', 'authentik-redis', 'scrutiny-influx'],
  // Email at once only when something is down (Goobs, 2026-12-06): a critical whose key (after the
  // host) starts with one of these, once per issue, with no repeats. One that has an automatic fix
  // emails only when it is still critical EMAIL_AFTER_FIX_MIN later, so a fix that worked sends
  // nothing. Every other issue waits for the 08:00 / 20:00 summary. The login and API-key ones are
  // not outages: someone changed a credential, and that should not wait 12 hours.
  EMAIL_NOW: ['silent:', 'nas-down', 'pve-node:', 'vm-down:', 'pve-quorum', 'pve-offline:', 'pool-state:', 'scrub-errors:', 'smart:',
    'kernel-oops', 'stuck-io', 'disk-missing:', 'disk:', 'nfs', 'crashloop:', 'unhealthy:', 'missing:', 'qb-vpn',
    'plex-signin', 'plex-remote', 'plex-listed', 'ts-offline', 'ts-route', 'sonarr-health:IndexerStatusCheck', 'radarr-health:IndexerStatusCheck',
    'login-', 'apikey'],
  EMAIL_AFTER_FIX_MIN: 25,
  // Issues nothing in the lab can fix: [pattern on "key title", why]. They become a one-line note
  // in the summary: no email, no fix attempt, no investigation.
  KNOWN: [
    ['New ZFS version or feature flags', 'Never upgrade the pool (hard rule); TrueNAS shows this for good'],
    [':plex-nat ', 'Starlink is carrier NAT; Plex reaches outside apps through its relay'],
  ],
  // A fix tried this often since its issue opened, with the issue still there, is given up: the
  // summary lists it as waiting on Goobs and nothing retries until the issue has cleared once.
  FIX_GIVE_UP: 6,
  // An issue resolves only after this many checks of its scope (15 min apart) without it, so a value
  // hovering at a threshold or one failed API read does not open and close it all day. One that
  // comes back within FLAP_WINDOW_H keeps its first-seen time and counts as "came and went".
  CLEAR_AFTER_RUNS: 3,
  FLAP_WINDOW_H: 6,
  // Thresholds
  POOL_WARN_TB: 4, POOL_CRIT_TB: 3,          // DeepData free; Tdarr pauses below 3 TB
  DISK_WARN: 80, DISK_CRIT: 90,              // percent used, VM disks and Proxmox storage
  // A VM disk also needs to be this low before it counts: on big disks (gpu's 96 GB, where the
  // transcode caches swing by 15 GB) 80% still leaves plenty. Small disks hit both at once.
  DISK_WARN_FREE_GB: 15, DISK_CRIT_FREE_GB: 8,
  DISK_SKIP: ['/srv/usenet-incomplete'],     // SABnzbd's scratch disk has its own rule (sab-disk)
  MEM_WARN: 90, MEM_CRIT: 95,                // percent used
  // Proxmox hosts: VMs have fixed memory (no ballooning), so RicksGarage sits near 90% by design.
  // Warn on headroom instead; host swap (SWAP_WARN_BYTES) is the real pressure signal.
  PVE_MEM_FREE_WARN_GB: 1.5,
  SWAP_WARN_BYTES: 256 * 1024 * 1024,        // Proxmox hosts
  // VMs: swap left over from a spike is harmless; pages read back in from swap mean RAM is short now.
  SWAP_IN_WARN_MB: 100,                      // per 15 minutes
  LOAD_FACTOR: 2,                            // 15-min load over this x cores = warning
  BACKUP_WARN_H: 26, BACKUP_CRIT_H: 50,
  RESTARTS_WARN: 3, RESTARTS_CRIT: 10,       // per container per hour
  RECLAIM_WARN_GB: 20,
  QUEUE_WARN: 20,                            // stuck arr items
  // A finished download that Sonarr/Radarr holds back as "matched by ID" (the release name did not
  // parse to the title, the grab history did) gets the arr-import fix once it has sat this long:
  // the door imports it when the app's own manual-import check has no objection (31 such items sat
  // for up to 13 days in 2026-12). false = they are only listed. A download that IMPORT_TRIES
  // runs did not import is listed for Goobs like any other stuck import.
  AUTO_IMPORT: true,
  IMPORT_AFTER_H: 2,
  IMPORT_TRIES: 3,
  // plex.tv drops the server for about 30 minutes most mornings around 05:22 (Starlink's carrier
  // NAT; re-publishing does not help and it clears by itself). Only longer than this is critical.
  PLEX_UNLISTED_CRIT_MIN: 120,
  // The torrent VPN (gluetun/PIA) without an exit IP is a warning at first, because short drops heal
  // on their own; after this long it is critical and emails at once (the 2026-11-13 outage ran 8 days).
  VPN_DOWN_CRIT_MIN: 60,
  STUCK_RETRY_H: 24, STUCK_BLOCKLIST_H: 48,
  // SABnzbd's temp disk is 200 GB (scratch disk, 2026-10-22); SABnzbd itself pauses at 20 GB free.
  SAB_DISK_WARN_GB: 30, SAB_DISK_CRIT_GB: 22,
  TDARR_IDLE_H: 6,                           // hours of scheduled time; the library schedule pauses 17:00-23:00 PT
  TDARR_PAUSE_HOURS: [17, 23],
  LOGIN_FAILS_CRIT: 3,                       // failed arr web logins per 15 min that email at once
  // One Plex transcode session this big, or this old and over 5 GB: usually Live TV left playing,
  // which keeps every segment (36 GB in 4 h on 2026-10-29). Warning only; nothing is fixed from here.
  TRANSCODE_SESSION_WARN_GB: 15, TRANSCODE_SESSION_WARN_H: 4,
  // Seagate packs three 16-bit counters into SMART 188 (command timeouts), and Scrutiny reads the
  // raw number (4295032833 = 1/1/1) as a failure. Below this many timeouts it is only information.
  SMART_TIMEOUTS_WARN: 5,
  KEY_WARN_DAYS: 14, CERT_WARN_DAYS: 14,
  SCRUB_WARN_DAYS: 45,
  PVE_EXPECT_RUNNING: [110, 201, 202, 203, 204, 205, 206],
  PVE_EXPECT_STOPPED: [113, 117],
  TZ: 'America/Los_Angeles',
  // Chat page (sysadmin.<tailnet>). CHAT_FIXES_ENABLED lets a fix proposed in chat run after Goobs
  // presses Confirm; it is separate from FIXES_ENABLED, which gates the automatic ones.
  // On since 2026-10-22 20:32Z (Goobs: "CHAT_FIXES_ENABLED on"); false = chat proposes but Confirm does nothing.
  CHAT_FIXES_ENABLED: true,
  CHAT_FIX_PER_HOUR: 2,                      // per target, counting automatic fixes too
  CHAT_FIX_PER_DAY: 10,                      // all chat fixes together
  CHAT_CONFIRM_MIN: 15,                      // a proposal expires after this
  // The investigator (stacks/apps/sysadmin-investigator, Goobs's 2026-10-27 pick "hybrid"): the chat's
  // `investigate` tool hands it hard questions; AUTO_INVESTIGATE also sends it each new critical
  // alert email and emails its note as a follow-up, but not for an issue it looked at in the last
  // INVESTIGATE_AGAIN_DAYS (42 of 53 cases up to 2026-12-06 repeated two issues). Its spend caps are in
  // stacks/apps/compose.yaml (DAILY_USD, PER_DAY, AUTO_PER_DAY). A fix script it proposes runs only
  // after Confirm, through the ops door's run-approved verb, within RUN_MAX_CHARS / RUN_MAX_LINES.
  INVESTIGATOR_ENABLED: true,
  AUTO_INVESTIGATE: true,
  INVESTIGATE_AGAIN_DAYS: 14,
  RUN_MAX_CHARS: 3000,
  RUN_MAX_LINES: 25,
  // Telegram bot (stacks/apps/sysadmin-telegram). Pushes go to POST sysadmin-telegram:3004/notify;
  // a Telegram failure never holds up the email.
  TELEGRAM_ALERTS: true,                     // every critical email is also pushed to Telegram
  TELEGRAM_DIGEST: false,                    // the 08:00 / 20:00 summary is also sent to Telegram (email only when false)
};
const TB = 1e12, GB = 1e9, H = 3600e3;
const now = Date.now();
const fmtT = (ms) => new Date(ms).toLocaleString('en-US', { timeZone: SETTINGS.TZ, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const gb = (b) => `${(b / GB).toFixed(1)} GB`;
const tb = (b) => `${(b / TB).toFixed(2)} TB`;
const dur = (ms) => { const h = ms / H; return h < 1 ? `${Math.round(h * 60)} min` : h < 48 ? `${Math.round(h)} h` : `${Math.round(h / 24)} d`; };
const ago = (ms) => dur(now - ms);
const size = (b) => (b >= GB ? gb(b) : `${Math.round(b / 1e6)} MB`);
const ptHour = (ms) => Number(new Date(ms).toLocaleString('en-US', { timeZone: SETTINGS.TZ, hour: 'numeric', hourCycle: 'h23' }));
// One issue: key is stable across runs so the store can track first/last seen and emails.
// Does this issue email at once when critical (EMAIL_NOW), and may the investigator look at it now?
const emailsNow = (key) => { const k = String(key).slice(String(key).indexOf(':') + 1); return SETTINGS.EMAIL_NOW.some((p) => k.startsWith(p)); };
const investigateOnce = (sd, key) => {
  sd.investigated = sd.investigated || {};
  for (const [k, t] of Object.entries(sd.investigated)) if (now - t > SETTINGS.INVESTIGATE_AGAIN_DAYS * 24 * H) delete sd.investigated[k];
  if (sd.investigated[key]) return false;
  sd.investigated[key] = now;
  return true;
};
const issue = (host, key, sev, title, detail, fix) => ({ host, key: `${host}:${key}`, sev, title, detail: detail || '', fix: fix || null });
