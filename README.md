# google-play-upload

A GitHub Action that uploads Android app bundles (.aab) and APKs to Google Play and releases them to one or more tracks.

It sends the file with Google's resumable upload protocol in chunks. Every chunk has a timeout, a failed or stalled chunk is retried with backoff and the upload picks up at the byte Play confirms. It logs progress as it goes and stops at an overall time limit, so a bad connection shows up in the log and fails the job instead of hanging until the runner kills it.

It is plain Node.js with no dependencies (built-in `crypto` for the service-account token, `http`/`https` for the API). There is no bundle and no `node_modules`: what you read in `src/` is what runs, and it needs nothing installed on a self-hosted runner.

## Why

We used [r0adkll/upload-google-play](https://github.com/r0adkll/upload-google-play), which sends the whole file in one request. When that request stalls there is no timeout, retry or progress output, so the job sits at `Uploading app.aab` until the job limit cancels it. Others have run into the same thing ([#86](https://github.com/r0adkll/upload-google-play/issues/86), [#136](https://github.com/r0adkll/upload-google-play/issues/136), [#172](https://github.com/r0adkll/upload-google-play/issues/172), [#229](https://github.com/r0adkll/upload-google-play/issues/229)). For us a 128 MB bundle hung three times in a row while a 370 MB GitHub release upload from the same job took 28 seconds.

This action keeps the same model (one edit, upload, set tracks, commit) and the same `whatsnew-<language>` files, so switching is a matter of renaming inputs.

## Usage

```yaml
- uses: Heliopsy/google-play-upload@v1
  with:
    service-account-json: ${{ secrets.PLAY_SERVICE_ACCOUNT_JSON }}
    package-name: com.example.app
    release-files: app/build/outputs/bundle/release/app-release.aab
```

That uploads the bundle and releases it to the internal track as `completed`.

Pin a commit for supply-chain safety; the tag is the comment:

```yaml
- uses: Heliopsy/google-play-upload@<full commit sha>  # v1.0.2
```

### Staged rollout to production with notes in two languages

```yaml
- uses: Heliopsy/google-play-upload@v1
  with:
    service-account-json: ${{ secrets.PLAY_SERVICE_ACCOUNT_JSON }}
    package-name: com.example.app
    release-files: app/build/outputs/bundle/release/*.aab
    tracks: production
    status: inProgress
    user-fraction: 0.1
    release-name: ${{ github.ref_name }}
    mapping-file: app/build/outputs/mapping/release/mapping.txt
    release-notes: |
      en-US: Faster start-up.
      Fixed a crash when rotating the screen.
      de-DE: Schnellerer Start.
      Absturz beim Drehen behoben.
```

### Several tracks, notes from files

```yaml
- uses: Heliopsy/google-play-upload@v1
  with:
    service-account-json: ${{ secrets.PLAY_SERVICE_ACCOUNT_JSON }}
    package-name: com.example.app
    release-files: |
      build/app-arm64.apk
      build/app-armv7.apk
    tracks: internal, alpha
    whatsnew-directory: distribution/whatsnew   # whatsnew-en-US, whatsnew-de-DE, ...
```

### Check without publishing

```yaml
- uses: Heliopsy/google-play-upload@v1
  with:
    service-account-json: ${{ secrets.PLAY_SERVICE_ACCOUNT_JSON }}
    package-name: com.example.app
    release-files: app-release.aab
    validate-only: true
```

The file is uploaded, the tracks are set and Play validates the edit, then the edit is deleted. Play may keep an uploaded bundle in the app's bundle library even though the edit is deleted.

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `service-account-json` | required | The service account's JSON key as plain text. Pass a secret. |
| `package-name` | required | Application id, e.g. `com.example.app`. |
| `release-files` | required | `.aab` and/or `.apk` files, newline or comma separated, globs allowed. |
| `tracks` | `internal` | One or more tracks: `internal`, `alpha`, `beta`, `production` or a closed track's name. |
| `status` | `completed` | `completed`, `inProgress`, `draft` or `halted`. |
| `user-fraction` | | Rollout share above 0 and below 1. Needs `inProgress` or `halted`; `inProgress` needs it. |
| `release-name` | | Release name in Play Console. Play uses the version name when empty. |
| `release-notes` | | Plain text (one language), or blocks starting with `en-US: `, `de-DE: `, ... lines. |
| `release-notes-language` | `en-US` | Language of plain-text `release-notes`. |
| `whatsnew-directory` | | Directory of `whatsnew-<language>` files, instead of `release-notes`. |
| `truncate-release-notes` | `false` | Cut notes over 500 characters instead of failing. |
| `in-app-update-priority` | | 0 to 5. |
| `changes-not-sent-for-review` | `false` | Commit so the changes wait in Play Console until you send them for review. |
| `mapping-file` | | `mapping.txt` attached to every uploaded version code. |
| `debug-symbols` | | Native debug symbols `.zip` attached to every uploaded version code. |
| `version-codes-to-retain` | | Version codes from earlier releases to keep in the new release. |
| `validate-only` | `false` | Validate the edit, then delete it. Nothing is published. |
| `chunk-size-mb` | `8` | Chunk size in MiB, rounded to a multiple of 256 KiB. |
| `chunk-timeout-seconds` | `120` | Time one chunk may take before it is retried. |
| `final-chunk-timeout-seconds` | `300` | Time the last chunk may take (Play answers it after processing the file). |
| `processing-timeout-seconds` | `1800` | Time to wait for Play to process a file after its last chunk went out, and for the commit to be accepted. |
| `retries` | `6` | Retries per chunk or request. The count resets whenever a chunk gets through. |
| `timeout-minutes` | `45` | Overall limit. The action deletes the edit and fails when it passes. |
| `ip-family` | `auto` | `auto`, `ipv4` or `ipv6`. |

## Outputs

| Output | Description |
| --- | --- |
| `version-codes` | Version codes of the uploaded (or already present) files, comma separated. |
| `edit-id` | Id of the Play edit the action used. |

## How it works

1. Gets an access token with the service account (an RS256 JWT exchanged at Google's token endpoint) and masks the key and the token in the log.
2. Checks every input first: files exist, status and rollout fit together, release notes are within Play's 500 character limit. A mistake fails in a second, not after the upload.
3. Creates an edit and reads each track, so a wrong track name fails before the upload.
4. For each file, computes its SHA-256 and lists the bundles (or APKs) Play already has. If the file is there, it is not uploaded again and its version code is used. A bundle only stays on Play once an edit with it is committed: rerunning a release whose commit went through (say, to another track) skips the upload, while a bundle from an edit that was deleted is sent again.
5. Uploads the file in chunks (below).
6. Uploads the mapping file or native symbols, if given, then sets every track to one release with the version codes, status, rollout, name and notes.
7. Commits the edit, or validates and deletes it with `validate-only`. On any failure the uncommitted edit is deleted.

### Uploads, retries and resume

- The upload starts a resumable session, then sends chunks of `chunk-size-mb` with `Content-Range`. Play answers each with the range it has stored, and the next chunk starts there.
- A chunk that fails (a network error, a 429, a 5xx) or takes longer than `chunk-timeout-seconds` is retried after an exponential backoff with jitter (2 s, 4 s, 8 s ... up to 60 s, or what `Retry-After` asks for). Before resending, the action asks Play how much of the file it has and continues from there. An expired session starts over.
- After `retries` failures in a row without progress the action gives up with the last error.
- Play answers the last chunk only after it has processed the file, which took 24 minutes for a 128 MB bundle in our runs. Sending that chunk again does not help, so once its bytes are out and `final-chunk-timeout-seconds` passes without an answer, the action stops waiting on that request and polls instead: the upload session, and Play's bundle (or APK) list for the file's SHA-256. When Play lists the file, the upload counts as done. The polling ends at `processing-timeout-seconds`.
- While a bundle is still being processed Play refuses the commit ("Some of the Android App Bundle uploads are not completed yet"). The action asks again with a growing pause, also up to `processing-timeout-seconds`.
- Each chunk logs its progress and speed:

  ```
  uploading dist/app-release.aab: 128.4 MB in 17 chunks of 8.0 MB
    8.0 / 128.4 MB (6%), 11.2 MB/s
    16.0 / 128.4 MB (12%), 12.0 MB/s
  chunk at 24.0 MB: timed out, retrying in 2.3 s (1/6)
  resuming at 26.5 MB
  ```

- The first connection to each host logs the address and family it went to (`connected to androidpublisher.googleapis.com at 142.250.x.x (IPv4)`). If uploads stall over IPv6 on a self-hosted runner, set `ip-family: ipv4`.
- A commit is not retried blindly: if its answer is lost, the action checks through a new edit whether the tracks hold the new version codes.

## Service account permissions

1. In Google Cloud, enable the Google Play Android Developer API for the project and create a service account with a JSON key. Store the whole key file as a repository secret.
2. In Play Console, Users and permissions, invite the service account's email and give it, for the app:
   - Release apps to testing tracks (internal, closed, open testing)
   - Release to production, exclude devices, and use Play App Signing (only for `production`)
   - View app information (read-only)

The first upload of a new app has to be made by hand in Play Console; the API can only add releases to an app that has one.

## Migrating from r0adkll/upload-google-play

| r0adkll input | This action |
| --- | --- |
| `serviceAccountJsonPlainText` | `service-account-json` |
| `serviceAccountJson` (a file path) | `service-account-json` with the file's content (`${{ secrets.X }}`) |
| `packageName` | `package-name` |
| `releaseFile` / `releaseFiles` | `release-files` |
| `track` / `tracks` | `tracks` |
| `status` | `status` |
| `userFraction` | `user-fraction` |
| `releaseName` | `release-name` |
| `whatsNewDirectory` | `whatsnew-directory` (same `whatsnew-<language>` files) |
| `inAppUpdatePriority` | `in-app-update-priority` |
| `changesNotSentForReview` | `changes-not-sent-for-review` |
| `mappingFile` | `mapping-file` |
| `debugSymbols` | `debug-symbols` (a .zip; zip a folder first) |
| `versionCodesToRetain` | `version-codes-to-retain` |
| `existingEditId` | not supported |
| track `internalsharing` | not supported |

## Development

```sh
npm test   # node:test, no install step
```

The tests run the action against a local fake of the Play API (`test/fake-play.js`): chunked uploads, stalled chunks, 5xx/429 retries, a lost answer to the last chunk, files already on Play, the overall timeout. `GOOGLE_PLAY_UPLOAD_API_BASE` and `GOOGLE_PLAY_UPLOAD_TOKEN_URL` point the action at another server.

## License

[AGPL-3.0](LICENSE) (`AGPL-3.0-only`). Using the action in a workflow is fine. If you distribute a modified version of the action, or run one as a service for others, its source has to stay open under the same license.
