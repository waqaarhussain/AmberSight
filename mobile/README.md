# AmberSight Mobile

Mobile web app with AmberSight's logo, palette and application layout. The Cloudflare Worker relay reaches a single configured Reolink NVR over HTTP/HTTPS, removing browser cross-origin restrictions without requiring a separate VPS.

## Implemented

- Existing private Sites/ChatGPT access controls.
- NVR login, device/channel discovery and snapshots.
- Original HTTP-FLV live viewing. Auto tries Clear, Balanced, then Fluent and retains a working choice for the page session. Manual selection stays fixed. No video resize, transcoding or recording.
- Decoded video resolution displayed alongside the encoder setting when available.
- Pinch/pan picture controls, sound and fullscreen via the browser player.
- Experimental NVR recording search and recording-open requests. Continuous scrub-preview playback, native ONVIF discovery, PTZ and talkback are future work.

This cannot relay RTSP or RTMP transports directly on Sites. HTTP-FLV and codecs must be supported by the NVR and viewing device. A device advertising HEVC support does not prove a particular camera stream will decode. Real hardware validation is required after the user logs in.

## Configuration

Configure these server-side runtime variables, not browser code or repository files:

- `NVR_ORIGIN`: the exact remote HTTP(S) origin and port, e.g. `https://nvr.example.net:8443`.
- `NVR_RTMP_PORT`: the NVR's RTMP service port, used as a parameter in its HTTP-FLV endpoint, e.g. `1935`. This is not a separate outbound connection.
- `NVR_SESSION_SECRET`: 32 cryptographically random bytes encoded as 64 hexadecimal characters. Keep secret. Rotating it expires app relay sessions.

The relay enforces authenticated site identity. Use the host platform's identity middleware to supply trusted `oai-authenticated-user-id`; do not expose this Worker as a public server that trusts arbitrary user-supplied identity headers. Preserve private Site access. The deployed NVR origin is set outside source control.

Phone-to-Site traffic uses HTTPS. The relay-to-NVR connection follows `NVR_ORIGIN`: HTTP is unencrypted; HTTPS must have a valid certificate trusted by the runtime. Certificate checks are never disabled. The relay does not follow redirects or accept arbitrary upstream hosts/paths. It allows only read-only NVR commands, login and logout.

## Sessions and footage

Passwords are posted to the private relay only during login. The relay obtains a real NVR token and encrypts the NVR credentials/token into an AES-GCM session envelope bound to the signed-in user and configured NVR. The envelope expires within 45 minutes and stays only in app memory. It is carried in request headers, never in browser video URLs. Remembered NVR credentials are stored only as encrypted, owner-bound session envelopes, not in the backup database. Reolink's upstream FLV API requires credentials in its query string; the app never displays or logs those URLs. Host providers can process the upstream request as part of operating the relay.

Disconnect stops video, clears client memory and attempts NVR logout. The app does not record footage. The service worker caches only explicitly listed same-origin static assets and never NVR/API responses. No camera credentials or footage are committed to GitHub.

## Playback Cloud

The hosted site browses and plays an external archive. An always-on recorder writes the full-resolution main streams into hour-aligned files and maintains the catalogue, with a separate entry when a stream returns after a gap. The hosted site uses a private HTTPS connector for OneDrive, SMB, NFS, FTP or other underlying storage. Set `ARCHIVE_ORIGIN` to its HTTPS origin, `ARCHIVE_TOKEN` to its bearer secret, and optionally `ARCHIVE_PROVIDER` to `onedrive`, `smb`, `nfs`, `ftp`, `ftps`, or `nas`. Until configured, Playback Cloud shows the connection status.

The connector contract consists of authenticated GET requests:

- `/v1/catalog?date=YYYY-MM-DD` returns `{"recordings":[{"id":"a1","cameraId":"front-left","cameraName":"Front Left","start":"2026-12-13T08:00:00Z","duration":1500}]}`. Use stable IDs containing letters, digits, hyphens or underscores. Return timestamps with an explicit UTC offset and durations in seconds up to 3600. Return one item per continuous file or part. The connector defines the catalogue date using the recorder's time zone.
- `/v1/media?id=a1` serves the archived MP4 and should support byte ranges for browser playback.
- `/v1/clip?id=a1&offset=600&duration=300` returns a downloadable MP4 beginning at the given offset in seconds, limited to the available footage in that file. Cut from the full-resolution archive. The recorder or connector handles clip generation.

The site proxies these responses behind its private sign-in and never exposes the connector secret to the browser. The clip endpoint accepts any valid selected time range within a recording (up to one hour); the external connector must implement the actual extraction.

### OneDrive backup preflight (0.4.22)

AmberSight uses the same rclone-compatible OAuth workflow as Key Vault and Monthly Budget. Open Playback Cloud, copy and run the canonical [Windows PowerShell helper](https://github.com/waqaarhussain/onedrive-backup/blob/main/scripts/onedrive-connect.ps1) pinned to rclone 1.76.1, sign in with the personal Microsoft account, and paste its newly issued JSON token into the masked field. No separate Entra app registration or Azure subscription is required for this connection. Never paste the token into chat; clear the clipboard after connecting.

Configure these server-only runtime settings: `RCLONE_ONEDRIVE_CLIENT_ID` and `RCLONE_ONEDRIVE_CLIENT_SECRET` matching the official pinned rclone release, `BACKUP_SEAL_KEY` (a fresh 32-byte random hexadecimal key), and `ONEDRIVE_BACKUP_FOLDER_LINK` (the owner's supplied folder link). The worker renews the token with Microsoft's common token endpoint and Files.ReadWrite/offline_access, verifies the drive is personal and the configured share link agrees with the exact Documents/Backups/CCTV folder and drive ID, then seals the rotated refresh token and folder IDs into owner-bound AES-GCM ciphertext in D1. If the share resolver is unavailable, an explicitly verified server-only `ONEDRIVE_EXPECTED_DRIVE_ID` can be configured; otherwise the check fails closed. Access tokens are not stored. The connection is independent of NVR login and other sites. Disconnect removes the local connection, not remote files.

The shared rclone OAuth application is not an independent Microsoft-supported AmberSight app registration. Microsoft may throttle or revoke it; reconnect when needed. Verify actual access on the private site before claiming it works.

The source test searches the NVR's main stream for a completed recording on a chosen earlier date, then checks a small HTTP byte range to confirm original MP4 access without re-encoding or uploading footage. The reported resolution, codec, frame rate and bitrate come from the current main-stream encoder settings; the sample does not independently inspect the entire historical MP4. Camera checkboxes select which sources to test, not active backup jobs.

The explicit one-off upload test asks the NVR for an already recorded 30-second main-stream time range using NvrDownload, then downloads the returned MP4. On firmware that cannot serve a prepared fragment, it tries an already-short original Clear recording at the selected time. If the NVR returns only hour packs, it searches the completed date for a recording covering the requested time and asks the recorded playback endpoints for its main stream at the requested offset. It saves complete FLV tags beginning at a keyframe, normalises the timestamps, omits potentially stale script metadata, and verifies coded resolution using the AVC/HEVC SPS from the actual recorded bitstream. This FLV fallback changes container boundaries/timestamps but does not decode or re-encode the video/audio payloads. It never falls back to copying a full hour. It limits the download to 40 MiB, validates the actual MP4 video-track dimensions, codec and duration (maximum 40 seconds), and puts exactly those bytes in the verified CCTV folder under a unique TEST filename. OneDrive must confirm the item ID, byte count, name and parent folder. The recorded playback test is not proof of byte-identical original hour pack transfer, nor does it independently verify the device honoured the requested seek. The test does not change NVR recording settings, enable any camera, create schedules, prune or start a recorder. Transfer timeout or ambiguous completion is shown explicitly; check the folder before retrying. A short NVR-exported clip has different file boundaries from a complete original pack; no AmberSight transcoding is performed.

This remains a preflight, not an active recorder or scheduled archive. Except for the explicit user-initiated test clip, no footage is uploaded, deleted, catalogued or extracted from OneDrive. Automatic copying requires verifying real hardware range support and throughput, implementing a resumable upload and catalogue process, and testing scheduling, retention and lossless clip extraction before enabling it. The existing separately configured archive-connector path remains available.

## Build and check

Use a current Node.js release with Web Crypto and Fetch support:

```sh
npm test
npm run build
```

The build verifies the SHA-256 of pinned mpegts.js 1.8.0 and downloads it when missing, then embeds browser assets in `dist/server/index.js`. No package installation is needed. Sites identity metadata remains in its own source repository and is not required by the reusable GitHub copy. The artifact is a standard Worker ESM with a default `fetch` handler.

Tests cover real request construction, login rejection, encrypted session isolation, redirect rejection, the command allowlist, snapshots and video-byte pass-through using controlled upstream responses. Passing them is not a claim that a particular physical NVR's main-stream HTTP-FLV output works.

## Credits

AmberSight UI assets and palette: waqaarhussain/AmberSight, originally HuskerMinion/AmberSight, PolyForm Noncommercial (license included at `public/AmberSight-LICENSE.txt`). mpegts.js 1.8.0: Apache 2.0, license at `public/vendor/LICENSE-mpegts.txt`.
