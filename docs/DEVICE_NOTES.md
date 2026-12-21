# Device Notes — HiDock P1

Everything you might want to know about the device that isn't part of the wire protocol itself.

## Hardware

- USB Vendor ID `0x10D6` — Actions Semiconductor
- USB Product ID `0xB00E`
- USB 2.0 full-speed (12 Mbps) — *not* high-speed, so transfer caps around ~1 MB/s in practice
- 64 GB internal storage (verified on the author's unit; the protocol's reported total can be parsed for any size in the 100 MB – 256 GB range)

The "P1" in the name is the only model this app targets. Other HiDock variants likely speak similar but not identical protocols. If you have one and want to test, open an issue.

## File format

The `.hda` extension is what the official HiDock companion software writes. The content is a standard audio format that depends on the firmware that made the recording, so one device can hold both:

- **Ogg Opus**, mono, about 16 kb/s: recordings from November 2026 on
- **MP3** (MPEG-1 Layer III, 48 kHz, mono, 96 kbps CBR, no ID3 tags): recordings from April to October 2026

Both end with a zero-padded ASCII `HiDockVM` trailer that decoders ignore.

With "Save as .mp3" enabled (the default), this app saves MP3 recordings as they are and converts Opus ones to 64 kb/s MP3 with the bundled ffmpeg. With it disabled you get the original bytes as `.hda`; rename an Opus one to `.opus` to open it elsewhere.

### Why it looked encrypted

Older diagnostic notes (and the original HiDock companion code) called the format "encrypted HDA" or noted it had "high entropy that suggests encryption". Both were wrong. The actual cause was a download-loop bug:

The device frames the download response in 8192-byte chunks, each prefixed with a 12-byte protocol header (`12 34 00 05 00 00 00 59 00 00 1F F4`). Code that stripped this header from only the first chunk left 12 bytes of garbage every 8192 bytes throughout the file. Those embedded bytes destroyed MP3 framing and pushed the file's entropy to ~7.77 / 8 — looking enough like ciphertext to fool entropy-based format detectors.

Fix: split the stream into frames by their length field. See `src/renderer/src/usb/frames.ts`.

## Filename schemes

The device uses one of two formats depending on firmware version:

```
REC_20260429_124411.hda          ← older firmware
2026Apr29-124411-Rec26.hda       ← current firmware (2026-05)
```

Both encode the same fields: year, month, day, HH:MM:SS. The current app handles both via `src/renderer/src/util/filename.ts:fileTimestampKey`.

## Storage layout

Reported by the firmware via `0x00 0x10`:

- Block size: **2048 bytes** (not 512, despite what 512-block heuristics would suggest)
- Used / total reported as block counts, multiply by 2048 for bytes
- ASCII `HIDOCK` magic at offset 16 of the response payload — anchor on this when parsing

For a 64 GB device:
- Total blocks = 33,554,432
- Total bytes = 33,554,432 × 2048 = 68,719,476,736 = 64 GiB exactly

## File-list state-machine quirk

The HiDock's file-list command only returns the full inventory if the
device is in a "fresh" state — meaning we just opened the USB
interface and ran the vendor's full init sequence. Once a session has
been active for a while (file-list issued, storage queried, etc.) the
device drifts into a "warm" state where the response truncates by 9
records. The truncated entries are the most recent recordings —
exactly the ones a user typically wants to see.

This app handles it by:

1. Running the vendor's full 7-command init right after `claimInterface`
   (see `runInitSequence` in `src/renderer/src/usb/commands.ts`). The
   key step is `device.selectAlternateInterface(0, 0)` — without it
   every init command silently times out.
2. Wiring **List Files** to a renderer reload (`window.location.reload`).
   That triggers auto-reconnect, which re-runs init, which lands in the
   fresh state → reliable full inventory.

The reload takes ~250 ms — barely perceptible — and is the simplest
working solution. Mid-session re-init was tried and rejected by the
device (the post-claim handshake is one-shot per session).

If you ever see fewer recordings than your device's own screen reports,
click List Files (i.e. reload). If the count is still off, unplug for
~5 s and replug. See `docs/PROTOCOL_RE_NOTES.md` for the byte-level
investigation.

## Recording behavior

Observed empirically:

- The device records continuously when in record mode (no auto-split on silence)
- Files are sealed at the moment recording stops; mid-recording reads aren't possible
- Stopping and restarting recording within ~1 second creates two separate files (no concatenation)
- The device doesn't expose any file-rename or file-delete commands over USB — at least none I've found. To delete recordings, you have to use the device's physical UI.

## MacWhisper / external tool compatibility

Files produced by this app are immediately usable in:

- **MacWhisper** — drop a `.mp3` from the chosen folder onto the dock icon
- **Audacity** — File → Import → Audio
- **VLC** — open directly
- **ffprobe** — verifies as `mp3, 48000 Hz, mono`, at 96 kb/s (original MP3) or 64 kb/s (converted from Opus)

If MacWhisper rejects the file, it's almost certainly a download-loop bug — verify with `ffprobe` that the duration is non-zero and the bitrate is sane. A file with 12-byte garbage every 8192 bytes will sometimes still play in VLC (which is forgiving) but show as ~0:00 duration in MacWhisper.

## Rescuing files damaged by older code

If you have `.hda` files from before the per-chunk header fix, you can rescue them with this Python script:

```python
import sys
from pathlib import Path

CHUNK = 8192
HEADER = bytes([0x12, 0x34, 0x00, 0x05])
HEADER_LEN = 12

def rescue(path: Path) -> None:
    data = path.read_bytes()
    out = bytearray()
    pos = 0
    while pos < len(data):
        # Each 8192-byte block in the broken file starts with the 12-byte
        # header that should have been stripped.
        block = data[pos:pos + CHUNK]
        if block.startswith(HEADER):
            out.extend(block[HEADER_LEN:])
        else:
            out.extend(block)
        pos += CHUNK
    fixed = path.with_suffix('.mp3')
    fixed.write_bytes(bytes(out))
    print(f"{path.name} → {fixed.name} ({len(out)} bytes)")

for arg in sys.argv[1:]:
    rescue(Path(arg))
```

Usage: `python3 rescue.py *.hda`

This is a one-shot tool, not part of the app. If you're using a current build of HiDock Local, your downloads are already correct and you don't need this.
