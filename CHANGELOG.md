# Changelog

All notable changes to this project are documented here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Fixed
- **Recordings from current firmware are playable again.** Three problems combined to produce undecodable files:
  - Every download lost its first 16860 bytes to USB reads that had timed out but were still queued. Timed-out reads are now kept and reused.
  - The 12-byte header of the last chunk was left in the file. Chunks are now split by their length field.
  - Current firmware records Ogg Opus, not MP3. "Save as .mp3" now converts those recordings to MP3 with the bundled ffmpeg. Turn it off to keep the original bytes.
- **Downloaded whisper models no longer get corrupted.** Some neighbouring blocks were written in swapped order. Models are now checked against their published SHA-256 after downloading and before each transcription.
- A download that is stopped or ends early now fails instead of saving a partial file, and so does an MP3 conversion that can't decode the whole recording.

### Changed
- ZIP downloads follow the "Save as .mp3" setting like other downloads; they always contained `.hda` files before.

### Upgrading
- Recordings and models downloaded with earlier versions may be damaged. Delete them and download them again. The app refuses to transcribe with a damaged model, but can't detect damaged recordings.

## [0.2.1] — 2026-05-09

### Fixed
- **File list now returns the device's complete inventory (224 entries on the test device).** Reverse-engineered the missing pieces from the vendor app's JS bundle:
  - The packet header at bytes 2–3 is a 16-bit BE command code, not separate `cmd1`/`cmd2` fields. Bytes 4–7 are an auto-incrementing 32-bit BE sequence index, not a "param region". Bytes 8–11 are a 32-bit BE body length.
  - Replaced the partial init (just `STORAGE_INIT` + `STORAGE_INFO`) with the vendor's full 7-command sequence: `QUERY_DEVICE_INFO → QUERY_DEVICE_TIME → SET_DEVICE_TIME → GET_SETTINGS → GET_RECORDING_QUALITY → READ_CARD_INFO → GET_BATTERY_STATUS`. `SET_DEVICE_TIME` carries a real BCD-encoded host clock body.
  - Added the missing `device.selectAlternateInterface(0, 0)` call after `claimInterface(0)`. Without it the device silently ignored every init command.
  - Added a chunk-header strip step for the FILE_LIST response — the device fragments the list across ~4 KB chunks each prefixed with a 12-byte protocol header, and one of those headers was getting spliced into a filename mid-record.
- **Storage info now reads the correct values.** Old parser used a wrong byte layout (LE 2-KiB blocks anchored on a "HIDOCK" magic), reporting 1.13 GB of 64 GB while the file selection counter said 6.06 GB. Vendor format is BE MiB at offsets 0+4 of the body, with `used = capacity - free`. Now displays `6.06 GB / 58.25 GB · 10% used`, matching reality.
- **Sort order**: file list is now sorted newest-first using `fileTimestampKey` (which maps `Apr/Aug/Jan` → `04/08/01`). Earlier code did a raw filename compare, which puts April after August because `'p' < 'u'` — pushing April recordings deep into the list where users couldn't find them.
- File-list reload race: per-row buttons now bail safely on `state.files[index] === undefined`, preventing the `Cannot read properties of undefined (reading 'name')` crash that fired when clicking during a List Files refresh.

### Added
- **Battery panel** showing charge state, percent, and voltage (e.g. `🔋 100% · 4.20V · full`). Vendor parser ported byte-for-byte: status code at body[0], percent at body[1], microvolts BE uint32 at body[2..5].
- `docs/PROTOCOL_RE_NOTES.md` documenting the corrected packet format and the full vendor command code table (45 commands).

### Changed
- **List Files button now reloads the renderer** (full app refresh). The HiDock's protocol state machine doesn't accept a re-init mid-session, so subsequent file-list calls drop into a "warm state" that returns 9 fewer entries (the latest, including current-month recordings). Reload triggers auto-reconnect → fresh init → reliable 224-record listing in ~250 ms.
- `tryInterpretStorage` parser simplified: no more multi-offset/multi-unit heuristic fallback. The vendor format is canonical; if the bytes don't match it, return null.

## [0.2.0] — 2026-05-09

### Added
- **Local transcription via whisper.cpp.** Bundled `whisper-cli` per platform (built from pinned source v1.7.4 in CI), runs entirely on-device. Three trigger paths: per-row T button, auto-transcribe toggle, and a manual flow with live progress in the transfer panel.
- **Models manager.** New Transcription panel lists 9 ggml models (tiny → large-v3) with size, status, and one-click download / set-default / delete. Models are streamed from Hugging Face with progress + cancellation, stored under userData. (`large-v3-turbo-q5_0` was pulled — produces empty transcriptions on whisper.cpp v1.7.4.)
- **In-app transcript viewer.** Collapsible Transcript panel shows the latest transcription text with filename + language + duration. Click `T` on a row that's already transcribed to view the existing `.txt` instead of re-running. Re-transcribe button on the panel re-runs against the current default model.
- **Output format selection.** Per-file outputs land as `<name>.txt`, `<name>.vtt`, `<name>.json` next to the MP3 — toggle each format independently. Optional language hint or auto-detect.
- **Single-worker queue for transcriptions.** Per-row clicks and auto-transcribe both feed the same queue, one inference at a time, so RAM/GPU usage stays predictable. Status line surfaces queue depth ("3 queued · 1 running").
- **Per-row Download button** (↓) that triggers a single-file pull without going through the bulk batch UI.
- **Per-row preview indicator.** When a recording is loaded in the mini-player, its row highlights and the Play button toggles between ▶ and ⏸ to mirror the audio state. Click the active row's button to play/pause without re-pulling from the device.
- **Saved-state reconciliation.** App reconciles `state.savedFiles` with what's actually on disk on every Choose Folder, every List Files, and on window focus — files deleted in Finder lose their "✓ Saved" badge automatically.
- **Path-based save folder persistence.** Replaces the FileSystemDirectoryHandle flow with a plain absolute path stored in localStorage; the chosen folder auto-restores at every launch with no permission re-grant prompt.
- **Collapsible panels.** Config and Transcription panels toggle via their headers, persisting collapse state to localStorage.

### Changed
- File-action buttons (List Files / Download All / Download Selected / Stop) moved out of Config into the Files panel.
- electron-builder.yml now bundles `resources/whisper/**` and `node_modules/ffmpeg-static/**`, both asar-unpacked.
- CI + release workflows cache the whisper.cpp build per `(os, arch, version)` to avoid rebuilding on every run.

### Fixed
- Per-chunk protocol header now stripped from every download chunk via a one-pass sweep over the assembled buffer (was only stripping the first chunk; rest left 12 bytes of garbage every 8192 bytes throughout the file). Saved MP3s now decode cleanly.
- Click-during-reload race condition that crashed `previewFile` with `Cannot read properties of undefined (reading 'name')`.

### Known limitations
- File-list response sometimes truncates by ~9 entries vs the vendor app (which sends a more complete device-init sequence before requesting the file list). The standalone HTML in `open-notes/hidock-companion/scripts/` exhibits the same truncation on subsequent List Files calls. See `docs/DEVICE_NOTES.md` for the workaround.

## [0.1.0] — 2026-05-09

Initial open-source release.

### Added
- Electron app shell with WebUSB pairing for VID `0x10D6` / PID `0xB00E` (HiDock P1)
- Connect / disconnect / auto-reconnect against the device
- File listing with day-grouped headers, latest-first sort, search filter, shift-range select, Cmd/Ctrl+A select-visible
- Per-file size display in the row + running total in the controls bar
- Direct-to-folder downloads via the File System Access API (no ZIP overhead, no in-memory accumulation)
- ZIP fallback path when no folder is chosen
- Per-file speed and ETA during transfer (rolling 2-second window)
- Audio preview — streams a recording from the device into an in-app `<audio>` element
- "Already saved" marker + Skip Saved toggle (persisted to localStorage)
- Per-file retry button on errored rows
- Settings persistence to localStorage (file extension preference, search filter, ZIP config)
- FileSystemDirectoryHandle persistence to IndexedDB across sessions
- File-list cache so the previous session's recording list shows immediately on launch
- Live device storage usage panel (used / total / %, anchored on the firmware's "HIDOCK" magic)

### Protocol findings consolidated from prior research
- File-list response: 4-byte size field is **big-endian** at `filename_end + 1`, not little-endian like the rest of the protocol
- Storage info: blocks are 2048 bytes, not 512; the firmware writes `HIDOCK` ASCII at offset 16 as a format fingerprint
- Download: every 8192-byte chunk is prefixed with a 12-byte protocol header that **must be stripped on every chunk**, not just the first — this was the root cause of the "encrypted HDA" red herring
