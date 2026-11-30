/**
 * The root helper of `frely link route-fix`: a fixed bash script installed once, by the owner, as a root-owned LaunchDaemon (macOS).
 * It takes no arguments and runs one fixed action: when Tailscale is up next to Shadowrocket (which points 100.64.0.0/10 at the LAN
 * gateway), it adds 100.64.0.0/11 and 100.96.0.0/11 on the Tailscale interface. It reads only a tiny key=value control file of the owner
 * (strictly parsed: enabled, run-now, uninstall) and writes status under /var/db/frely. A cli update never changes the installed copy;
 * `frely link route-fix status` tells the owner when it is outdated, and a new copy needs a new administrator approval.
 *
 * Keep this text free of the two-character sequence dollar-brace and of backticks: it is a template string.
 */
export const HELPER_VERSION = 1;

export const HELPER_SCRIPT = String.raw`#!/bin/bash
# Frely Tailscale route helper (root, fixed action, no arguments). Installed and removed only by: frely link route-fix
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
HELPER_VERSION=1
LABEL=cloud.frely.route-fix
STATE_DIR=/var/db/frely
STATUS=$STATE_DIR/route-fix-status.json
EVENTS=$STATE_DIR/route-fix-events.log
PLIST=/Library/LaunchDaemons/$LABEL.plist
HELPER=/Library/PrivilegedHelperTools/$LABEL
NET1=100.64.0.0/11
NET2=100.96.0.0/11
PROBE1=100.64.0.1
PROBE2=100.96.0.1
CONTROL=$FRELY_CONTROL_FILE
OWNER_UID=$FRELY_OWNER_UID
ENABLED=1
RUNNOW=""
UNINSTALL=0
HANDLED=""
LAST_RUN=0
LAST_ERR=""
IFACE=""
ROUTES_OK=false

now() { date -u +%Y-%m-%dT%H:%M:%SZ; }

event() {
  mkdir -p "$STATE_DIR"
  printf '%s\t%s\t%s\n' "$(now)" "$1" "$2" >> "$EVENTS"
  n=$(wc -l < "$EVENTS" | tr -d ' ')
  if [ "$n" -gt 60 ]; then tail -n 20 "$EVENTS" > "$EVENTS.tmp" && mv "$EVENTS.tmp" "$EVENTS"; fi
}

write_status() {
  mkdir -p "$STATE_DIR"
  chmod 755 "$STATE_DIR"
  en=false
  [ "$ENABLED" = 1 ] && en=true
  printf '{"version":1,"helper":%s,"enabled":%s,"interface":"%s","routesOk":%s,"lastRunAt":"%s","error":"%s","handledRunNow":"%s"}\n' \
    "$HELPER_VERSION" "$en" "$IFACE" "$ROUTES_OK" "$(now)" "$1" "$HANDLED" > "$STATUS.tmp" && chmod 644 "$STATUS.tmp" && mv "$STATUS.tmp" "$STATUS"
}

find_iface() {
  for i in $(ifconfig -l); do
    case "$i" in utun*) ;; *) continue ;; esac
    if ifconfig "$i" 2>/dev/null | awk '$1=="inet" { split($2, a, "."); if (a[1] == 100 && a[2] >= 64 && a[2] <= 127) found = 1 } END { exit found ? 0 : 1 }'; then
      echo "$i"
      return 0
    fi
  done
  return 1
}

route_iface() { route -n get "$1" 2>/dev/null | awk '$1=="interface:" { print $2 }'; }

# $1 = 1: add what is missing; 0: only look.
cycle() {
  LAST_RUN=$(date +%s)
  err=""
  IFACE=$(find_iface) || IFACE=""
  if [ -z "$IFACE" ]; then
    ROUTES_OK=false
    err="Tailscale interface not found"
  else
    if [ "$1" = 1 ]; then
      fixed=0
      for pair in "$NET1 $PROBE1" "$NET2 $PROBE2"; do
        set -- $pair
        if [ "$(route_iface "$2")" != "$IFACE" ]; then
          route -n delete -net "$1" >/dev/null 2>&1
          if route -n add -net "$1" -interface "$IFACE" >/dev/null 2>&1; then fixed=1; else err="route add $1 failed"; fi
        fi
      done
      [ "$fixed" = 1 ] && [ -z "$err" ] && event fixed "added the Tailscale routes on $IFACE"
    fi
    if [ "$(route_iface "$PROBE1")" = "$IFACE" ] && [ "$(route_iface "$PROBE2")" = "$IFACE" ]; then ROUTES_OK=true; else ROUTES_OK=false; fi
  fi
  if [ -n "$err" ] && [ "$err" != "$LAST_ERR" ]; then event error "$err"; fi
  LAST_ERR=$err
  write_status "$err"
}

read_control() {
  ENABLED=1
  RUNNOW=""
  UNINSTALL=0
  [ -n "$CONTROL" ] && [ -f "$CONTROL" ] && [ ! -L "$CONTROL" ] || return 0
  [ "$(stat -f %u "$CONTROL")" = "$OWNER_UID" ] || return 0
  [ "$(stat -f %z "$CONTROL")" -le 512 ] || return 0
  while IFS='=' read -r k v; do
    case "$k" in
      enabled) case "$v" in 0|1) ENABLED=$v ;; esac ;;
      run-now) case "$v" in ''|*[!0-9]*) ;; *) RUNNOW=$v ;; esac ;;
      uninstall) [ "$v" = 1 ] && UNINSTALL=1 ;;
    esac
  done < "$CONTROL"
  return 0
}

do_uninstall() {
  event removed "removed from the web"
  route -n delete -net "$NET1" >/dev/null 2>&1
  route -n delete -net "$NET2" >/dev/null 2>&1
  rm -f "$STATUS" "$PLIST" "$HELPER"
  pkill -P $$ 2>/dev/null
  launchctl bootout "system/$LABEL" >/dev/null 2>&1
  exit 0
}

start_monitor() {
  exec 3<&-
  exec 3< <(route -n monitor 2>/dev/null)
}

trap 'pkill -P $$ 2>/dev/null; exit 0' TERM INT

read_control
[ "$UNINSTALL" = 1 ] && do_uninstall
PREV_ENABLED=$ENABLED
HANDLED=$RUNNOW
start_monitor
cycle "$ENABLED"

while true; do
  seen=0
  if read -r -t 5 -u 3 _line; then
    seen=1
    i=0
    while [ "$i" -lt 20 ] && read -r -t 2 -u 3 _more; do i=$((i + 1)); done
  else
    [ "$?" -le 128 ] && { sleep 5; start_monitor; }
  fi
  read_control
  [ "$UNINSTALL" = 1 ] && do_uninstall
  due=0
  [ "$seen" = 1 ] && due=1
  [ $(( $(date +%s) - LAST_RUN )) -ge 60 ] && due=1
  [ "$ENABLED" != "$PREV_ENABLED" ] && due=1
  if [ -n "$RUNNOW" ] && [ "$RUNNOW" != "$HANDLED" ]; then due=1; HANDLED=$RUNNOW; fi
  PREV_ENABLED=$ENABLED
  [ "$due" = 1 ] && cycle "$ENABLED"
done
`;
