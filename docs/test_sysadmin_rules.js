#!/usr/bin/env node
// Rule checks for the "Homelab sysadmin" Code nodes (stacks/apps/n8n/sysadmin/*.js): each test runs
// a node's real file (settings.js pasted on top, as docs/build_sysadmin_workflow.py does) against a
// made-up static data object and input, at a fixed time. Run: node docs/test_sysadmin_rules.js
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const SRC = path.join(__dirname, '..', 'stacks', 'apps', 'n8n', 'sysadmin');
const MIN = 60e3, H = 3600e3, DAY = 24 * H;
const T0 = Date.parse('2026-12-07T18:00:00Z'); // 10:00 AM Pacific

function run(file, { sd = {}, input = {}, nodes = {}, at = T0 } = {}) {
  const src = `${fs.readFileSync(path.join(SRC, 'settings.js'))}\n${fs.readFileSync(path.join(SRC, file))}`;
  const realNow = Date.now;
  Date.now = () => at;
  try {
    const fn = new Function('$getWorkflowStaticData', '$input', '$', '$json', '$prevNode', src);
    const out = fn(() => sd, { first: () => ({ json: input }), all: () => [{ json: input }] },
      (n) => { if (!(n in nodes)) throw new Error(`no node ${n}`); return { first: () => ({ json: nodes[n] }), all: () => [].concat(nodes[n]).map((json) => ({ json })) }; },
      input, { name: 'other' });
    return (out || []).map((o) => o.json);
  } finally { Date.now = realNow; }
}

const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const iss = (host, key, sev, fix) => ({ host, key: `${host}:${key}`, sev, title: `${host} ${key}`, detail: 'd', fix: fix || null });
const decide = (sd, host, issues, at) => run('decide.js', { sd, input: { host, scope: host, issues }, at });
const emails = (out) => out.filter((o) => o.kind === 'email');
const fixes = (out) => out.filter((o) => o.kind === 'fix');

// ---- Decide: which criticals email at once ----
test('a critical that is not a service down sends no email', () => {
  const out = decide({}, 'media', [iss('media', 'mem', 'critical')]);
  assert.deepStrictEqual(emails(out), []);
});
test('a down issue with no automatic fix emails at once and asks for an investigation', () => {
  const out = decide({}, 'infra', [iss('infra', 'nas-down', 'critical')]);
  assert.strictEqual(emails(out).length, 1);
  assert.match(emails(out)[0].subject, /nas-down/);
  assert.strictEqual(emails(out)[0].investigate, true);
});
test('a down issue with an automatic fix emails only when the fix did not clear it', () => {
  const sd = {};
  const down = [iss('media', 'missing:sonarr', 'critical', { verb: 'restart', target: 'sonarr' })];
  const first = decide(sd, 'media', down, T0);
  assert.deepStrictEqual(emails(first), []);
  assert.strictEqual(fixes(first).length, 1);
  assert.deepStrictEqual(emails(decide(sd, 'media', down, T0 + 15 * MIN)), []);
  assert.strictEqual(emails(decide(sd, 'media', down, T0 + 30 * MIN)).length, 1);
});
test('a down issue that stays open is emailed once, not every 6 hours', () => {
  const sd = {};
  const down = [iss('infra', 'vm-down:110', 'critical')];
  assert.strictEqual(emails(decide(sd, 'infra', down, T0)).length, 1);
  assert.deepStrictEqual(emails(decide(sd, 'infra', down, T0 + 7 * H)), []);
  assert.deepStrictEqual(emails(decide(sd, 'infra', down, T0 + 3 * DAY)), []);
});
test('a changed login emails at once (security)', () => {
  assert.strictEqual(emails(decide({}, 'media', [iss('media', 'login-users:sonarr', 'critical')])).length, 1);
});
test('an issue investigated in the last 14 days is emailed again but not investigated again', () => {
  const sd = {};
  const down = [iss('edge', 'ts-offline', 'critical')];
  assert.strictEqual(emails(decide(sd, 'edge', down, T0))[0].investigate, true);
  for (let k = 1; k <= 3; k++) decide(sd, 'edge', [], T0 + k * 15 * MIN); // resolves after three clean checks
  const again = emails(decide(sd, 'edge', down, T0 + 2 * DAY));
  assert.strictEqual(again.length, 1);
  assert.strictEqual(again[0].investigate, false);
  const later = emails(decide({ investigated: sd.investigated }, 'edge', down, T0 + 20 * DAY));
  assert.strictEqual(later[0].investigate, true);
});

// ---- Decide: known issues and giving up ----
test('a known issue becomes a note: no email, no fix', () => {
  const sd = {};
  const known = { host: 'infra', key: 'infra:nas-alert:2a35', sev: 'critical', title: "TrueNAS NOTICE: New ZFS version or feature flags are available for pool 'DeepData'", detail: 'PoolUpgraded', fix: { verb: 'restart', target: 'x' } };
  const out = decide(sd, 'infra', [known]);
  assert.deepStrictEqual(out, []);
  assert.strictEqual(sd.issues[known.key].sev, 'info');
  assert.ok(sd.issues[known.key].known);
});
test('a fix that has not cleared its issue after 6 tries is given up', () => {
  const sd = { fixlog: [] };
  const i = iss('media', 'qb-port', 'warning', { verb: 'restart', target: 'gluetun' });
  decide(sd, 'media', [i], T0 - 3 * DAY);
  for (let k = 0; k < 6; k++) sd.fixlog.push({ id: `x${k}`, t: T0 - 3 * DAY + k * 10 * H, host: 'media', verb: 'restart', target: 'gluetun', tkey: 'media:restart:gluetun', cmd: 'restart gluetun', key: i.key, status: 'ok' });
  const out = decide(sd, 'media', [i], T0);
  assert.deepStrictEqual(fixes(out), []);
  assert.match(sd.issues[i.key].fix_held, /gave up/);
});

// ---- Evaluate report ----
const report = (extra) => ({ host: 'media', system: { uptime_s: 9e5 }, docker: { containers: [] }, mounts: {}, backup: {}, ...extra });
const evalReport = (sd, r, at) => run('evaluate_report.js', { sd, input: r, at })[0].issues;
const byKey = (issues, key) => issues.find((i) => i.key === key);

test('a backed-off indexer is a warning, whichever indexer it is', () => {
  const r = report({ media: { prowlarr: { health: [], stuck: [{ indexer_id: 7, name: 'GingaDADDY', disabled_till: new Date(T0 - MIN).toISOString(), failures: null }] } } });
  const i = byKey(evalReport({}, r), 'media:prowlarr-indexer:7');
  assert.strictEqual(i.sev, 'warning');
  assert.deepStrictEqual(i.fix, { verb: 'prowlarr-test', target: '7' });
});
test('many stuck queue items are a warning, not a critical', () => {
  const stuck = Array.from({ length: 25 }, (_, k) => ({ id: k, title: `t${k}`, status: 'completed', tds: 'warning', tdstate: 'importBlocked', protocol: 'usenet', age_h: 1, messages: ['x'], ref: k }));
  const i = byKey(evalReport({}, report({ media: { sonarr: { health: [], stuck } } })), 'media:sonarr-queue');
  assert.strictEqual(i.sev, 'warning');
});
const BY_ID = 'Found matching series via grab history, but release was matched to series by ID. Automatic import is not possible. See the FAQ for details.';
const blocked = (id, age_h, msg = BY_ID) => ({ id, title: `Show.S01E0${id}`, status: 'completed', tds: 'warning', tdstate: 'importBlocked', protocol: 'usenet', age_h, messages: [msg], ref: 131 });
test('imports blocked as "matched by ID" become one issue with the arr-import fix', () => {
  const issues = evalReport({}, report({ media: { sonarr: { health: [], stuck: [blocked(1, 30), blocked(2, 3), blocked(3, 1)] } } }));
  const i = byKey(issues, 'media:sonarr-import');
  assert.match(i.title, /2 download/); // the 1-hour-old one is left to Sonarr for now
  assert.deepStrictEqual(i.fix, { verb: 'arr-import', target: 'sonarr' });
  assert.deepStrictEqual(issues.filter((x) => x.key.includes('sonarr-stuck')), []);
});
test('a download three import runs have passed over goes back to its own line for Goobs', () => {
  const sd = {};
  const r = report({ media: { sonarr: { health: [], stuck: [blocked(1, 30)] } } });
  evalReport(sd, r, T0);
  sd.fixlog = [1, 2, 3].map((k) => ({ key: 'media:sonarr-import', status: 'ok', t: T0 + k * H }));
  const issues = evalReport(sd, r, T0 + 4 * H);
  assert.strictEqual(byKey(issues, 'media:sonarr-import'), undefined);
  assert.strictEqual(issues.filter((x) => x.key.includes('sonarr-stuck')).length, 1);
});
test('other blocked imports still get their own line', () => {
  const issues = evalReport({}, report({ media: { sonarr: { health: [], stuck: [blocked(1, 30, 'No files found are eligible for import')] } } }));
  assert.strictEqual(byKey(issues, 'media:sonarr-import'), undefined);
  assert.strictEqual(issues.filter((x) => x.key.includes('sonarr-stuck')).length, 1);
});
test('all indexers unavailable in two reports is critical', () => {
  const health = [{ type: 'error', source: 'IndexerStatusCheck', message: 'All indexers are unavailable due to failures' }];
  const sd = {};
  const r = report({ media: { sonarr: { health, stuck: [] } } });
  evalReport(sd, r, T0);
  assert.strictEqual(byKey(evalReport(sd, r, T0 + 15 * MIN), 'media:sonarr-health:IndexerStatusCheck').sev, 'critical');
});
const plexReport = (listed) => ({ host: 'gpu', system: { uptime_s: 9e5 }, docker: { containers: [] }, mounts: {}, backup: {}, plex: { answering: true, token: true, sign_in: 'ok', publish: true, listed } });
test('Plex missing from plex.tv is a warning without a fix for the first two hours', () => {
  const sd = {};
  evalReport(sd, plexReport(false), T0);
  const i = byKey(evalReport(sd, plexReport(false), T0 + 30 * MIN), 'gpu:plex-listed');
  assert.strictEqual(i.sev, 'warning');
  assert.strictEqual(i.fix, null);
});
test('Plex missing from plex.tv for over two hours is critical and gets re-published', () => {
  const sd = {};
  evalReport(sd, plexReport(false), T0);
  const i = byKey(evalReport(sd, plexReport(false), T0 + 125 * MIN), 'gpu:plex-listed');
  assert.strictEqual(i.sev, 'critical');
  assert.deepStrictEqual(i.fix, { verb: 'plex-remote-on', target: 'plex' });
});
test('the two-hour Plex clock restarts once plex.tv lists it again', () => {
  const sd = {};
  evalReport(sd, plexReport(false), T0);
  evalReport(sd, plexReport(true), T0 + 30 * MIN);
  evalReport(sd, plexReport(false), T0 + 24 * H);
  assert.strictEqual(byKey(evalReport(sd, plexReport(false), T0 + 24 * H + 15 * MIN), 'gpu:plex-listed').sev, 'warning');
});

// ---- Record fix result ----
const fixResult = (sd, id, result) => run('record_fix.js', { sd, input: { body: { results: [{ id, stdout: JSON.stringify({ result, detail: 'x' }) }] } } });
const started = (key) => ({ id: 'f1', t: T0 - MIN, host: 'media', verb: 'restart', target: 'sonarr', tkey: 'media:restart:sonarr', cmd: 'restart sonarr', key, title: 't', sev: 'critical', status: 'started' });
test('a failed fix of a critical that is not a service down sends no email', () => {
  const key = 'media:sab-disk';
  const out = fixResult({ fixlog: [started(key)], issues: { [key]: { key, sev: 'critical', title: 't', detail: 'd', first: T0 - H } } }, 'f1', 'failed');
  assert.deepStrictEqual(emails(out), []);
});
test('a failed fix of a down issue emails', () => {
  const key = 'media:missing:sonarr';
  const out = fixResult({ fixlog: [started(key)], issues: { [key]: { key, sev: 'critical', title: 't', detail: 'd', first: T0 - H } } }, 'f1', 'failed');
  assert.strictEqual(emails(out).length, 1);
});

// ---- Summary (08:00 and 20:00) ----
const open = (key, sev, first, extra) => ({ host: key.split(':')[0], key, sev, title: `title ${key}`, detail: `detail ${key}`, first, last: T0, count: 5, ...extra });
const digest = (sd, at = T0) => run('build_digest.js', { sd: { last: {}, ...sd }, nodes: { 'Investigator usage': {} }, at })[0];
test('the summary leads with what is down', () => {
  const d = digest({ issues: { a: open('infra:vm-down:110', 'critical', T0 - H), b: open('media:mem', 'warning', T0 - H) } });
  assert.match(d.subject, /1 down/);
  assert.ok(d.text.indexOf('DOWN NOW (1)') === 0, d.text);
  assert.ok(!d.text.split('NEEDS YOU')[0].includes('media:mem'));
});
test('with nothing down the subject says all services are up', () => {
  assert.match(digest({ issues: { b: open('media:mem', 'warning', T0 - H) } }).subject, /all services up/);
});
test('an issue older than the last summary takes one line', () => {
  const d = digest({ digest_at: T0 - 12 * H, issues: { b: open('media:mem', 'warning', T0 - 3 * DAY) } });
  const sec = d.text.split('STILL WAITING ON YOU (1)\n')[1].split('\n\n')[0];
  assert.strictEqual(sec.split('\n').length, 1);
  assert.ok(!sec.includes('detail media:mem'));
});
test('by-hand updates, pending packages and waiting reboots are one line each', () => {
  const issues = {};
  for (const h of ['edge', 'media', 'gpu']) {
    issues[`${h}:update:diun`] = { ...open(`${h}:update:diun`, 'info', T0 - DAY), title: `${h}: update available for diun (by hand)` };
    issues[`${h}:updates`] = { ...open(`${h}:updates`, 'info', T0 - DAY), title: `${h}: 4 package update(s) pending` };
    issues[`${h}:reboot-required`] = { ...open(`${h}:reboot-required`, 'info', T0 - DAY), title: `${h}: a kernel or libc update is waiting for a reboot` };
  }
  const sec = digest({ issues }).text.split('FOR INFORMATION\n')[1].split('\n\n')[0];
  assert.strictEqual(sec.split('\n').length, 3, sec);
  assert.match(sec, /edge, media, gpu/);
});
test('a known issue is listed under known, not under needs you', () => {
  const d = digest({ issues: { k: open('infra:nas-alert:1', 'info', T0 - DAY, { known: 'Never upgrade the pool' }) } });
  assert.match(d.text, /KNOWN, NOTHING TO DO \(1\)\n {2}title infra:nas-alert:1: Never upgrade the pool/);
});
test('the summary covers the time since the last summary', () => {
  const fixlog = [
    { id: 'old', t: T0 - 20 * H, host: 'media', cmd: 'restart gluetun', key: 'media:qb-vpn', title: 'old one', status: 'ok' },
    { id: 'new', t: T0 - 2 * H, host: 'gpu', cmd: 'plex-remote-on plex', key: 'gpu:plex-listed', title: 'new one', status: 'ok' },
  ];
  const d = digest({ digest_at: T0 - 12 * H, fixlog });
  assert.match(d.text, /new one/);
  assert.ok(!d.text.includes('old one'));
});
test('sending a summary records when it went out', () => {
  const sd = { events: [], resolved: [] };
  run('digest_sent.js', { sd, nodes: { 'Build digest': { cutoff: T0 } } });
  assert.strictEqual(sd.digest_at, T0);
});

let failed = 0;
for (const [name, fn] of tests) {
  try { fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n     ${String(e.message).split('\n').slice(0, 4).join('\n     ')}`); }
}
console.log(`${tests.length - failed} of ${tests.length} passed`);
process.exit(failed ? 1 : 0);
