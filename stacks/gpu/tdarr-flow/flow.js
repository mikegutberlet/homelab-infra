// Tdarr flow logic (Custom JS Function): movie or episode -> 8-bit HEVC (Quick Sync) in MKV.
// Lives at /app/configs/hevc/flow.js on the gpu VM; the flow's custom function just requires it.
// Rules agreed with Goobs 2026-10-21 (movies), extended to TV 2026-10-23:
//   - only Radarr's / Sonarr's current file (radarr_map.json / sonarr_map.json, written daily to
//     Media/.tdarr-staging/maps by the tdarr-upkeep service on the media VM since 2026-11-02),
//     not the review/multi-video folders; a file that arrived after the map was written is looked
//     up in Radarr / Sonarr directly (lookupLive)
//   - 8-bit H.264 above ~5.5 Mbps; any other codec (10-bit HEVC, AV1, VC-1, ...) only when it is over
//     the grab caps from PR #45 (movies 70 MB/min, episodes 65 MB/min); 4K and HDR are left alone
//   - video: hevc_qsv Main, global_quality 22, preset faster (2026-10-23: 3x the speed of slow on the
//     Skylake iGPU, same SSIM, ~5% bigger); audio: DTS/DTS-HD/TrueHD -> EAC3 640k, rest copied
//   - keep English + the title's original language + und/untagged + forced subs; drop other
//     dubs and commentary (never drop the last audio track)
//   - replace only if the result is at least 20% smaller and passes a full decode check
//   - same file name (extension becomes .mkv), copied to Media/.tdarr-staging (at 30 MB/s, so the
//     copy cannot starve Plex's streams) and renamed into place;
//     every original is moved to the NAS holding folder
//     (to-delete/tdarr-originals/<date>/...), never deleted here; tdarr-upkeep deletes a day's
//     originals after 14 days, only where the replacement made it into place (Goobs, 2026-11-02)
//   - stops encoding while the NAS has less than 3 TB free (originals pile up until emptied)
//   - Radarr rescans the movie / Sonarr rescans the series afterwards
//   - frames out of order (2026-11-22): a file whose container shows the frames in storage order is
//     rebuilt first with the same video and audio bits and correct timestamps (see frameOrderBroken)
//   - empty first video unit (2026-11-30): an H.264 file that starts with a 1-byte unit is rebuilt
//     first without it, every other bit the same (see startsWithEmptyUnit)
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');

const CFG = '/app/configs/hevc';
const HOLD_ROOT = '/mnt/nfs/to-delete/tdarr-originals';
// New files are copied here first, outside every library folder, and renamed into place once
// complete. It sits on the /mnt/nfs/Media bind mount (to-delete is another one, and rename across
// mounts fails). 2026-10-23: a copy next to the original hung in a kernel NFS bug, and Plex's
// scanner froze on it for two days.
const STAGING = '/mnt/nfs/Media/.tdarr-staging';
// Fresh maps from tdarr-upkeep (both nodes see this folder); the copies in CFG are the fallback.
const MAPS = `${STAGING}/maps`;
const MIN_FREE = 3e12;
// Copies to the NAS run at this rate, not flat out. A plain cp filled the VM's 1 GbE link for the
// 10-60 s it took; measured on the gpu VM 2026-11-20: a 2 MB read from the NAS went from 0.1 s to
// 0.6-1.9 s and the ping to a Roku from 3 ms to 210 ms, and Plex streams froze.
const COPY_BPS = 30e6;
const MIN_BPS = 5.5e6;
const LOG = '/app/logs/hevc-run.tsv';
const LIBS = {
  movie: { root: '/mnt/nfs/Media/Movies', hold: '', map: 'radarr_map.json', capMbMin: 70,
    arr: { port: 7878, key: 'radarr-api-key', cmd: (id) => ({ name: 'RescanMovie', movieIds: [id] }) } },
  tv: { root: '/mnt/nfs/Media/TVShows', hold: 'TVShows', map: 'sonarr_map.json', capMbMin: 65,
    arr: { port: 8989, key: 'sonarr-api-key', cmd: (id) => ({ name: 'RescanSeries', seriesId: id }) } },
};

const LANGS = {
  English: ['eng', 'en'], Japanese: ['jpn', 'ja'], Korean: ['kor', 'ko'], German: ['ger', 'deu', 'de'],
  French: ['fre', 'fra', 'fr'], Spanish: ['spa', 'es'], Chinese: ['chi', 'zho', 'zh', 'cmn', 'yue'],
  Russian: ['rus', 'ru'], Norwegian: ['nor', 'nob', 'nno', 'no'], Swedish: ['swe', 'sv'],
  Italian: ['ita', 'it'], Danish: ['dan', 'da'], Thai: ['tha', 'th'], Turkish: ['tur', 'tr'],
  Polish: ['pol', 'pl'], Indonesian: ['ind', 'id'], Latvian: ['lav', 'lv'], Hebrew: ['heb', 'he'],
  Serbian: ['srp', 'scc', 'sr'], Dutch: ['dut', 'nld', 'nl'], Finnish: ['fin', 'fi'],
  Portuguese: ['por', 'pt'], Hindi: ['hin', 'hi'], Cantonese: ['yue', 'chi', 'zho'],
};

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } };
const log = (row) => fs.appendFileSync(LOG, `${[new Date().toISOString(), ...row].join('\t')}\n`);

// fdatasync after every chunk, or the page cache saves the file up and flushes it in one burst.
async function copyThrottled(from, to) {
  const buf = Buffer.allocUnsafe(4 << 20);
  const src = fs.openSync(from, 'r');
  const dst = fs.openSync(to, 'w', fs.fstatSync(src).mode);
  try {
    const t0 = Date.now();
    let done = 0;
    let n;
    while ((n = fs.readSync(src, buf, 0, buf.length, null)) > 0) {
      for (let off = 0; off < n;) off += fs.writeSync(dst, buf, off, n - off);
      fs.fdatasyncSync(dst);
      done += n;
      const early = done / COPY_BPS * 1000 - (Date.now() - t0);
      if (early > 0) await new Promise((r) => setTimeout(r, early));
    }
  } finally { fs.closeSync(src); fs.closeSync(dst); }
}

function rescan(arr, id) {
  const key = fs.readFileSync(`${CFG}/${arr.key}`, 'utf8').trim();
  const body = JSON.stringify(arr.cmd(id));
  return new Promise((resolve) => {
    const req = http.request({
      host: '192.168.1.51', port: arr.port, path: '/api/v3/command', method: 'POST', timeout: 30000,
      headers: { 'X-Api-Key': key, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', (e) => resolve(`error ${e.message}`));
    req.end(body);
  });
}

function arrGet(arr, apiPath) {
  const key = fs.readFileSync(`${CFG}/${arr.key}`, 'utf8').trim();
  return new Promise((resolve) => {
    const req = http.request({
      host: '192.168.1.51', port: arr.port, path: `/api/v3/${apiPath}`, timeout: 120000, headers: { 'X-Api-Key': key },
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => { try { resolve(res.statusCode === 200 ? JSON.parse(body) : null); } catch (e) { resolve(null); } });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
    req.end();
  });
}

// The maps are a day old at worst. A file imported since then is not in them, and a file this flow
// skips is never looked at again by Tdarr, so such a file would never be shrunk or repaired
// (2026-11-22: two new downloads with frames out of order were skipped as "not Radarr's current
// file"). Same answer the map would give: {id, lang, title}, or null when it is not the current file.
const langOf = (x) => (x.originalLanguage || {}).name || 'Unknown';
async function lookupLive(kind, arr, src) {
  // No answer is an error, not a skip: a skip would be final.
  const get = async (p) => { const r = await arrGet(arr, p); if (!Array.isArray(r)) throw new Error(`no answer from ${kind === 'tv' ? 'Sonarr' : 'Radarr'} (${p})`); return r; };
  if (kind === 'movie') {
    const m = (await get('movie')).find((x) => x.hasFile && x.movieFile && `${x.path}/${x.movieFile.relativePath}` === src);
    return m ? { id: m.id, lang: langOf(m), title: `${m.title} (${m.year})` } : null;
  }
  const s = (await get('series')).find((x) => src.startsWith(`${x.path}/`));
  if (!s) return null;
  const f = (await get(`episodefile?seriesId=${s.id}`)).find((x) => x.path === src);
  return f ? { id: s.id, lang: langOf(s), title: s.title } : null;
}

function probe(file) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(r.stdout || '{}');
}

// One ffprobe csv line per packet or frame of one stream.
function rows(file, stream, entries, head) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', `${stream}`, ...(head ? ['-read_intervals', '%+#300'] : []),
    '-show_entries', entries, '-of', 'csv=p=0', file], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return (r.stdout || '').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('N/A'));
}

// Frames out of order. "Master and Commander" (2026-11-22) stuttered on every player: an old MP4
// remux had given every video packet pts == dts although the stream reorders frames (B-frames),
// so players showed the frames in storage order. A file has the defect when none of its first 300
// video packets has pts != dts and a tenth or more of the frames decoded from them carry a
// timestamp lower than the frame before. Encoding such a file would bake the stutter in.
function frameOrderBroken(file, stream) {
  const pk = rows(file, stream, 'packet=pts,dts', true).map((l) => l.split(','));
  if (pk.length < 100 || pk.some((p) => p[0] !== p[1])) return false;
  const fr = rows(file, stream, 'frame=pts', true).map((l) => Number(l.split(',')[0]));
  return fr.length >= 100 && fr.filter((t, i) => i && t < fr[i - 1]).length * 10 > fr.length;
}

// Rebuilds src as work (MKV) without re-encoding: the bare video stream goes through mkvmerge, which
// works the timestamps out from the stream itself; every other track is copied from src.
// Returns '' when work is good, or why not.
const RATES = ['24000/1001', '24/1', '25/1', '30000/1001', '30/1', '50/1', '60000/1001', '60/1'];
function repairFrameOrder(src, v, dur, work) {
  const fmt = { hevc: 'hevc', h264: 'h264' }[v.codec_name];
  if (!fmt) return `no lossless repair for ${v.codec_name}`;
  if (!RATES.includes(v.r_frame_rate)) return `frame rate ${v.r_frame_rate}`;
  const n = rows(src, v.index, 'packet=pts').length;
  const fps = v.r_frame_rate.split('/').reduce((a, b) => a / b);
  if (Math.abs(n / fps - dur) > 2) return `${n} frames at ${v.r_frame_rate} do not make ${dur} s`;
  const es = `${work}.${fmt}`;
  const run = (cmd, a) => spawnSync('nice', ['-n', '10', cmd, ...a], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  try {
    let r = run('ffmpeg', ['-hide_banner', '-nostdin', '-y', '-v', 'error', '-i', src, '-map', `0:${v.index}`,
      '-c', 'copy', '-bsf:v', `${fmt}_mp4toannexb`, '-f', fmt, es]);
    if (r.status !== 0) return `extract failed: ${(r.stderr || '').slice(-300)}`;
    r = run('mkvmerge', ['-q', '-o', work, '--default-duration', `0:${v.r_frame_rate}p`, es, '--no-video', src]);
    if (r.status > 1 || !fs.existsSync(work)) return `mkvmerge failed: ${(r.stdout || '').slice(-300)}`; // 1 = warnings
  } finally { fs.rmSync(es, { force: true }); }
  const pts = rows(work, 'v:0', 'packet=pts');
  if (pts.length !== n || new Set(pts).size !== n) return `${pts.length} frames, ${new Set(pts).size} timestamps for ${n} frames`;
  if (frameOrderBroken(work, 'v:0')) return 'frames still out of order';
  return '';
}

// Empty first video unit. "The History of Concrete" (2026-11-30) never started on the Roku. Its first
// video sample began with a 1-byte SEI unit, and in MP4/MKV the 4-byte length in front of a 1-byte
// unit is 00 00 00 01, the same bytes as the start code of the other H.264 packaging (Annex B).
// ffmpeg's MPEG-TS muxer looks at the first packet only, takes the stream for Annex B and skips the
// conversion, so Plex's remux to HLS (any play where it copies the video but not the audio, such
// as AAC 5.1 on a Roku) sent undecodable video. 10 of 1,043 H.264 movies had it, YTS/LAMA copies.
function startsWithEmptyUnit(file, v) {
  if (v.codec_name !== 'h264' || v.is_avc !== 'true') return false;
  const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', `${v.index}`, '-read_intervals', '%+#1',
    '-show_entries', 'packet=data', '-show_data', '-of', 'default=nw=1', file], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return /^00000000: 0000 0001 /m.test(r.stdout || '');
}

// Rebuilds src as work (MKV) without re-encoding and without the SEI units. Accepted only when that
// changed nothing but the first video packet, by the 5 bytes of the empty unit: a file with real SEI
// data (closed captions, HDR notes) is left alone. Returns '' when work is good, or why not.
function removeEmptyUnit(src, v, streams, work) {
  const a = ['-hide_banner', '-nostdin', '-y', '-v', 'error', '-i', src, '-map', `0:${v.index}`, '-map', '0:a?', '-map', '0:s?', '-map', '0:t?', '-c', 'copy'];
  streams.filter((s) => s.codec_type === 'subtitle').forEach((s, i) => { if (['mov_text', 'webvtt'].includes(s.codec_name)) a.push(`-c:s:${i}`, 'srt'); });
  a.push('-bsf:v', 'filter_units=remove_types=6', '-map_metadata', '0', '-map_chapters', '0', '-max_muxing_queue_size', '4096', work);
  const r = spawnSync('nice', ['-n', '10', 'ffmpeg', ...a], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0 || !fs.existsSync(work)) return `remux failed: ${(r.stderr || '').slice(-300)}`;
  const sizes = (f, st) => rows(f, st, 'packet=size').map((l) => parseInt(l, 10));
  const was = sizes(src, v.index);
  const now = sizes(work, 'v:0');
  const changed = was.filter((n, i) => n !== now[i]).length;
  if (was.length !== now.length) return `${now.length} video packets for ${was.length}`;
  if (changed !== 1 || was[0] - now[0] !== 5) return `${changed} of ${was.length} video packets would change (the file has other SEI data)`;
  if (startsWithEmptyUnit(work, { codec_name: 'h264', is_avc: 'true', index: 'v:0' })) return 'still starts with a 1-byte unit';
  return '';
}

module.exports = async (args) => {
  const src = args.inputFileObj._id;
  const skip = (why) => { args.jobLog(`skip: ${why}`); log([src, '', '', '', `skip: ${why}`]); return { outputFileObj: args.inputFileObj, outputNumber: 2, variables: args.variables }; };

  const kind = Object.keys(LIBS).find((k) => src.startsWith(`${LIBS[k].root}/`));
  if (!kind) return skip('not under Movies or TVShows');
  const lib = LIBS[kind];
  const map = readJson(`${MAPS}/${lib.map}`, null) || readJson(`${CFG}/${lib.map}`, {});
  const excluded = readJson(`${CFG}/excluded_folders.json`, []);
  let item = map[src]; // {id, lang, title}: the movie, or the episode's series
  if (!item) {
    const mtime = (f) => { try { return fs.statSync(f).mtimeMs; } catch (e) { return 0; } };
    const mapTime = mtime(`${MAPS}/${lib.map}`) || mtime(`${CFG}/${lib.map}`);
    let changed = 0;
    try { changed = fs.statSync(src).ctimeMs; } catch (e) { /* gone: the skip below says so */ }
    if (changed > mapTime) {
      try { item = await lookupLive(kind, lib.arr, src); } catch (e) { log([src, '', '', '', `FAILED: ${e.message}`]); throw e; }
    }
  }
  if (!item) return skip(`not ${kind === 'tv' ? 'Sonarr' : 'Radarr'}'s current file`);
  if (excluded.some((d) => src.startsWith(`${d}/`))) return skip('excluded folder');

  const df = spawnSync('df', ['-B1', '--output=avail', lib.root], { encoding: 'utf8' });
  const free = parseInt((df.stdout || '').trim().split('\n').pop(), 10);
  if (!(free > MIN_FREE)) { log([src, '', '', '', `paused: NAS free ${Math.round(free / 1e12 * 10) / 10} TB`]); throw new Error('NAS has less than 3 TB free; empty to-delete/tdarr-originals'); }

  // Fail in seconds, not after a 30-minute encode, if the folder isn't writable.
  const probeFile = path.join(path.dirname(src), `.tdarr-write-test-${process.pid}`);
  try { fs.writeFileSync(probeFile, ''); fs.unlinkSync(probeFile); } catch (e) {
    log([src, '', '', '', `FAILED: folder not writable (${e.code})`]);
    throw new Error(`folder not writable: ${path.dirname(src)} (${e.code})`);
  }

  const info = probe(src);
  const streams = info.streams || [];
  const v = streams.find((s) => s.codec_type === 'video' && !(s.disposition || {}).attached_pic);
  if (!v) return skip('video is missing');
  if (v.field_order && !['progressive', 'unknown'].includes(v.field_order)) return skip(`interlaced (${v.field_order})`);
  if ((v.width || 0) > 1920 || (v.height || 0) > 1080) return skip(`${v.width}x${v.height} (4K is left for review)`);
  if (['smpte2084', 'arib-std-b67'].includes(v.color_transfer)) return skip(`HDR (${v.color_transfer})`);
  const dur = parseFloat((info.format || {}).duration || 0);
  const size = fs.statSync(src).size;
  if (!dur) return skip('no duration');
  const base = path.basename(src, path.extname(src));
  const work = path.join(args.workDir, `${base}.mkv`);

  // Replace: copy to the staging folder, then retire the original, then rename into place.
  const replace = async (newSize, secs, what) => {
    const dest = path.join(path.dirname(src), `${base}.mkv`);
    fs.mkdirSync(STAGING, { recursive: true });
    const tmp = path.join(STAGING, `${kind}-${item.id}-${path.basename(dest)}`);
    const copied = await copyThrottled(work, tmp).then(() => true, () => false);
    if (!copied || fs.statSync(tmp).size !== newSize) throw new Error('copy to NAS failed');
    fs.unlinkSync(work);
    // Retire the original into the holding folder (copy, verify size, then remove the source).
    const day = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
    const held = path.join(HOLD_ROOT, day, lib.hold, path.relative(lib.root, src));
    fs.mkdirSync(path.dirname(held), { recursive: true });
    if (spawnSync('cp', ['-p', src, held]).status !== 0 || fs.statSync(held).size !== size) {
      fs.unlinkSync(tmp); throw new Error('holding copy failed');
    }
    fs.unlinkSync(src);
    fs.appendFileSync(path.join(HOLD_ROOT, day, 'MANIFEST.tsv'), `${size}\t${src}\t${dest}\n`);
    const fate = `original held at ${held}`;
    fs.renameSync(tmp, dest);
    const rs = await rescan(lib.arr, item.id);
    log([src, size, newSize, secs, `ok (${what}); ${fate}; ${kind === 'tv' ? 'sonarr' : 'radarr'} rescan ${rs}; dest ${dest}`]);
    args.jobLog(`done: ${size} -> ${newSize} bytes in ${secs}s; ${fate}`);
    return { outputFileObj: { _id: dest }, outputNumber: 1, variables: args.variables };
  };

  // Lossless repairs come before every size rule: a file that plays wrong is fixed whatever its bitrate.
  const repair = frameOrderBroken(src, v.index) ? { bad: 'frames out of order', done: 'frame order repaired', run: () => repairFrameOrder(src, v, dur, work) }
    : startsWithEmptyUnit(src, v) ? { bad: 'empty first video unit', done: 'empty first video unit removed', run: () => removeEmptyUnit(src, v, streams, work) } : null;
  if (repair) {
    const t0 = Date.now();
    let why = repair.run();
    const secs = Math.round((Date.now() - t0) / 1000);
    if (!why) {
      const out = probe(work);
      const count = (i, type) => (i.streams || []).filter((s) => s.codec_type === type).length;
      const oDur = parseFloat((out.format || {}).duration || 0);
      const lost = ['audio', 'subtitle'].find((t) => count(out, t) !== count(info, t));
      why = Math.abs(oDur - dur) > 2 ? `duration ${oDur} vs ${dur}` : lost ? `${lost} tracks differ` : '';
    }
    if (why) {
      fs.rmSync(work, { force: true });
      log([src, size, '', secs, `${repair.bad.toUpperCase()}, not repaired: ${why}`]);
      return skip(`${repair.bad}, not repaired: ${why}`);
    }
    const newSize = fs.statSync(work).size;
    if (args.dryRun) { log([src, size, newSize, secs, `dry run ok (${repair.done}); output left at ${work}`]); return { outputFileObj: { _id: work }, outputNumber: 3, variables: args.variables }; }
    return replace(newSize, secs, repair.done);
  }
  // The playability test (stacks/gpu/playcheck) runs the flow for its repairs only.
  if (args.repairOnly) return { outputFileObj: args.inputFileObj, outputNumber: 2, variables: args.variables };

  const mbMin = size / 1e6 / (dur / 60);
  // Fast path: 8-bit H.264 decoded on the iGPU. Everything else is decoded in software (the Skylake
  // iGPU has no 10-bit HEVC or AV1 decoder) and only worth it above the grab cap.
  const fast = v.codec_name === 'h264' && ['yuv420p', 'yuvj420p'].includes(v.pix_fmt);
  if (fast) {
    if (size * 8 / dur < MIN_BPS) return skip(`bitrate ${(size * 8 / dur / 1e6).toFixed(1)} Mbps`);
  } else if (mbMin <= lib.capMbMin) return skip(`${v.codec_name} ${v.pix_fmt} at ${Math.round(mbMin)} MB/min (cap ${lib.capMbMin})`);

  // Tracks to keep
  const keepLangs = new Set(['eng', 'en', 'und', '', ...(LANGS[item.lang] || [])]);
  const lang = (s) => ((s.tags || {}).language || '').toLowerCase();
  const title = (s) => ((s.tags || {}).title || '').toLowerCase();
  const audio = streams.filter((s) => s.codec_type === 'audio');
  let keepA = audio.filter((s) => keepLangs.has(lang(s)) && !/commentary/.test(title(s)));
  if (!keepA.length) keepA = audio.slice(0, 1);
  const subs = streams.filter((s) => s.codec_type === 'subtitle');
  const keepS = subs.filter((s) => (keepLangs.has(lang(s)) || (s.disposition || {}).forced) && !/commentary/.test(title(s))
    && ['subrip', 'ass', 'ssa', 'hdmv_pgs_subtitle', 'dvd_subtitle', 'mov_text', 'webvtt'].includes(s.codec_name));

  const enc = [];
  enc.push('-map', `0:${v.index}`);
  keepA.forEach((s) => enc.push('-map', `0:${s.index}`));
  keepS.forEach((s) => enc.push('-map', `0:${s.index}`));
  enc.push('-map', '0:t?');
  enc.push('-c:v', 'hevc_qsv', '-profile:v', 'main', '-preset', 'faster', '-global_quality', '22', '-look_ahead_depth', '40');
  keepA.forEach((s, i) => {
    const prof = (s.profile || '').toLowerCase();
    if (s.codec_name === 'truehd' || (s.codec_name === 'dts')) {
      enc.push(`-c:a:${i}`, 'eac3', `-b:a:${i}`, '640k');
      if ((s.channels || 2) > 6) enc.push(`-ac:a:${i}`, '6');
    } else enc.push(`-c:a:${i}`, 'copy');
    if (prof && s.codec_name === 'dts') args.jobLog(`audio ${i}: dts ${prof} -> eac3`);
  });
  keepS.forEach((s, i) => enc.push(`-c:s:${i}`, ['mov_text', 'webvtt'].includes(s.codec_name) ? 'srt' : 'copy'));
  enc.push('-c:t', 'copy', '-map_metadata', '0', '-map_chapters', '0', '-max_muxing_queue_size', '4096',
    '-disposition:a:0', 'default');

  const hw = ['-init_hw_device', 'qsv=hw', '-filter_hw_device', 'hw'];
  const runs = [
    [...hw, '-i', src, '-vf', 'format=nv12,hwupload=extra_hw_frames=64', ...enc], // software decode (also 10 -> 8 bit)
  ];
  if (fast) runs.unshift([...hw, '-hwaccel', 'qsv', '-hwaccel_output_format', 'qsv', '-c:v', 'h264_qsv', '-i', src, ...enc]);
  const t0 = Date.now();
  let ok = false;
  for (const r of runs) {
    const res = spawnSync('nice', ['-n', '10', 'ffmpeg', '-hide_banner', '-nostdin', '-y', '-v', 'error', ...r, work],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (res.status === 0 && fs.existsSync(work)) { ok = true; break; }
    args.jobLog(`ffmpeg failed: ${(res.stderr || '').slice(-800)}`);
  }
  const secs = Math.round((Date.now() - t0) / 1000);
  if (!ok) { log([src, size, '', secs, 'FAILED encode']); throw new Error('encode failed'); }

  // Health check: same length, a video stream, all kept audio, and a clean full decode.
  const out = probe(work);
  const oDur = parseFloat((out.format || {}).duration || 0);
  const oA = (out.streams || []).filter((s) => s.codec_type === 'audio').length;
  const dec = spawnSync('nice', ['-n', '10', 'ffmpeg', '-v', 'error', '-hwaccel', 'qsv', '-c:v', 'hevc_qsv', '-i', work, '-map', '0:v:0', '-f', 'null', '-'],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  // The Intel driver prints "libva info: ..." lines on stderr even with -v error; those aren't errors.
  const decErr = (dec.stderr || '').split('\n').filter((l) => l.trim() && !/^libva info:/.test(l)).join('\n');
  const newSize = fs.statSync(work).size;
  const problem = Math.abs(oDur - dur) > 2 ? `duration ${oDur} vs ${dur}`
    : oA !== keepA.length ? `audio tracks ${oA} vs ${keepA.length}`
      : dec.status !== 0 || decErr ? `decode errors: ${decErr.slice(0, 300)}`
        : newSize > 0.8 * size ? `only ${Math.round(100 - newSize * 100 / size)}% smaller` : '';
  if (problem) {
    fs.unlinkSync(work);
    log([src, size, newSize, secs, `kept original: ${problem}`]);
    return skip(problem);
  }

  if (args.dryRun) { log([src, size, newSize, secs, `dry run ok; output left at ${work}`]); return { outputFileObj: { _id: work }, outputNumber: 3, variables: args.variables }; }

  return replace(newSize, secs, `${Math.round(100 - newSize * 100 / size)}% smaller`);
};
module.exports.copyThrottled = copyThrottled; // for the playability test (stacks/gpu/playcheck)
