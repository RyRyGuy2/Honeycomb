import { createHash } from "node:crypto";

/**
 * A small RFC 6455 server-side codec: text frames, fragmentation, control frames
 * and the close handshake. The phone uses the browser's own WebSocket API, so the
 * gateway has to speak the real protocol; it deliberately supports no extensions.
 */

const ACCEPT_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_MESSAGE_BYTES = 256 * 1024;

export function acceptKey(clientKey: string) {
  return createHash("sha1").update(clientKey + ACCEPT_GUID).digest("base64");
}

export type DecodedFrame =
  | { type: "text"; text: string }
  | { type: "ping"; payload: Buffer }
  | { type: "pong"; payload: Buffer }
  | { type: "close"; code: number; reason: string };

/** Builds one unmasked server frame. */
export function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = length;
  } else if (length < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

export function encodeText(text: string) {
  return encodeFrame(0x1, Buffer.from(text, "utf8"));
}

export function encodeClose(code = 1000, reason = "") {
  const text = Buffer.from(reason, "utf8").subarray(0, 120);
  const payload = Buffer.alloc(2 + text.length);
  payload.writeUInt16BE(code, 0);
  text.copy(payload, 2);
  return encodeFrame(0x8, payload);
}

export function encodeControl(opcode: 0x9 | 0xa, payload: Buffer = Buffer.alloc(0)) {
  return encodeFrame(opcode, payload.subarray(0, 125));
}

export interface FrameParser {
  push(chunk: Buffer): { frames: DecodedFrame[]; error?: string };
}

/**
 * Incremental parser. Client frames must be masked; a fragmented message is
 * reassembled before it reaches the caller, and control frames may interleave.
 */
export function createFrameParser(options: { maxMessageBytes?: number } = {}): FrameParser {
  const limit = options.maxMessageBytes ?? MAX_MESSAGE_BYTES;
  let buffer: Buffer = Buffer.alloc(0);
  let fragmentOpcode: number | undefined;
  let fragments: Buffer[] = [];
  let fragmentBytes = 0;

  return {
    push(chunk) {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      const frames: DecodedFrame[] = [];
      for (;;) {
        if (buffer.length < 2) break;
        const first = buffer[0]!;
        const second = buffer[1]!;
        const fin = (first & 0x80) !== 0;
        const opcode = first & 0x0f;
        const masked = (second & 0x80) !== 0;
        let length = second & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (buffer.length < 4) break;
          length = buffer.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (buffer.length < 10) break;
          const big = buffer.readBigUInt64BE(2);
          if (big > BigInt(limit)) return { frames, error: "A remote message was too large." };
          length = Number(big);
          offset = 10;
        }
        if (!masked) return { frames, error: "A remote frame was not masked." };
        if (length > limit) return { frames, error: "A remote message was too large." };
        if (buffer.length < offset + 4 + length) break;
        const mask = buffer.subarray(offset, offset + 4);
        offset += 4;
        const payload = Buffer.allocUnsafe(length);
        for (let index = 0; index < length; index++) payload[index] = buffer[offset + index]! ^ mask[index % 4]!;
        buffer = buffer.subarray(offset + length);

        if (opcode === 0x9) { frames.push({ type: "ping", payload }); continue; }
        if (opcode === 0xa) { frames.push({ type: "pong", payload }); continue; }
        if (opcode === 0x8) {
          const code = length >= 2 ? payload.readUInt16BE(0) : 1005;
          frames.push({ type: "close", code, reason: payload.subarray(2).toString("utf8") });
          continue;
        }
        if (opcode === 0x0) {
          if (fragmentOpcode === undefined) return { frames, error: "A remote frame continued nothing." };
          fragments.push(payload);
          fragmentBytes += payload.length;
          if (fragmentBytes > limit) return { frames, error: "A remote message was too large." };
          if (!fin) continue;
          const complete = Buffer.concat(fragments);
          fragmentOpcode = undefined;
          fragments = [];
          fragmentBytes = 0;
          frames.push({ type: "text", text: complete.toString("utf8") });
          continue;
        }
        if (opcode !== 0x1) return { frames, error: "A remote frame used an unsupported opcode." };
        if (!fin) {
          fragmentOpcode = opcode;
          fragments = [payload];
          fragmentBytes = payload.length;
          continue;
        }
        frames.push({ type: "text", text: payload.toString("utf8") });
      }
      return { frames };
    },
  };
}

/** Validates the upgrade request's headers before the socket is handed over. */
export function isWebSocketUpgrade(headers: Record<string, string | string[] | undefined>) {
  const upgrade = headers.upgrade;
  const connection = headers.connection;
  const key = headers["sec-websocket-key"];
  if (typeof upgrade !== "string" || upgrade.toLowerCase() !== "websocket") return false;
  if (typeof connection !== "string" || !connection.toLowerCase().split(/\s*,\s*/).includes("upgrade")) return false;
  if (typeof key !== "string") return false;
  const decoded = Buffer.from(key, "base64").length;
  return decoded === 16;
}
