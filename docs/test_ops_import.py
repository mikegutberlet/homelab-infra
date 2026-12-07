#!/usr/bin/env python3
"""Checks of the ops door's arr-import verb (ansible/roles/ops/files/homelab-ops.sh).

Runs the real script with a stand-in `curl` that answers Sonarr/Radarr API calls from a scenario
file and records every call, so each test can say exactly what the door asked the app to do.
Needs bash and jq. Run: python3 docs/test_ops_import.py
"""
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
OPS = ROOT / "ansible/roles/ops/files/homelab-ops.sh"
BY_ID = "Found matching series via grab history, but release was matched to series by ID. Automatic import is not possible. See the FAQ for details."

CURL = r'''#!/usr/bin/env python3
import json, os, re, sys
a = sys.argv[1:]
url = next(x for x in a if x.startswith("http"))
method = a[a.index("-X") + 1] if "-X" in a else "GET"
data = a[a.index("-d") + 1] if "-d" in a else None
sc = json.load(open(os.environ["SCENARIO"]))
with open(os.environ["CALLS"], "a") as f:
    f.write(json.dumps({"method": method, "url": url, "data": json.loads(data) if data else None}) + "\n")
if method == "GET" and "/queue?" in url: print(json.dumps({"records": sc["queue"]}))
elif method == "GET" and "/manualimport?" in url: print(json.dumps(sc["mi"][re.search(r"downloadId=([^&]+)", url).group(1)]))
elif method == "POST" and url.endswith("/command"): print(json.dumps({"id": 9, "status": "queued"}))
elif method == "GET" and "/command/9" in url: print(json.dumps({"id": 9, "status": sc.get("command", "completed")}))
'''
# arr_key reads the API key with sed from /opt/appdata, which a test machine does not have.
SED = '#!/bin/bash\nfor x in "$@"; do case "$x" in *ApiKey*) echo testkey; exit 0;; esac; done\nexec /usr/bin/sed "$@"\n'


def queue_item(id_, did, ref, msg=BY_ID, app="sonarr"):
    return {"id": id_, "downloadId": did, "title": f"Release.{id_}", "trackedDownloadState": "importBlocked",
            "seriesId" if app == "sonarr" else "movieId": ref, "statusMessages": [{"title": "x", "messages": [msg]}]}


def mi_file(did, ref, rejections=(), app="sonarr"):
    f = {"path": f"/mnt/nfs/sabnzb/complete/{did}/a.mkv", "folderName": did, "releaseGroup": "GRP", "quality": {"quality": {"id": 3}},
         "languages": [{"id": 1}], "indexerFlags": 0, "downloadId": did, "rejections": [{"reason": r, "type": "permanent"} for r in rejections]}
    if app == "sonarr":
        f.update(series={"id": ref}, episodes=[{"id": 14053}], releaseType="singleEpisode")
    else:
        f.update(movie={"id": ref})
    return f


def door(scenario, *args):
    with tempfile.TemporaryDirectory() as d:
        d = pathlib.Path(d)
        for name, body in (("curl", CURL), ("sed", SED), ("logger", "#!/bin/sh\n"), ("sleep", "#!/bin/sh\n")):
            (d / name).write_text(body)
            (d / name).chmod(0o755)
        (d / "scenario.json").write_text(json.dumps(scenario))
        (d / "calls").write_text("")
        env = dict(os.environ, PATH=f"{d}:{os.environ['PATH']}", SCENARIO=str(d / "scenario.json"), CALLS=str(d / "calls"))
        r = subprocess.run(["bash", str(OPS), *args], capture_output=True, text=True, env=env, timeout=60)
        calls = [json.loads(x) for x in (d / "calls").read_text().splitlines()]
        try:
            answer = json.loads(r.stdout.strip().splitlines()[-1])
        except (IndexError, ValueError):
            answer = {"result": "no answer", "detail": r.stdout + r.stderr}
        return answer, calls


def writes(calls):
    return [c for c in calls if c["method"] != "GET"]


def test_clean_download_is_imported_for_the_series_it_was_grabbed_for():
    answer, calls = door({"queue": [queue_item(1, "aaa", 131)], "mi": {"aaa": [mi_file("aaa", 131)]}}, "arr-import", "sonarr")
    assert answer["result"] == "ok", answer
    assert "imported 1" in answer["detail"], answer
    post = [c for c in calls if c["method"] == "POST"]
    assert len(post) == 1 and post[0]["data"]["name"] == "ManualImport", calls
    f = post[0]["data"]["files"][0]
    assert (f["seriesId"], f["episodeIds"], f["downloadId"], f["path"]) == (131, [14053], "aaa", "/mnt/nfs/sabnzb/complete/aaa/a.mkv"), f
    assert post[0]["data"]["importMode"] == "auto"


def test_radarr_import_names_the_movie():
    answer, calls = door({"queue": [queue_item(1, "aaa", 99, BY_ID.replace("series", "movie"), "radarr")], "mi": {"aaa": [mi_file("aaa", 99, app="radarr")]}}, "arr-import", "radarr")
    assert answer["result"] == "ok", answer
    assert writes(calls)[0]["data"]["files"][0]["movieId"] == 99, calls


def test_file_that_maps_to_another_series_is_left_alone():
    answer, calls = door({"queue": [queue_item(1, "aaa", 131)], "mi": {"aaa": [mi_file("aaa", 555)]}}, "arr-import", "sonarr")
    assert writes(calls) == [], calls
    assert "imported 0" in answer["detail"] and "left 1" in answer["detail"], answer


def test_download_with_any_other_objection_is_left_alone():
    answer, calls = door({"queue": [queue_item(1, "aaa", 131)], "mi": {"aaa": [mi_file("aaa", 131, ["Sample file"])]}}, "arr-import", "sonarr")
    assert writes(calls) == [], calls
    assert "Sample file" in answer["detail"], answer


def test_not_an_upgrade_is_removed_and_blocklisted():
    rej = ["Not a Custom Format upgrade for existing episode file(s). New: [A] (1800) do not improve on Existing: [B] (2150)"]
    answer, calls = door({"queue": [queue_item(7, "aaa", 131)], "mi": {"aaa": [mi_file("aaa", 131, rej)]}}, "arr-import", "sonarr")
    w = writes(calls)
    assert len(w) == 1 and w[0]["method"] == "DELETE" and "/queue/7?removeFromClient=true&blocklist=true" in w[0]["url"], calls
    assert "removed 1" in answer["detail"], answer


def test_blocked_for_another_reason_is_not_touched():
    answer, calls = door({"queue": [queue_item(1, "aaa", 131, "No files found are eligible for import")], "mi": {"aaa": [mi_file("aaa", 131)]}}, "arr-import", "sonarr")
    assert [c for c in calls if "/manualimport" in c["url"]] == [] and writes(calls) == [], calls


def test_failed_import_command_is_not_counted():
    answer, calls = door({"queue": [queue_item(1, "aaa", 131)], "mi": {"aaa": [mi_file("aaa", 131)]}, "command": "failed"}, "arr-import", "sonarr")
    assert "imported 0" in answer["detail"] and "left 1" in answer["detail"], answer


def test_unknown_app_is_refused():
    answer, calls = door({"queue": [], "mi": {}}, "arr-import", "lidarr")
    assert answer["result"] == "refused" and calls == [], (answer, calls)


if __name__ == "__main__":
    if not (shutil.which("bash") and shutil.which("jq")):
        print("bash or jq not found: skipping")
        sys.exit(0)
    fails = 0
    for name, fn in sorted((k, v) for k, v in globals().items() if k.startswith("test_")):
        try:
            fn()
            print(f"ok   {name}")
        except AssertionError as e:
            fails += 1
            print(f"FAIL {name}\n     {str(e)[:600]}")
    print(f"{'FAILED' if fails else 'all passed'}")
    sys.exit(1 if fails else 0)
