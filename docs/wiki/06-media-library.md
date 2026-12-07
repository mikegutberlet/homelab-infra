# Media library projects

Two projects were running on the library when this wiki was written: shrinking the movie library
with Tdarr (which turned into a Radarr clean-up first), and building live TV channels in ErsatzTV.
This page records the facts they established and the decisions Goobs made, so nobody has to
re-survey 18 TB.

## Playback requirements (hard constraints)

- Every file must stay playable by Plex and Emby on the **Roku TVs and the Pixel phone**, ideally as
  direct play.
- Target format: **8-bit HEVC (H.265) Main profile, MKV**, audio Dolby Digital / E-AC3 / AAC.
  No 10-bit, no AV1 (the Rokus play 10-bit HEVC, but the Skylake iGPU cannot decode 10-bit HEVC or
  AV1 in hardware, so any transcode of those hits the CPU).
- **No 4K anywhere**: too much storage, and the network and devices struggle with it. Sonarr and
  Radarr profiles are capped at 1080p. The 76 existing 4K files (0.48 TB) are candidates for
  conversion to 1080p HEVC later.
- No Roku plays DTS. The Lanikai Roku transcodes every subtitled play, even SRT, which is a
  "Burn Subtitles" setting in its Plex app, not a file problem. Makua and The Strand direct-play
  subtitled files.

## What the survey found (read-only, 2026-10-21)

| Fact | Value |
| --- | --- |
| Movie folders on the NAS | 3,889 folders, 18.2 TB; 1,194 of them empty |
| Tracked by Radarr before the project | 2,550 folders |
| Untracked folders | 1,339 (6.2 TB): 883 are movies Radarr listed as *missing* (4.1 TB; one "Search missing" click would have re-downloaded all of it), 227 are second copies (208 weaker = 1.07 TB, 15 better = 74 GB, 2 not allowed by the profile), 231 match nothing (161 are spelling variants of movies Radarr has) |
| Radarr entries pointing at the dead `/mnt/backupsmb` path | 21 |
| Codecs | H.264 2,387 files / 12.6 TB (1,020 over 6 Mbps = 7.45 TB; 482 over 10 Mbps = 4.1 TB); HEVC 1,431 (1,199 of them 10-bit); AV1 65 (all 10-bit). Nearly all 1080p |
| Seeding (hardlink count over 1) | none |
| Audio | 577 DTS, 76 DTS-HD MA, 39 TrueHD tracks; 760 non-English tracks and 311 commentaries total at most 0.28 TB |
| Subtitles | 4,316 PGS (image) tracks |
| Junk | 51 sample/trailer videos (2.79 GB), 140 scene `.nfo`, 79 `.sfv`, 55 `.txt`, 28 `.html`, 20 `.nzb`, 9 `.par2`, 6 `.url`, 5 `.exe`: 393 files, 3.17 GB |
| Needs Goobs's review | 35 `.aac` files (33 GB, look like split audio pieces); 8 multi-video folders (7.4 GB extra) |
| Posters and fanart | about 6,500 images, 3.2 GB, **kept** (Emby uses them) |
| Plex vs scan count gap | Plex says 3,368 movies, the first scan found 2,567 (12.2 TB): the difference is the untracked folders above |

Clip test (2-minute Blu-ray clip, 15.7 Mbps source, SSIM against the original):

| Encoder | Size | Speed | SSIM |
| --- | --- | --- | --- |
| QSV HEVC q21 | 13% | 79 fps | 0.979 |
| QSV HEVC q23 | 8.5% | 81 fps | 0.977 |
| QSV HEVC q25 | 6.2% | 83 fps | 0.976 |
| x265 crf20 (CPU) | 12.4% | 13 fps | 0.982 |
| x265 crf22 (CPU) | 7.8% | 20 fps | 0.981 |

Quick Sync at q22 takes about 35 minutes per movie; TrueHD to E-AC3 640k cuts audio to a third. The
whole H.264 backlog (1,666 tracked movies, 9.1 TB) is expected to take 1 to 2 months in the
background and return roughly 3.5 to 4.5 TB.

## Tdarr settings

Goobs chose "defaults" on 2026-10-21 22:48 UTC and later dropped the device test and the 5-movie
pilot (23:32 UTC) to go straight to the full run.

| Setting | Value |
| --- | --- |
| Library | `Media/Movies`; since 2026-10-23 also `Media/TVShows` (library `tvShowsHevc01`, created paused). Both share the one GPU worker. Code: `stacks/gpu/tdarr-flow/` (`flow.js` is copied to `/app/configs/hevc/flow.js`; the Radarr/Sonarr maps are written daily to `Media/.tdarr-staging/maps` by the `tdarr-upkeep` service on media (since 2026-11-02; before that `media_map.py` was run and copied by hand, and the maps were 11 days old, so newer files were skipped and Tdarr never revisits a skipped file; since 2026-11-23 `flow.js` asks Radarr / Sonarr directly about a file that is newer than the map, so a download that arrives after the 05:00 map is no longer skipped as "not Radarr's current file"); `tdarr_setup.py --movies=on --tv=on` sets up both libraries) |
| Candidates | 8-bit H.264 above about 2.5 GB per hour (about 5.5 Mbps); since 2026-10-23 also any other codec (10-bit HEVC, AV1, VC-1, ...) over the grab caps of PR #45 (movies 70 MB/min, episodes 65 MB/min). Skip 4K and HDR (awaiting review), other HEVC and AV1 files, files not in the Radarr/Sonarr map, seeding files, the 8 multi-video folders, anything under `to-delete`, and the 33 review-relink folders |
| Video | Quick Sync HEVC 8-bit Main, MKV, quality 22, preset `faster` since 2026-10-23 (was `slow`: on the Skylake iGPU `faster` runs about 8x real time instead of 2.8x, SSIM 0.958 vs 0.959, about 5% bigger). A second worker adds only ~45% at `faster` and nothing at `slow`, and would compete with Plex/Emby transcodes, so it stays at 1. Non-H.264 input is decoded in software (no 10-bit HEVC or AV1 decoder on the iGPU) |
| Audio | Keep English plus the title's original language; drop other dubs and commentary; DTS, DTS-HD and TrueHD converted to E-AC3 640k; AC3/AAC/E-AC3 copied |
| Subtitles | Keep English and original language; always keep forced subs and untagged (`und`) tracks |
| Replace only if | at least 20% smaller **and** the output passes a health check; filenames kept |
| Frames out of order | 2026-11-22: "Master and Commander" stuttered on every player. An old MP4 remux (RARBG-style x265, muxed by Lavf 58) gave every video packet pts == dts although the stream reorders frames (B-frames), so players showed frames in storage order; the picture data was fine. The flow tests each file before its other rules (first 300 video packets: none with pts != dts, and a tenth or more of the decoded frames with a timestamp lower than the frame before) and rebuilds a broken H.264/HEVC file without re-encoding: bare video stream through `mkvmerge`, which works the timestamps out from the stream, every other track copied. Checked (same frame count, every timestamp unique, order test passes, same duration and track counts), then replaced like an encode, original to the holding folder, logged as `ok (frame order repaired)`. Other codecs are logged as `FRAMES OUT OF ORDER, not repaired` and never encoded (encoding would bake the stutter in) |
| Empty first video unit | 2026-11-30: "The History of Concrete" never started on the Roku (buffering at 0:00). Its first video sample began with a 1-byte SEI unit; in MP4/MKV the 4-byte length in front of a 1-byte unit is `00 00 00 01`, the same bytes as an Annex B start code. ffmpeg's MPEG-TS muxer checks the first packet only, takes the stream for Annex B and skips the conversion, so Plex's remux to HLS (any play that copies the video but not the audio, such as AAC 5.1 on a Roku) sends undecodable video. Direct play is not affected. 10 movies had it (YTS/LAMA x264 copies), repaired by hand that day. The flow tests each H.264 file before its size rules (first video packet starts `00 00 00 01`) and rebuilds it without re-encoding and without SEI units; the result is accepted only if nothing but the first video packet changed, by exactly the 5 bytes of the empty unit, so a file with real SEI data (closed captions, HDR notes) is logged as `EMPTY FIRST VIDEO UNIT, not repaired` and left alone. Replaced like an encode, original to the holding folder, logged as `ok (empty first video unit removed)`. For an MP4 the flow leaves alone, `~/HomeLab/concrete/patch_first_sei.py` on the Mac patches two fields in a copy instead |
| How a file is replaced | The new file is copied to `Media/.tdarr-staging/` (outside every library folder, same share so the final rename works; since 2026-11-20 at 30 MB/s, because a flat-out copy filled the VM's 1 GbE link and froze Plex streams for as long as it ran), the original is copied to the holding folder and removed, then the new file is renamed into place. Until 2026-10-25 the copy sat next to the original as `*.tdarr-tmp`; on 2026-10-23 one hung in a kernel NFS bug and froze Plex's scanner for two days. Leftover `*.tdarr-tmp` files from before are incomplete copies |
| Radarr / Sonarr | H.265 penalty off (PR #6); the flow triggers a Radarr movie or Sonarr series rescan per file; the first 5 are verified by hand (new file shown, no download queued) |
| Schedule | 1 worker, low priority, paused 17:00 to 23:00 Pacific |
| Originals | Held in `to-delete/tdarr-originals/<day>/` with a `MANIFEST.tsv`. Since 2026-11-02 (Goobs, amending [D18](07-decisions.md#d18-never-delete-on-truenas-no-snapshots)) `tdarr-upkeep` deletes a day's originals once the day is 14 days old, only where the manifest lists the file with the same size and the replacement made it into place (not left in `.tdarr-staging`); every deletion goes to `tdarr-originals/PURGED.tsv`, anything kept is named in `docker logs media-tdarr-upkeep-1` |
| Safety nets | First day's originals (about 40 files) moved to `to-delete/2026-10-21/tdarr-originals` instead of deleted (not touched by `tdarr-upkeep`); SSIM spot-check on 3 early outputs; run log under `~/HomeLab/tdarr-review/run/` on the Mac |
| Mount | Tdarr's `/mnt/nfs/Media` is read-write and `/mnt/nfs/to-delete` is mounted for the holding folder (`stacks/gpu/compose.yaml`, PR #8 merged 2026-10-22); Unmanic stays read-only |

## Playability test for new downloads

Since 2026-12-06 (Goobs: "make sure everything downloaded plays well on my roku, web browsers, and
android devices") the `playcheck` container on the gpu VM tests every file Radarr or Sonarr imports,
10 minutes after the import. Code and rules: `stacks/gpu/playcheck/playcheck.js`.

| | |
| --- | --- |
| Repairs | The Tdarr flow runs first in repair-only mode: frames out of order and an empty first video unit are rebuilt without re-encoding, the original goes to `to-delete/tdarr-originals/<day>/` like every Tdarr original, and the repaired file is tested on a later pass |
| English first | Since 2026-12-07 (Goobs): a dual-audio MKV whose default track is another language gets the default flag moved to its first English track that is not a commentary (`mkvpropedit`, a header edit; video and audio data stay byte for byte). A file that is still hard-linked to a seeding torrent is copied to `Media/.tdarr-staging/` at 30 MB/s, edited there and renamed into place, so the seeding copy is not touched. MP4 files are only noted |
| File checks | Readable by the apps; has video and a duration; not a disc image, a 3D side-by-side release, HDR or Dolby Vision; 8 seconds decode cleanly at the start, in the middle and near the end. Interlaced video, no English audio and a non-English default track are noted, not failed |
| Device streams | For a Roku, a web browser and an Android phone it asks Plex for the stream that device gets when the file has to be repackaged (direct play off), fetches the first 10 seconds and checks that they decode with the right number of frames. The Roku test uses Plex's Roku profile plus HEVC and 5.1 AC3/EAC3, as the app does; web and Android use Plex's stock profiles (H.264 + AAC, DASH for the browser), so an HEVC file shows as a video transcode there |
| A file that fails | Goobs chose automatic replacement (2026-12-06). The file and its subtitle files are moved to `to-delete/playcheck/<day>/` (nothing is deleted, the folder is emptied only on Goobs's word), the Radarr/Sonarr record is removed and the import is marked as failed, which blocklists the release and starts a new search |
| Limits | At most 2 replacements per movie or episode in 30 days and 5 a day; past that the file stays and the log line says `FLAG`. A file the apps cannot read is flagged, never replaced |
| Results | One line per file in `/opt/appdata/playcheck/playcheck.tsv` (time, app, release, file, verdict, notes): `sudo grep -v "\tok\t" /opt/appdata/playcheck/playcheck.tsv` shows everything that was not a plain pass |
| Not covered | Damage in a stretch that is not sampled (only a full decode finds that, and Tdarr does one on the files it converts); Emby (Plex only for now); the real apps' own profiles for web and Android |
| By hand | `sudo docker exec gpu-playcheck-1 node /playcheck/playcheck.js "<file>"` tests one file and prints the result; it changes nothing. `DRY_RUN: "true"` in the compose file makes the service test and log only |

## Radarr clean-up (the bigger win)

Decision card 2026-10-21 23:16 UTC: **relink and sort duplicates**. Steps and state:

1. Radarr backup taken (`radarr_backup_v6.4.4.10685_2026.10.21_16.19.06.zip`).
2. Recycling bin pointed at the holding folder, auto-cleanup off.
3. Relink of 850 safe matches by path edit (no files moved) in batches of 50 with an undo log
   (`~/HomeLab/tdarr-review/relink/`): **660 relinked** as of 2026-10-22; 6 have no file at all
   (American History X, Big Hero 6, The Woman in Black, Sonic 3, Open Season, Hoppers); 33 need
   review. Radarr went from files for 2,550 to **3,227 of 3,732** movies.
4. 393 junk files moved to `to-delete/2026-10-21` with a manifest (undo script `~/holding-undo.sh`
   on the gpu VM).
5. Found during the relink: 149 movies have two or more raw folders, so 184 more second copies to
   sort in addition to the 210 weaker and 15 better copies already identified.
6. Goobs said "go" on 2026-10-22 01:25 UTC for: best copy per movie, the 15 better-copy imports,
   weaker copies to the holding folder, then the Tdarr run. **Running at the time of writing.**
7. Queued after it, by another thread: rename 337 Radarr movie folders from `Title2026` to
   `Title (2026)`; the Tdarr run is held until that finishes so the two never overlap.

The holding folder is emptied only after Goobs confirms, around **2026-11-04**.

Still open from the survey: the `.aac` files and multi-video folders (Goobs to review), the 231
unmatched folders, the 21 `/mnt/backupsmb` entries, the 76 4K files, and the "Wrong movie and TV
cover art" issue being handled in its own thread.

## ErsatzTV channels

Set up on 2026-10-22 in the "ErsatzTV channel curation" thread. Plex is the media source (only the
Movies and TV Shows libraries; never Courses or adult libraries). FFmpeg profile VAAPI on
`/dev/dri/renderD128` at 8 Mbps with AAC stereo. Goobs picked all 11 proposed channels (Cartoon
Network, Family Movies, Sitcoms, Action, Franchise Marathons, Sci-Fi, Fright Night, Throwback,
Crime & Procedurals, Discovery, Reality) and the build was in progress. Plex sees ErsatzTV as an
HDHomeRun tuner at `http://192.168.1.52:8409`. Inventory TSVs and an undo log are in
`~/HomeLab/ersatztv/` on the Mac. Keep the gpu VM's load light while Tdarr runs; never move media for
a channel.

Image: `jasongdove/ersatztv:v26.3.0` (2026-10-26). The old `latest-vaapi` tag was frozen at v25.2.0
and reported itself unhealthy as deprecated. The appdata folder stays mounted at the legacy
`/root/.local/share/ersatztv` (the image prefers it over `/config`), because the database stores
absolute paths there for the sequential YAML schedules in `sequential/`. Moving it to `/config`
means rewriting those paths and resetting every playout. Port 8409 is blocked on the LAN like every admin port: use
https://ersatztv.tail9af84.ts.net, or from the Mac an SSH tunnel
(`ssh goobs@192.168.1.52 -N -L 18409:localhost:8409`, then http://localhost:18409). Plex on the
same VM still reaches the tuner at `http://192.168.1.52:8409`.

## Download hygiene learned the hard way

- Failed imports for two months created a retry storm that got the GingaDADDY account capped. Fix:
  one app user, hardlinks on, and per-indexer grab limits in Prowlarr.
- Recyclarr with the wrong instance names rewrote Goobs's profiles once; restore from the app's own
  backup is quick, so take one before any profile change.
- Upgrades after a profile change arrive through RSS only; never trigger a library-wide search with a
  pool at 80%.
