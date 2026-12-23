/** Larger than any real request. The biggest is a 2-million-character document. */
export const MAX_REQUEST = 16_000_000;

/** Refuses a request from the window that could fill memory or the disk. */
export function requireReasonableRequest(request: unknown, limit = MAX_REQUEST) {
  const pending = [request];
  let size = 0;
  while (pending.length) {
    const value = pending.pop();
    size += typeof value === "string" ? value.length : ArrayBuffer.isView(value) || value instanceof ArrayBuffer ? value.byteLength : 1;
    if (size > limit) throw new Error("This is too large for Honeycomb to handle.");
    if (value && typeof value === "object" && !ArrayBuffer.isView(value)) {
      for (const [key, item] of Object.entries(value)) {
        size += key.length;
        pending.push(item);
      }
    }
  }
}
