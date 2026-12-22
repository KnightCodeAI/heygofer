# 0187. Secrets are sealed with each account's data key, wrapped by one key-encryption key

- Status: accepted
- Code: `packages/core/src/vault/envelope.ts`, `packages/core/src/vault/archive.ts`, `packages/core/src/vault/keys.ts`

## Context

Vault values, credentials, files and computer snapshots must be encrypted at rest with Web Crypto only.

## Decision

Each account has its own AES-256-GCM data key, stored wrapped by the KEK (`ENCRYPTION_KEY`, AES-KW). Every seal uses a
fresh 96-bit IV and binds the record's id as AAD, so a sealed value moved to another record does not open. The key is
created on first use; the first stored key wins, so two processes agree. Archives are cut into 64 KiB segments whose AAD
binds storage id, generation, index and last flag, with a sealed manifest over the ordered tags, so a missing, extra,
reordered or truncated segment is refused.

The KEK can be changed. While `PREVIOUS_ENCRYPTION_KEY` is set, the API and the worker wrap every account's key again
with `ENCRYPTION_KEY` before they do anything else (`openKek`), in one transaction that locks the table. Only the
wrapping changes: the accounts' keys stay, so someone who already had one keeps it. A key that neither opens is left,
counted in the log, and the first 20 are named: it was damaged, or it was made with a third key. When no key opens at
all, the previous one is wrong and the service does not start. The log names both keys by the start of their SHA-256: a
database looks the same after a finished change and with the two values swapped, so only the name tells them apart.

Without `PREVIOUS_ENCRYPTION_KEY`, a service reads the five newest keys and does not start when `ENCRYPTION_KEY` opens
none of them. So a previous key that never arrived (a misspelled name, a panel with an older Compose file) stops the
service instead of leaving it to run on a key that opens nothing. When it opens only some of the five, the log names the
accounts of the others.

Rejected: a command run by hand between a stop and a start. Each way to install needs other steps for it, the new key
lives only in a shell until the settings are edited, and a step that fails in the middle is found only by reading its
output.

## Consequences

Copying ciphertext between rows or archives fails to decrypt. While `PREVIOUS_ENCRYPTION_KEY` is set, each start reads
and tries every key under the lock. A process that still runs with the old settings cannot read a moved key, and can
make a new account's key with the old one; that one needs another start to be moved.
