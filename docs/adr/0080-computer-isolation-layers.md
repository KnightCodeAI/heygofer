# 0080. Bots on one computer are kept apart by OS users, display cookies, a connect() guard and a host firewall

- Status: accepted
- Code: `apps/computer/netguard/netguard.c`, `apps/computer/desktop/session.sh`, `infra/computer-firewall.sh`, `packages/core/src/computers/abuse.ts`

## Context

Several bots can share one computer, each running a browser and arbitrary programs, and a computer must not be used for
spam, mining or reaching the operator's private network.

## Decision

Each bot runs as its own OS user with its own Xvfb display, which accepts only clients holding its cookie (mode 600 in
the bot's home), so another bot cannot open it through the shared X11 socket. `netguard`, preloaded into every process
through `/etc/ld.so.preload`, checks each `connect()` against the abuse rules the bridge writes: SMTP and mining-pool
ports refused for everyone, a loopback port listed as a bot's Chrome debugging or VNC port accepting only that bot's
user and root, and new outbound TCP connections rate-limited per process. It covers dynamically linked programs only;
it is a guard, not a sandbox. For Docker computers a host firewall drops new connections to private, shared and
link-local addresses, to the host and to mail ports, so a static binary that bypasses the guard is still held.
A reboot removes that firewall, so the installer has systemd set it whenever Docker starts, and starts no Docker
computers when it cannot be set. It refuses port 9 of the host in a way of its own, which is how the supervisor sees from
a computer's network whether it is in place, and logs an error when not.

## Consequences

One bot cannot drive or watch another's browser, and the computer cannot reach private networks. Relying on any one
layer alone leaves a known gap (static binaries, shared X11).
