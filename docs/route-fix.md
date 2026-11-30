# Tailscale route helper (macOS)

`frely link route-fix` keeps two routes alive on a Mac that runs Shadowrocket next to Tailscale: Shadowrocket points `100.64.0.0/10` at the LAN gateway, so traffic to Tailscale addresses times out. The fix is `100.64.0.0/11` and `100.96.0.0/11` on the Tailscale interface. Changing routes needs root, and the routes disappear after a restart, a Tailscale reconnect or a network change.

```
frely link route-fix install        # once; asks for the Mac's administrator approval (password or Touch ID) in a desktop session
frely link route-fix status [--json]
frely link route-fix remove         # asks for the approval again
```

## What is installed

- `/Library/PrivilegedHelperTools/cloud.frely.route-fix`: a fixed bash script, root-owned. No arguments. It only adds the two prefixes above on the `utun` interface that has a `100.64.0.0/10` address, and only deletes those two prefixes.
- `/Library/LaunchDaemons/cloud.frely.route-fix.plist`: starts it at boot and keeps it running.
- It watches the routing table (`route -n monitor`, 2 s debounce) and re-checks every 60 s as a fallback. Status goes to `/var/db/frely/` (world-readable, no secrets).

## Owner controls

`~/.config/frely/route-fix-control` holds `enabled=0|1`, `run-now=<number>`, `uninstall=1`. The helper, running as root, parses only these three keys, ignores a symlink or a file another user owns, and never runs anything from it. The web Tasks page writes it through the device (pause, resume, run now, uninstall). Uninstall from the web needs no password: it only removes the helper. Installing needs root, so it happens on the Mac only, run by the owner (the command sandbox keeps an AI from writing LaunchDaemons).

## Updates

A frely update never replaces the installed helper. `status` says "outdated" when this frely carries a different helper; run `install` again to approve the new copy.
