# 0205. The computer supervisor pins an old Engine API, strips raw sockets and its own token, and leaves computers running

- Status: accepted
- Code: `infra/src/supervisor/engine.ts` (`WRITTEN_FOR`), `infra/src/supervisor/supervisor.ts` (`start`, `join`,
  `DROPPED`), `infra/src/supervisor/main.ts` (signal handlers)

## Context

The supervisor is the one process holding the Docker socket. It starts each bot computer as a container, proxies
bots-api and bots-worker to the computer's bridge, and is restarted on deploys. Several of its settings look arbitrary
or safe to change, but each guards a property nothing tests end to end against a real Docker daemon.

## Decision

- Engine API calls use `1.43`, the oldest version with every endpoint used (Docker 24), unless Docker's `/version` says
  that it accepts only newer ones; then they use the oldest it accepts. Docker 29 refuses everything before 1.44, so the
  fixed pin of before could start no computer there. Pinning the newest version would refuse older daemons.
- Containers drop `NET_RAW` (and `MKNOD`). The image's egress guard (netguard) only sees `connect()`; a raw socket
  would send packets around it to private ranges and mail ports.
- The proxy drops `authorization` (with the hop-by-hop headers) before forwarding to the bridge. The supervisor's
  bearer token must never reach a computer, which runs code the bot was told to run; the bridge checks its own token.
- On SIGTERM or SIGINT the supervisor only closes its server. Computers keep running, and the computer's alarm job
  finds them again, so a deploy does not kill every bot's work in progress. Stopping containers on shutdown was rejected
  for that reason.
- A supervisor reaches a computer only from that computer's own network, and a recreated container is on none of them.
  So each new process joins a computer's network the first time it is asked for that computer, not only when it starts
  one.

## Consequences

Older and newer Docker hosts work; a new endpoint needing a later API version must raise `WRITTEN_FOR` deliberately. A
later Docker may drop something that `1.43` had, so try a new major version of Docker with a real computer. Re-adding
`NET_RAW` or forwarding `authorization` silently breaks the egress guard or leaks the supervisor token into an
untrusted computer. Adding container cleanup on shutdown would end every running computer at each deploy.
