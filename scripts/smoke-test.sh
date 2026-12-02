#!/bin/bash
# Starts an installed Outlo Mail without a window and checks that its page comes up. Used after
# installing a package, in the release workflow and in containers. The sandbox stays on unless
# OUTLO_NO_SANDBOX is set, as for root in a container, so a missing AppArmor profile shows.
# Usage: smoke-test.sh [command, default outlo]
set -u
command=${1:-outlo}
port=9339
data=$(mktemp -d)
log="$data/output.log"
flags=(--ozone-platform=headless --disable-gpu --password-store=basic
  "--remote-debugging-port=$port" "--user-data-dir=$data/profile")
[ -n "${OUTLO_NO_SANDBOX:-}" ] && flags+=(--no-sandbox)

"$command" "${flags[@]}" >"$log" 2>&1 &
app=$!
result=1
for _ in $(seq 60); do
  if ! kill -0 $app 2>/dev/null; then
    echo "Outlo Mail stopped before its page came up:"
    break
  fi
  if curl -fsS "http://127.0.0.1:$port/json/list" 2>/dev/null | grep -q '"type": *"page"'; then
    echo "Outlo Mail started and shows its page."
    result=0
    break
  fi
  sleep 1
done
[ $result -ne 0 ] && tail -n 40 "$log"
kill $app 2>/dev/null
wait $app 2>/dev/null
rm -rf "$data"
exit $result
