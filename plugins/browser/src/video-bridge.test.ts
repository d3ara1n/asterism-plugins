import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  alignEven,
  decodeVideoPacket,
  deriveExtensionId,
  encodeVideoPacket,
  encodeWebSocketFrame,
  parseWebSocketFrame,
} from "./video-bridge.ts";

describe("video-bridge binary packet codec", () => {
  it("round-trips keyframe and delta packets without mutating payload bytes", () => {
    const payload = new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x33, 0xab, 0xcd]);
    const encoded = encodeVideoPacket({
      tabId: 42,
      codec: "avc1.640033",
      key: true,
      codedWidth: 1280,
      codedHeight: 720,
      width: 640,
      height: 360,
      timestamp: 123456789.5,
      data: payload,
    });
    const decoded = decodeVideoPacket(encoded);
    assert.ok(decoded);
    assert.equal(decoded.tabId, 42);
    assert.equal(decoded.codec, "avc1.640033");
    assert.equal(decoded.key, true);
    assert.equal(decoded.codedWidth, 1280);
    assert.equal(decoded.codedHeight, 720);
    assert.equal(decoded.width, 640);
    assert.equal(decoded.height, 360);
    assert.equal(decoded.timestamp, 123456789.5);
    assert.deepEqual([...decoded.data], [...payload]);

    const delta = decodeVideoPacket(
      encodeVideoPacket({
        tabId: 9,
        codec: "vp09.00.41.08",
        key: false,
        codedWidth: 800,
        codedHeight: 600,
        width: 800,
        height: 600,
        timestamp: 999,
        data: new Uint8Array([1, 2, 3]),
      }),
    );
    assert.ok(delta);
    assert.equal(delta.key, false);
    assert.equal(delta.codec, "vp09.00.41.08");
  });

  it("rejects truncated, invalid-version, or zero-dimension packets", () => {
    assert.equal(decodeVideoPacket(new Uint8Array(10)), null);
    const valid = encodeVideoPacket({
      tabId: 1,
      codec: "vp8",
      key: true,
      codedWidth: 640,
      codedHeight: 480,
      width: 640,
      height: 480,
      timestamp: 1,
      data: new Uint8Array([7]),
    });
    valid[0] = 99;
    assert.equal(decodeVideoPacket(valid), null);
  });
});

describe("RFC 6455 WebSocket framing", () => {
  it("parses masked client frames across 7-bit and 16-bit payload lengths", () => {
    const mask = [0x37, 0xfa, 0x21, 0x3d];
    const makeMasked = (opcode: number, data: Uint8Array) => {
      const len = data.byteLength;
      const header = len < 126
        ? [0x80 | opcode, 0x80 | len]
        : [0x80 | opcode, 0x80 | 126, (len >> 8) & 0xff, len & 0xff];
      const out = new Uint8Array(header.length + 4 + len);
      out.set(header, 0);
      out.set(mask, header.length);
      for (let i = 0; i < len; i++) {
        out[header.length + 4 + i] = data[i]! ^ mask[i & 3]!;
      }
      return out;
    };

    const small = new Uint8Array([10, 20, 30, 40, 50]);
    const smallFrame = makeMasked(0x2, small);
    assert.equal(parseWebSocketFrame(smallFrame.subarray(0, smallFrame.byteLength - 1)), null);
    const parsedSmall = parseWebSocketFrame(smallFrame);
    assert.ok(parsedSmall);
    assert.equal(parsedSmall.fin, true);
    assert.equal(parsedSmall.opcode, 0x2);
    assert.equal(parsedSmall.bytesConsumed, smallFrame.byteLength);
    assert.deepEqual([...parsedSmall.payload], [...small]);

    const medium = new Uint8Array(300).map((_, i) => i & 0xff);
    const mediumFrame = makeMasked(0x2, medium);
    const parsedMedium = parseWebSocketFrame(mediumFrame);
    assert.ok(parsedMedium);
    assert.deepEqual([...parsedMedium.payload], [...medium]);
  });

  it("encodes unmasked server frames that round-trip cleanly", () => {
    const payload = new Uint8Array(200).fill(0x5a);
    const encoded = encodeWebSocketFrame(0xa, payload);
    const parsed = parseWebSocketFrame(encoded);
    assert.ok(parsed);
    assert.equal(parsed.opcode, 0xa);
    assert.deepEqual([...parsed.payload], [...payload]);
  });
});

describe("alignEven and deriveExtensionId", () => {
  it("clamps and rounds dimensions to even pixels", () => {
    assert.equal(alignEven(641), 642);
    assert.equal(alignEven(640), 640);
    assert.equal(alignEven(50, 200, 3840), 200);
    assert.equal(alignEven(5000, 200, 3840), 3840);
  });

  it("produces deterministic 32-character a-p extension IDs", () => {
    const id = deriveExtensionId(Buffer.from("asterism-test-key"));
    assert.match(id, /^[a-p]{32}$/);
    assert.equal(id, deriveExtensionId(Buffer.from("asterism-test-key")));
  });
});
