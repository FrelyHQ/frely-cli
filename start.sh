#!/bin/sh
# Install Frely, then `frely link on`: sign in with a device pairing code when needed (the page also registers
# new accounts), approve device MCP and print the MCP URL. install.sh is called with its post-install login disabled here.
# Safe to re-run: it updates to the latest version and restarts the MCP background service on the new binary.
set -eu

# Old bootstrap commands may supply a retired token; never pass it to the installer or CLI.
if [ -n "${FRELY_INSTALL_TOKEN:-}" ]; then printf '%s\n' 'Install tokens are retired. Continue with device pairing instead.' >&2; fi
unset FRELY_INSTALL_TOKEN

# A prefilled pairing code registers a request, not a credential. The account owner still approves it in Frely.
case "$#" in
  0) ;;
  2) [ "$1" = --pairing-code ] && [ -n "$2" ] || { printf '%s\n' 'Usage: start.sh [--pairing-code CODE]' >&2; exit 2; } ;;
  *) printf '%s\n' 'Usage: start.sh [--pairing-code CODE]' >&2; exit 2 ;;
esac
install_dir="${FRELY_INSTALL_DIR:-$HOME/.local/bin}"

# Stop a running background service before replacing the binary, so the restart below runs the new version.
# A failed stop (no service) is ignored; only a successful stop is remembered for resuming.
old="$install_dir/frely"
stopped=0
# `mcp service stop|start` is the internal update pair; every released version accepts it.
if [ -x "$old" ] && "$old" mcp service stop </dev/null >/dev/null 2>&1; then stopped=1; fi

# Put the service we stopped back, so a failed update does not leave it stopped.
resume() { if [ "$stopped" = 1 ]; then "$old" mcp service start </dev/null >/dev/null 2>&1 || :; stopped=0; fi; }
fail() { resume; printf '%s\n' "frely start failed: $*" >&2; exit 1; }

# install.sh next to this file (a checkout, tests); otherwise the copy served beside start.sh.
here=
if [ -f "$0" ]; then here="$(cd "$(dirname "$0")" 2>/dev/null && pwd)" || here=; fi
if [ -n "$here" ] && [ -f "$here/install.sh" ]; then
  if ! FRELY_SKIP_INSTALL_LOGIN=1 sh "$here/install.sh"; then fail "install.sh failed."; fi
else
  url="${FRELY_INSTALLER_URL:-https://frely.cloud/install.sh}"
  case "$url" in https://*) ;; *) fail "FRELY_INSTALLER_URL must be an https URL." ;; esac
  if command -v curl >/dev/null 2>&1; then
    if ! curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --tlsv1.2 "$url" | FRELY_SKIP_INSTALL_LOGIN=1 sh; then fail "installation failed."; fi
  elif command -v wget >/dev/null 2>&1; then
    if ! wget --https-only --quiet "$url" -O - | FRELY_SKIP_INSTALL_LOGIN=1 sh; then fail "installation failed."; fi
  else fail "A system HTTPS downloader (curl or wget) is required."; fi
fi
frely="$install_dir/frely"
[ -x "$frely" ] || fail "Frely was not installed at $frely."

# Default workspace: ~/Frely, created if missing; FRELY_WORKSPACE picks another folder. Other folders can be allowed later on the web.
if [ -n "${FRELY_WORKSPACE:-}" ]; then exec "$frely" link on --workspace "$FRELY_WORKSPACE" "$@" </dev/null
else exec "$frely" link on "$@" </dev/null; fi
