// Timeout-safe reads from the device's bulk IN endpoint.
//
// WebUSB has no way to cancel a transferIn. A read that "times out" in our
// code is still queued in the USB stack and will swallow the next bytes the
// device sends. Issuing a fresh transferIn after a timeout therefore loses
// data: listing files used to leave a 16384-byte read behind, and the next
// download silently lost its first 16 KB to it. So a timed-out read is kept
// and handed to the next caller instead.

const pendingReads = new WeakMap<USBDevice, Promise<USBInTransferResult>>();

/**
 * Read the next transfer, or null if nothing arrives within `timeoutMs`.
 * An empty array means the device sent a zero-length packet. `size` is only a
 * hint: a read left over from an earlier timeout keeps its original size.
 * Throws if the transfer fails.
 */
export async function readIn(
  device: USBDevice,
  endpoint: number,
  size: number,
  timeoutMs: number
): Promise<Uint8Array | null> {
  const transfer = pendingReads.get(device) ?? device.transferIn(endpoint, size);
  pendingReads.set(device, transfer);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });

  let result: USBInTransferResult | null;
  try {
    result = await Promise.race([transfer, timeout]);
  } catch (err) {
    pendingReads.delete(device);
    throw err;
  } finally {
    clearTimeout(timer);
  }
  if (!result) return null;

  pendingReads.delete(device);
  // A stalled endpoint keeps answering at once, with no data.
  if (result.status !== 'ok') throw new Error(`USB transfer failed: ${result.status}`);
  const { data } = result;
  return data
    ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice()
    : new Uint8Array(0);
}
