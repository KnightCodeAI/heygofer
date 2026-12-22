# 0187. Secrets are sealed with per-record data keys wrapped by one key-encryption key

- Status: accepted
- Code: `packages/core/src/vault/envelope.ts`, `packages/core/src/vault/archive.ts`, `packages/core/src/vault/keys.ts`

## Context

Vault values, credentials, files and computer snapshots must be encrypted at rest with Web Crypto only.

## Decision

Each record has its own AES-256-GCM data key, stored wrapped by the KEK (`ENCRYPTION_KEY`, AES-KW). Every seal uses a
fresh 96-bit IV and binds the record's id as AAD, so a sealed value moved to another record does not open. Each
account's data key is created on first use; the first stored key wins, so two processes agree. Archives are cut into
64 KiB segments whose AAD binds storage id, generation, index and last flag, with a sealed manifest over the ordered
tags, so a missing, extra, reordered or truncated segment is refused.

The KEK can be changed. While `PREVIOUS_ENCRYPTION_KEY` is set, the API and the worker wrap every account's key again
with `ENCRYPTION_KEY` before they do anything else (`openKek`), in one transaction that locks the table. Only the
wrapping changes: the accounts' keys stay, so someone who already had one keeps it. A key that neither opens was
unreadable before too; it is left and named in the log. When no key opens at all, the previous one is wrong and the
service does not start.

Rejected: a command run by hand between a stop and a start. Each way to install needs other steps for it, the new key
lives only in a shell until the settings are edited, and a step that fails in the middle leaves services running with a
key that opens nothing.

## Consequences

Copying ciphertext between rows or archives fails to decrypt.
