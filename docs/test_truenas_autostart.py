#!/usr/bin/env python3
"""Checks of ansible/playbooks/files/truenas_autostart.sh, which starts the TrueNAS VM on
RicksGarage once every disk it passes through is there (playbooks/proxmox-truenas-autostart.yml).

Runs the real script with a stand-in `qm` whose VM config names files in a temp folder as the
passed-through disks, and records every `qm` call. Run: python3 docs/test_truenas_autostart.py
"""
import os
import pathlib
import subprocess
import sys
import tempfile

SCRIPT = pathlib.Path(__file__).resolve().parent.parent / "ansible/playbooks/files/truenas_autostart.sh"

QM = r'''#!/bin/bash
echo "$*" >> "$TMP/calls"
case "$1" in
  status) echo "status: $(cat "$TMP/state")";;
  config) printf 'name: TrueNASscale\nonboot: 1\nscsi0: local:110/vm-110-disk-0.qcow2,size=16G\nscsi4: %s/disk-a,iothread=1,size=18627G\nscsi5: %s/disk-b,iothread=1,size=18627G\n' "$TMP" "$TMP";;
  start) [ -e "$TMP/start-fails" ] && exit 1; echo running > "$TMP/state";;
esac
'''


def run(state, disks, max_seconds="2", sleep_body="#!/bin/sh\n", start_fails=False):
    with tempfile.TemporaryDirectory() as d:
        d = pathlib.Path(d)
        for name, body in (("qm", QM), ("logger", "#!/bin/sh\n"), ("sleep", sleep_body)):
            (d / name).write_text(body)
            (d / name).chmod(0o755)
        (d / "state").write_text(state)
        (d / "calls").write_text("")
        for x in disks:
            (d / x).write_text("")
        if start_fails:
            (d / "start-fails").write_text("")
        env = dict(os.environ, PATH=f"{d}:{os.environ['PATH']}", TMP=str(d))
        r = subprocess.run(["bash", str(SCRIPT), "110", max_seconds], capture_output=True, text=True, env=env, timeout=60)
        return r.returncode, [c for c in (d / "calls").read_text().splitlines() if c.startswith("start")]


def test_running_vm_is_left_alone():
    assert run("running", ["disk-a", "disk-b"]) == (0, [])


def test_stopped_vm_with_every_disk_present_is_started_once():
    assert run("stopped", ["disk-a", "disk-b"]) == (0, ["start 110"])


def test_missing_disk_means_no_start():
    rc, starts = run("stopped", ["disk-a"])
    assert rc != 0 and starts == [], (rc, starts)


def test_vm_starts_when_the_last_disk_shows_up_later():
    # The stand-in sleep "plugs in" the second disk the first time the script waits.
    rc, starts = run("stopped", ["disk-a"], max_seconds="30", sleep_body='#!/bin/sh\ntouch "$TMP/disk-b"\n')
    assert (rc, starts) == (0, ["start 110"]), (rc, starts)


def test_failed_start_is_tried_again_until_the_time_is_up():
    rc, starts = run("stopped", ["disk-a", "disk-b"], max_seconds="2", sleep_body="#!/bin/sh\nexec /bin/sleep 0.2\n", start_fails=True)
    assert rc != 0 and len(starts) >= 2, (rc, starts)


if __name__ == "__main__":
    fails = 0
    for name, fn in sorted((k, v) for k, v in globals().items() if k.startswith("test_")):
        try:
            fn()
            print(f"ok   {name}")
        except AssertionError as e:
            fails += 1
            print(f"FAIL {name}\n     {str(e)[:400]}")
        except subprocess.TimeoutExpired:
            fails += 1
            print(f"FAIL {name}\n     the script did not finish")
    print("FAILED" if fails else "all passed")
    sys.exit(1 if fails else 0)
