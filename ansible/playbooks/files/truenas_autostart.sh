#!/bin/bash
# Installed on RicksGarage as /usr/local/sbin/homelab-start-truenas by
# playbooks/proxmox-truenas-autostart.yml and run once after every boot.
#
# 2026-12-06: after a power cut Proxmox started the TrueNAS VM 20 seconds into the boot, the USB
# enclosure's five disks only showed up 10 minutes later, kvm failed with "Could not open
# /dev/disk/by-id/...", and Proxmox never tries a boot-time start twice. The NAS stayed off all day,
# and every VM that waits for it (media, gpu, apps, with the sysadmin itself) with it.
#
# This waits until every disk the VM passes through exists, then starts the VM. It only ever
# starts it: all disks or nothing, no stop, no restart, nothing on the pool.
#   homelab-start-truenas [vmid] [seconds to keep trying]
set -u
vmid=${1:-110}
limit=${2:-3600}
say() { logger -t homelab-start-truenas "$*"; echo "$*"; }

# Whole disks handed to the VM: scsi/sata/virtio lines whose value is a path, not a storage volume.
disks() { qm config "$vmid" 2>/dev/null | sed -n 's/^\(scsi\|sata\|virtio\)[0-9]*: \(\/[^,]*\).*/\2/p'; }
missing() { local n=0 d; for d in $(disks); do [ -e "$d" ] || n=$((n + 1)); done; echo "$n"; }

while :; do
  if [ "$(qm status "$vmid" 2>/dev/null | awk '{print $2}')" = running ]; then
    say "VM $vmid is running"
    exit 0
  fi
  total=$(disks | wc -l); gone=$(missing)
  if [ "$total" -gt 0 ] && [ "$gone" -eq 0 ]; then
    sleep 20 # let the enclosure settle, then look once more before starting
    if [ "$(missing)" -eq 0 ]; then
      say "all $total disks are there: starting VM $vmid"
      if qm start "$vmid"; then
        say "VM $vmid started"
        exit 0
      fi
      say "qm start $vmid failed; trying again"
    fi
  fi
  if [ "$SECONDS" -ge "$limit" ]; then
    say "gave up after $limit s: VM $vmid is not running, $gone of $total disks missing"
    exit 1
  fi
  sleep 15
done
