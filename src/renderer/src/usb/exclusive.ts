// The device has one IN stream for all responses, so two overlapping commands
// would take each other's bytes. Operations on a device run one after another.

const lastOperation = new WeakMap<USBDevice, Promise<unknown>>();

/** Run `operation` once every earlier operation on `device` has finished. */
export function exclusive<T>(device: USBDevice, operation: () => Promise<T>): Promise<T> {
  const result = (lastOperation.get(device) ?? Promise.resolve()).then(operation);
  lastOperation.set(
    device,
    result.catch(() => {})
  );
  return result;
}
