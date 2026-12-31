#!/usr/bin/env bash
# Run only on an isolated Linux test worker. All names are unique.
set -euo pipefail
test "${RUDDER_ISOLATED_LIFECYCLE:-}" = 1 || { echo "Requires an isolated test worker" >&2; exit 2; }
scratch=$(mktemp -d)
prefix="rudder-lifecycle-$(cat /proc/sys/kernel/random/uuid)"
cleanup() {
  if [[ -n ${service:-} ]]; then kill "$service" 2>/dev/null || true; wait "$service" || true; fi
  podman rm -f --ignore "$prefix-old" "$prefix-new" "$prefix-conflict" >/dev/null
  if podman volume exists "$prefix"; then podman volume rm "$prefix" >/dev/null; fi
  if podman volume exists "$prefix-detached"; then
    if [[ ${detached:-} == "/var/lib/containers/storage/volumes/$prefix-detached/_data" ]]; then mkdir -p "$detached"; fi
    podman volume rm "$prefix-detached" >/dev/null
  fi
  podman rmi --ignore "localhost/$prefix" >/dev/null
  rm -f "$scratch/writer" "$scratch/api.sock"
  rmdir "$scratch"
}
trap cleanup EXIT
# No registry, pulled images or external traffic required. Use a real exclusive
# kernel lock and record each successful open on the same persistent volume.
cc -static -x c -o "$scratch/writer" - <<'C'
#include <sys/file.h>
#include <unistd.h>
#include <signal.h>
static void done(int sig) { _exit(0); }
int main(void) {
  signal(SIGTERM, done);
  int fd = open("/data/db", O_CREAT | O_WRONLY | O_APPEND, 0600);
  if (fd < 0) return 7;
  if (flock(fd, LOCK_EX | LOCK_NB)) return 9;
  if (write(fd, "x", 1) != 1) return 8;
  for (;;) pause();
}
C
tar -C "$scratch" -cf - writer | podman import - "localhost/$prefix" >/dev/null
podman volume create "$prefix" >/dev/null
for role in old new conflict; do
  podman create --network none --name "$prefix-$role" -v "$prefix:/data:rw" "localhost/$prefix" /writer >/dev/null
done
podman start "$prefix-old" >/dev/null
data=$(podman volume inspect --format '{{.Mountpoint}}' "$prefix")
for i in {1..50}; do [[ -s "$data/db" ]] && break; sleep .1; done
test -s "$data/db"
podman start "$prefix-conflict" >/dev/null
test "$(timeout 10 podman wait "$prefix-conflict")" = 9
podman system service --time=0 "unix://$scratch/api.sock" &
service=$!
for i in {1..50}; do [[ -S "$scratch/api.sock" ]] && break; sleep .1; done
# Only remove the empty directory of our own newly allocated test volume.
podman volume create "$prefix-detached" >/dev/null
detached=$(podman volume inspect --format '{{.Mountpoint}}' "$prefix-detached")
test "$detached" = "/var/lib/containers/storage/volumes/$prefix-detached/_data"
rmdir "$detached"
bun scripts/lifecycle-podman.ts "$scratch/api.sock" "$prefix" "$data/db"
test "$(cat "$data/db")" = xxx
echo "Exclusive writer conflict, verified handoff, compensation, data continuity and detached storage detection passed"
