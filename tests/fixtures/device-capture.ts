// Bytes captured from a HiDock P1 over USB on 2026-12-21.

function bytes(hex: string): Uint8Array {
  return Uint8Array.from(hex.trim().split(/\s+/), (b) => parseInt(b, 16));
}

/** Complete response to GET_SETTINGS (0x000b), request sequence 11. */
export const GET_SETTINGS_RESPONSE = bytes(`
  12 34 00 0b 00 00 00 0b 00 00 00 14
  00 00 00 02 00 00 00 02 00 00 00 02 00 00 00 02 00 00 00 02
`);

/** Header of the first TRANSFER_FILE (0x0005) frame, request sequence 12. */
export const TRANSFER_HEADER = bytes('12 34 00 05 00 00 00 0c 00 00 1f f4');

/**
 * Start of that frame's body: the OpusHead and OpusTags pages. The rest of
 * the body is somebody's recorded audio, so it isn't included.
 */
export const TRANSFER_BODY_START = bytes(`
  4f 67 67 53 00 02 00 00 00 00 00 00 00 00 a7 00 00 00 00 00 00 00 e5 e6 91 fc 01 13
  4f 70 75 73 48 65 61 64 01 01 00 00 80 3e 00 00 00 00 00
  4f 67 67 53 00 00 00 00 00 00 00 00 00 00 a7 00 00 00 01 00 00 00 f8 41 99 c9 01 17
  4f 70 75 73 54 61 67 73 07 00 00 00 65 61 73 6f 6e 66 77 00 00 00 00
`);
