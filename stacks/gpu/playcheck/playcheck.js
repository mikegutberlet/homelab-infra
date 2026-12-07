// Playability test for new downloads (Goobs, 2026-11-30: "make sure everything downloaded plays well
// on my roku, web browsers, and android devices"; 2026-12-06: replace automatically what cannot be
// repaired). Every INTERVAL_MIN minutes it reads the imports Radarr and Sonarr made since the last
// pass and, SETTLE_MIN minutes after an import (so Plex has scanned the file), tests it:
//   1. Repairs. The Tdarr flow (tdarr-flow/flow.js, repairOnly) rebuilds a file with frames out of
//      order or an empty first video unit without re-encoding; the original goes to
//      to-delete/tdarr-originals like every Tdarr original. The repaired file is tested on a later pass.
//   2. English first (Goobs, 2026-12-07): a dual-audio MKV that plays its other language by default
//      gets the default flag moved to its English track (mkvpropedit, no other byte of the tracks
//      changes). A file still seeding as a torrent is copied first, so the seeding copy stays as it is.
//   3. The file: readable by the apps, has video and a duration, is not a disc image, 3D or HDR /
//      Dolby Vision, and 8 s decode cleanly at the start, in the middle and near the end.
//   4. Plex: for a Roku, a web browser and an Android phone it asks Plex for the stream that device
//      gets when the file has to be repackaged (direct play off), pulls the first 10 s and checks that
//      they decode with the right number of frames. "The History of Concrete" passed every file
//      check and still never started on the Roku; only this test shows that.
// A file that fails is moved to to-delete/playcheck/<day>/ with its subtitle files (nothing is
// deleted), its Radarr/Sonarr record is removed and the import is marked as failed, which blocklists
// the release and makes the app search again. Never more than MAX_PER_TITLE times for one movie or
// episode in 30 days or MAX_PER_DAY times a day: past that the file stays and the log says FLAG.
// Every result is one line in /app/logs/playcheck.tsv. DRY_RUN=true tests and logs but changes
// nothing; ONCE=true runs one pass; `node playcheck.js <file>` tests one file and prints the result.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const flow = require(process.env.FLOW || '/flow/flow.js');

const CFG = '/app/configs/hevc'; // the Radarr/Sonarr key files the Tdarr flow reads
const WORK = '/temp';
const LOG = '/app/logs/playcheck.tsv';
const STATE = '/app/logs/state.json';
const MEDIA = '/mnt/nfs/Media';
const HOLD = '/mnt/nfs/to-delete/playcheck';
const STAGING = '/mnt/nfs/Media/.tdarr-staging'; // as the flow: copies are made here, then renamed into place
const PLEX = process.env.PLEX_URL || 'http://127.0.0.1:32400';
const DRY_RUN = process.env.DRY_RUN === 'true';
const ONCE = process.env.ONCE === 'true';
const INTERVAL_MIN = Number(process.env.INTERVAL_MIN || 5);
const SETTLE_MIN = Number(process.env.SETTLE_MIN || 10);
const BACKFILL_HOURS = Number(process.env.BACKFILL_HOURS || 0); // also test imports this old at the first start
const MAX_PER_TITLE = 2;
const MAX_PER_DAY = Number(process.env.MAX_PER_DAY || 5);
const WINDOW_H = 168; // an import older than this is never picked up
const ARR = {
  radarr: { port: 7878, key: 'radarr-api-key', files: (ev) => `moviefile?movieId=${ev.movieId}`, del: 'moviefile', title: (ev) => `radarr:${ev.movieId}` },
  sonarr: { port: 8989, key: 'sonarr-api-key', files: (ev) => `episodefile?seriesId=${ev.seriesId}`, del: 'episodefile', title: (ev) => `sonarr:${ev.episodeId}` },
};

// The stream each device asks for. Roku: Plex's own Roku profile plus what the app adds (HEVC and
// 5.1 AC3/EAC3 in HLS). Web and Android: Plex's stock profiles (H.264 + AAC; DASH for the browser).
const CLIENTS = [
  { name: 'Roku', protocol: 'hls', headers: { 'X-Plex-Platform': 'Roku', 'X-Plex-Product': 'Plex for Roku', 'X-Plex-Platform-Version': '14.5', 'X-Plex-Version': '7.9',
    'X-Plex-Client-Profile-Extra': 'add-transcode-target(type=videoProfile&context=streaming&protocol=hls&container=mpegts&videoCodec=h264,hevc&audioCodec=aac,ac3,eac3&replace=true)'
      + '+add-limitation(scope=videoAudioCodec&scopeName=ac3&type=upperBound&name=audio.channels&value=6&isRequired=false)'
      + '+add-limitation(scope=videoAudioCodec&scopeName=eac3&type=upperBound&name=audio.channels&value=8&isRequired=false)' } },
  { name: 'web', protocol: 'dash', headers: { 'X-Plex-Platform': 'Chrome', 'X-Plex-Product': 'Plex Web', 'X-Plex-Version': '4.145.1' } },
  { name: 'Android', protocol: 'hls', headers: { 'X-Plex-Platform': 'Android', 'X-Plex-Product': 'Plex for Android (Mobile)', 'X-Plex-Version': '10.26.0' } },
];

const say = (...a) => console.log(new Date().toISOString(), ...a);
const run = (cmd, a) => spawnSync('nice', ['-n', '10', cmd, ...a], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const lines = (s) => (s || '').split('\n').filter((l) => l.trim());
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });

async function arr(app, method, apiPath, body) {
  const key = fs.readFileSync(`${CFG}/${ARR[app].key}`, 'utf8').trim();
  const res = await fetch(`http://192.168.1.51:${ARR[app].port}/api/v3/${apiPath}`, { method, body: body && JSON.stringify(body),
    headers: { 'X-Api-Key': key, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error(`${app} ${method} ${apiPath}: http ${res.status}`);
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

async function plex(p, headers, raw) {
  const res = await fetch(PLEX + p, { headers: { 'X-Plex-Token': process.env.PLEX_TOKEN, Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error(`Plex http ${res.status} for ${p.split('?')[0]}`);
  return raw ? Buffer.from(await res.arrayBuffer()) : res.json();
}

// Plex's item for a file: {key, mediaIndex}, or null when Plex has not scanned it yet (a scan of its
// folder is then asked for).
const plexSection = async (file) => ((await plex('/library/sections')).MediaContainer.Directory || []).find((d) => (d.Location || []).some((l) => file.startsWith(`${l.path}/`)));
const plexScan = (sec, file) => plex(`/library/sections/${sec.key}/refresh?path=${encodeURIComponent(path.dirname(file))}`, {}, true);
async function plexItem(file) {
  const sec = await plexSection(file);
  if (!sec) return null;
  const found = await plex(`/library/sections/${sec.key}/all?type=${sec.type === 'movie' ? 1 : 4}&file=${encodeURIComponent(file)}`);
  for (const m of found.MediaContainer.Metadata || []) {
    const i = (m.Media || []).findIndex((me) => (me.Part || []).some((p) => p.file === file));
    if (i >= 0) return { key: m.ratingKey, mediaIndex: i };
  }
  await plexScan(sec, file);
  return null;
}

function probe(file) {
  try { return JSON.parse(run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]).stdout || '{}'); } catch (e) { return {}; }
}

// Decodes a file or a stretch of one: frames decoded and ffmpeg's error lines.
function decode(input, pre = []) {
  const r = run('ffmpeg', ['-hide_banner', '-nostdin', '-v', 'error', ...pre, '-i', input, '-map', '0:v:0', '-map', '0:a:0?', '-f', 'null', '-', '-progress', 'pipe:1']);
  const frames = Number(((r.stdout || '').match(/^frame=\s*(\d+)/gm) || ['frame=0']).pop().replace(/\D/g, ''));
  const errs = lines(r.stderr).filter((l) => !/^\[(null|out#)/.test(l)); // the null output's own timestamp remarks are not decode errors
  return { frames, errs: errs.length, failed: r.status !== 0, said: errs.length ? `${errs.length} error lines, first: ${errs[0].trim().slice(0, 120)}` : 'no error lines' };
}

const lang = (s) => ((s.tags || {}).language || '').toLowerCase();
const isEng = (s) => ['eng', 'en'].includes(lang(s));
const audioOf = (file) => (probe(file).streams || []).filter((s) => s.codec_type === 'audio');
const defaultOf = (audio) => audio.find((s) => (s.disposition || {}).default) || audio[0];

// Dual-audio releases put the other language first and default (2026-12-07: 62 of 193 downloads in a
// week, mostly French and Polish first). Moves the default flag to the first English track that is
// not a commentary. Returns a note, or '' when there is nothing to do.
async function englishDefault(file) {
  if (!/\.mkv$/i.test(file)) return '';
  const audio = audioOf(file);
  const eng = audio.findIndex((s) => isEng(s) && !/commentary/i.test((s.tags || {}).title || ''));
  const was = defaultOf(audio);
  if (eng < 0 || isEng(was) || ['und', ''].includes(lang(was))) return '';
  const edit = audio.flatMap((s, i) => ['--edit', `track:a${i + 1}`, '--set', `flag-default=${i === eng ? 1 : 0}`]);
  // An import from a torrent is a hard link to the seeding copy, and an edit in place would change
  // that copy too: edit a copy and rename it over the library's link instead.
  const linked = fs.statSync(file).nlink > 1;
  const target = linked ? path.join(STAGING, `playcheck-${path.basename(file)}`) : file;
  if (linked) { fs.mkdirSync(STAGING, { recursive: true }); await flow.copyThrottled(file, target); }
  const r = run('mkvpropedit', [target, ...edit]);
  if (r.status > 1 || !isEng(defaultOf(audioOf(target)))) { // 1 = warnings
    if (linked) fs.rmSync(target, { force: true });
    return `default audio not switched (mkvpropedit: ${lines(r.stdout).pop() || 'failed'})`;
  }
  if (linked) fs.renameSync(target, file);
  return `default audio switched from ${lang(was)} to English`;
}

// {fails: reasons the file has to be replaced, notes: worth knowing, fps}
function fileChecks(file, release) {
  const fails = [];
  const notes = [];
  const info = probe(file);
  const streams = info.streams || [];
  const v = streams.find((s) => s.codec_type === 'video' && !(s.disposition || {}).attached_pic);
  const dur = parseFloat((info.format || {}).duration || 0);
  if (/\.(iso|img)$/i.test(file)) fails.push('disc image');
  else if (!v) fails.push('no video stream');
  else if (!dur) fails.push('no duration');
  if (fails.length) return { fails, notes };
  const dovi = (v.side_data_list || []).some((d) => /DOVI/.test(d.side_data_type || ''));
  if (dovi || ['smpte2084', 'arib-std-b67'].includes(v.color_transfer)) fails.push(`HDR or Dolby Vision (${dovi ? 'Dolby Vision' : v.color_transfer})`);
  if (/\b(H-?SBS|H-?OU|Half-?SBS|Half-?OU)\b/i.test(release)) fails.push('3D side-by-side release');
  if (v.field_order && !['progressive', 'unknown'].includes(v.field_order)) notes.push(`interlaced (${v.field_order})`);
  const audio = streams.filter((s) => s.codec_type === 'audio');
  const eng = audio.filter(isEng);
  const def = defaultOf(audio);
  if (!audio.length) notes.push('no audio track');
  else if (!eng.length && audio.every((s) => !['und', ''].includes(lang(s)))) notes.push(`no English audio (${audio.map(lang).join(', ')})`);
  else if (eng.length && !eng.includes(def) && !['und', ''].includes(lang(def))) notes.push(`the default audio is ${lang(def)}, not English`);
  const fps = (v.avg_frame_rate || v.r_frame_rate || '24/1').split('/').reduce((a, b) => a / (Number(b) || 1)) || 24;
  for (const [where, at] of [['start', 0], ['middle', dur / 2], ['end', Math.max(0, dur - 30)]]) {
    const d = decode(file, ['-ss', `${at}`, '-t', '8']);
    const want = Math.min(8, dur - at) * fps / 2;
    if (d.failed || d.frames < want || d.errs >= 10) fails.push(`decode errors at the ${where} (${d.frames} frames, ${d.said})`);
    else if (d.errs) notes.push(`decode warnings at the ${where} (${d.said})`);
  }
  return { fails, notes, fps };
}

// Asks Plex for the stream one device gets when direct play is off, fetches its first 10 s and decodes
// them. {how: what Plex does, fail: why the device gets nothing it can play}
async function streamTest(c, item, fps) {
  const sid = `playcheck-${c.name}-${Date.now()}`;
  const h = { 'X-Plex-Client-Identifier': `playcheck-${c.name}`, 'X-Plex-Device-Name': 'playcheck', 'X-Plex-Session-Identifier': sid, ...c.headers };
  const q = new URLSearchParams({ path: `/library/metadata/${item.key}`, mediaIndex: item.mediaIndex, partIndex: 0, protocol: c.protocol, directPlay: 0,
    directStream: 1, directStreamAudio: 1, videoQuality: 100, videoResolution: '1920x1080', location: 'lan', offset: 0, skipSubtitles: 1, subtitles: 'none',
    mediaBufferSize: 50000, session: sid }).toString();
  const base = '/video/:/transcode/universal';
  const out = path.join(WORK, `${sid}.${c.protocol === 'dash' ? 'mp4' : 'ts'}`);
  try {
    const d = (await plex(`${base}/decision?${q}&hasMDE=1`, h)).MediaContainer;
    const part = (((((d.Metadata || [])[0] || {}).Media || [])[0] || {}).Part || [])[0] || {};
    const dec = (t) => ((part.Stream || []).find((s) => s.streamType === t) || {}).decision || 'none';
    if (!part.Stream) return { fail: `Plex offers no stream (${d.transcodeDecisionText || d.generalDecisionText || 'no reason given'})` };
    const how = `video ${dec(1)}, audio ${dec(2)}`;
    const parts = [];
    let secs = 0;
    if (c.protocol === 'dash') {
      const mpd = (await plex(`${base}/start.mpd?${q}`, h, true)).toString();
      const t = /<SegmentTemplate timescale="(\d+)" duration="(\d+)" initialization="([^"]+)" media="([^"]+)" startNumber="(\d+)"/.exec(mpd);
      if (!t) return { how, fail: 'no segment list in the DASH manifest' };
      const url = (s, n) => `${base}/${s.replace('$RepresentationID$', '0').replace('$Number$', n)}`;
      parts.push(await plex(url(t[3]), h, true));
      for (let n = Number(t[5]); secs < 10; n++, secs += t[2] / t[1]) parts.push(await plex(url(t[4], n), h, true));
    } else {
      const index = lines((await plex(`${base}/start.m3u8?${q}`, h, true)).toString()).find((l) => !l.startsWith('#'));
      if (!index) return { how, fail: 'no stream in the HLS playlist' };
      const list = lines((await plex(`${base}/${index}`, h, true)).toString());
      for (let i = 0; i < list.length - 1 && secs < 10; i++) {
        const m = /^#EXTINF:([\d.]+)/.exec(list[i]);
        if (m) { secs += Number(m[1]); parts.push(await plex(`${base}/${index.replace(/[^/]*$/, '')}${list[i + 1].trim()}`, h, true)); }
      }
    }
    fs.writeFileSync(out, Buffer.concat(parts));
    const width = ((probe(out).streams || []).find((s) => s.codec_type === 'video') || {}).width || 0;
    const got = decode(out);
    if (!width || got.failed || got.frames < secs * fps / 2 || got.errs >= 10) return { how, fail: `${got.frames} frames decoded from ${Math.round(secs)} s of stream (${got.said})` };
    return { how };
  } finally {
    await plex(`${base}/stop?session=${sid}`, h, true).catch(() => {});
    fs.rmSync(out, { force: true });
  }
}

// Everything but the repairs, for one file: {fails, notes}. The Plex tests are skipped when Plex does
// not have the file (item null) or the file already failed.
async function test(file, release, item) {
  try { fs.accessSync(file, fs.constants.R_OK); } catch (e) { return { fails: [], notes: [], flag: 'the apps cannot read the file (permissions)' }; }
  const r = fileChecks(file, release);
  if (r.fails.length) return r;
  if (!item) { r.notes.push('not in Plex, device streams not tested'); return r; }
  for (const c of CLIENTS) {
    const s = await streamTest(c, item, r.fps);
    if (s.fail) r.fails.push(`${c.name} stream: ${s.fail}`);
    r.notes.push(`${c.name}: ${s.how || 'no stream'}`);
  }
  return r;
}

// Moves the file and its subtitle files to holding, drops the app's record and marks the import as
// failed (blocklist + new search). Returns what was done.
async function replace(app, ev, file) {
  const rec = (await arr(app, 'GET', ARR[app].files(ev))).find((f) => f.path === file);
  if (!rec) return 'FLAG: no longer the current file in the app, left alone';
  const dir = path.dirname(file);
  const stem = path.basename(file, path.extname(file));
  const held = path.join(HOLD, today(), path.relative(MEDIA, dir));
  fs.mkdirSync(held, { recursive: true });
  // The video goes last: if a copy fails before it, the file is still in place for the next try.
  const names = fs.readdirSync(dir).filter((n) => n.startsWith(`${stem}.`)).sort((a, b) => (a === path.basename(file)) - (b === path.basename(file)));
  for (const name of names) {
    const from = path.join(dir, name);
    const to = path.join(held, name);
    if (spawnSync('cp', ['-p', from, to]).status !== 0 || fs.statSync(to).size !== fs.statSync(from).size) throw new Error(`holding copy failed: ${name}`);
    fs.unlinkSync(from);
  }
  let stale = '';
  for (let i = 0; ; i++) { // Radarr sometimes answers 500 to the first try
    try { await arr(app, 'DELETE', `${ARR[app].del}/${rec.id}`); break; } catch (e) {
      if (i === 2) { stale = `; FLAG: ${app} still lists the file (${e.message}), rescan it by hand`; break; }
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
  try { await arr(app, 'POST', `history/failed/${ev.id}`); } catch (e) { // no grab on record (manual import): search without a blocklist entry
    await arr(app, 'POST', 'command', app === 'radarr' ? { name: 'MoviesSearch', movieIds: [ev.movieId] } : { name: 'EpisodeSearch', episodeIds: [ev.episodeId] });
    return `replaced: bad copy held at ${held}, ${app} is searching again (release not blocklisted: ${e.message})${stale}`;
  }
  return `replaced: bad copy held at ${held}, release blocklisted, ${app} is searching again${stale}`;
}

async function handle(app, ev, state) {
  const key = `${app}:${ev.id}`;
  const seen = state.seen[key] || (state.seen[key] = { t: Date.parse(ev.date), file: ev.data.importedPath, tries: 0 });
  const finish = (verdict, notes = []) => {
    fs.appendFileSync(LOG, `${[new Date().toISOString(), app, ev.sourceTitle, seen.file, verdict, notes.join('; ')].join('\t')}\n`);
    say(`${app}: ${path.basename(seen.file)}: ${verdict}`);
    delete state.seen[key];
    state.done.push(key);
    return seen.file;
  };
  if (!fs.existsSync(seen.file)) return finish('gone (renamed or replaced since the import)');
  if (Date.now() - seen.t < SETTLE_MIN * 60000) { // ask Plex for its scan now, test later
    if (!seen.asked) { seen.asked = true; await plexItem(seen.file); }
    return null;
  }

  // Repairs first: the flow replaces the file in place and asks the app to rescan.
  const flowLog = [];
  const out = await flow({ inputFileObj: { _id: seen.file }, workDir: WORK, jobLog: (l) => flowLog.push(l), variables: {}, repairOnly: true, dryRun: DRY_RUN });
  const repaired = out.outputNumber !== 2;
  if (repaired && DRY_RUN) fs.rmSync(out.outputFileObj._id, { force: true });
  else if (repaired) { state.seen[key] = { t: Date.now(), file: out.outputFileObj._id, tries: 0, repaired: true }; say(`${app}: repaired ${out.outputFileObj._id}`); return null; }
  const unrepaired = flowLog.filter((l) => /not repaired/.test(l)).map((l) => l.replace(/^skip: /, ''));

  const item = await plexItem(seen.file);
  if (!item && Date.now() - seen.t < 60 * 60000) return null; // Plex has an hour to pick the file up
  const switched = DRY_RUN ? '' : await englishDefault(seen.file);
  if (/^default audio switched/.test(switched)) await plexScan(await plexSection(seen.file), seen.file); // Plex re-reads the tracks
  const r = await test(seen.file, ev.sourceTitle, item);
  const notes = [...(seen.repaired ? ['repaired by the flow first'] : []), ...(repaired ? ['dry run: the flow would repair it'] : []), ...(switched ? [switched] : []), ...r.notes];
  const fails = [...unrepaired, ...r.fails];
  if (r.flag) return finish(`FLAG: ${r.flag}`, notes);
  if (!fails.length) return finish('ok', notes);
  const why = `FAILED: ${fails.join('; ')}`;
  const since = Date.now() - 30 * 86400000;
  state.replaced = state.replaced.filter((x) => x.t > since);
  if (DRY_RUN) return finish(`${why}; dry run, nothing changed`, notes);
  if (state.replaced.filter((x) => x.title === ARR[app].title(ev)).length >= MAX_PER_TITLE) return finish(`${why}; FLAG: already replaced ${MAX_PER_TITLE} times in 30 days, left in place`, notes);
  if (state.replaced.filter((x) => x.day === today()).length >= MAX_PER_DAY) return finish(`${why}; FLAG: ${MAX_PER_DAY} replacements today already, left in place`, notes);
  const done = await replace(app, ev, seen.file);
  if (!done.startsWith('FLAG')) state.replaced.push({ t: Date.now(), day: today(), title: ARR[app].title(ev) });
  return finish(`${why}; ${done}`, notes);
}

async function pass(state) {
  const since = new Date(Math.max(state.start, Date.now() - WINDOW_H * 3600000)).toISOString();
  for (const app of Object.keys(ARR)) {
    const events = await arr(app, 'GET', `history/since?date=${since}&eventType=downloadFolderImported`);
    const tested = new Set(); // a file with two episodes has two imports
    for (const ev of events.filter((e) => (e.data || {}).importedPath && !state.done.includes(`${app}:${e.id}`))) {
      if (tested.has(ev.data.importedPath)) { delete state.seen[`${app}:${ev.id}`]; state.done.push(`${app}:${ev.id}`); continue; }
      try { tested.add(await handle(app, ev, state)); } catch (e) {
        // A test that cannot run (Plex or an app down, NAS nearly full) is tried again on the next 5 passes.
        const seen = state.seen[`${app}:${ev.id}`];
        say(`${app}: ${ev.sourceTitle}: error: ${e.message}`);
        if (seen && ++seen.tries > 5) {
          fs.appendFileSync(LOG, `${[new Date().toISOString(), app, ev.sourceTitle, seen.file, `FLAG: not tested: ${e.message}`, ''].join('\t')}\n`);
          delete state.seen[`${app}:${ev.id}`];
          state.done.push(`${app}:${ev.id}`);
        }
      }
      fs.writeFileSync(STATE, JSON.stringify(state));
    }
  }
  state.done = state.done.slice(-5000);
  fs.writeFileSync(STATE, JSON.stringify(state));
}

async function main() {
  if (process.argv[2]) {
    const file = path.resolve(process.argv[2]);
    console.log(JSON.stringify(await test(file, path.basename(file), await plexItem(file)), null, 1));
    return;
  }
  let state;
  try { state = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch (e) { state = { start: Date.now() - BACKFILL_HOURS * 3600000, seen: {}, done: [], replaced: [] }; }
  say(`playcheck: every ${INTERVAL_MIN} min, tests ${SETTLE_MIN} min after an import${DRY_RUN ? ', DRY RUN' : ''}`);
  for (;;) {
    try { await pass(state); } catch (e) { say(`pass failed: ${e.message}`); }
    if (ONCE) return;
    await new Promise((r) => setTimeout(r, INTERVAL_MIN * 60000));
  }
}

if (require.main === module) main();
module.exports = { fileChecks, decode, probe, englishDefault };
