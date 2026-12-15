# Changelog

## 1.0.2 (2026-12-15)

- The license is now AGPL-3.0-only (it was MIT in 1.0.0 and 1.0.1). No code change.

## 1.0.1 (2026-12-15)

- The final chunk is not sent again after its bytes went out. Play answers it only once it has processed the bundle (a 128 MB bundle went unanswered for over 15 minutes), and resending it only waits again. The action now polls the session and the bundle list instead.
- The commit is retried while Play reports that the bundle upload is not completed yet.
- `processing-timeout-seconds` defaults to 1800 and also bounds the wait for the commit.

## 1.0.0 (2026-12-15)

First release.

- Resumable, chunked upload of .aab and .apk files with a timeout per chunk, retries with backoff and jitter, resume from the byte Play confirms, and progress lines.
- The last chunk has its own timeout; if its answer is lost, Play's bundle or APK list decides whether the file landed.
- Files Play already has (same SHA-256) are not uploaded again, so a rerun finishes a half-done release.
- One or more tracks, status, staged rollout, release name, notes inline or from `whatsnew-<language>` files, in-app update priority, mapping file and native debug symbols, version codes to retain.
- Inputs and the 500 character limit on notes are checked before anything is uploaded.
- `validate-only`, an overall `timeout-minutes`, `ip-family`, and the uncommitted edit is deleted on failure.
- No runtime dependencies.
