#!/bin/sh
modprobe cifs 2>/dev/null
mkdir -p /mnt/cold
while true; do
  if ! mountpoint -q /mnt/cold; then
    /usr/sbin/mount.cifs //192.168.10.8/ColdFiles /mnt/cold -o credentials=/etc/home-server-smb.cred,uid=home-server,gid=home-server,file_mode=0660,dir_mode=0770 2>/dev/null
  fi
  sleep 30
done
