#!/bin/sh
# Retire the dated trash trees the mirror creates, run ON THE NAS:
#   ssh nas bash -s < ~/service/archive-mirror/prune-trash.sh
#
# The script rides stdin so no path or glob has to survive a fish login shell or
# the caller's quoting. Prints what it removes; silent when there is nothing to do.
#
# 30 days is the retention, chosen over the btrbk 14-daily/8-weekly windows so the
# trash outlives them: the trash is the second chance for a mirror deletion, the
# snapshots are the third. The trash is bounded by the prune, not by the cap.
#
# Two guards, because this deletes by name: the -maxdepth 1 keeps it inside the
# named root, and the name pattern accepts only the timestamp form the mirror
# writes. A directory called anything else is never touched — including the live
# trees, which are not under these roots at all.
retain=30

for root in /home/ta/archive-trash /home/ta/projects/backup-trash; do
  [ -d "$root" ] || continue
  find "$root" -mindepth 1 -maxdepth 1 -type d -name '20*T*' -mtime +"$retain" \
    -print | while IFS= read -r dir; do
      echo "prune: $dir"
      rm -rf -- "$dir"
    done
done
