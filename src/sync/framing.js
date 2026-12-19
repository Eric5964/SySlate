'use strict';
// Length-prefixed frame codec: 4-byte big-endian payload length + UTF-8 JSON.
// This is the reference implementation mirrored by ios/SySlate/SyncBridge.swift.
// It is pure JS so the framing tests run under node:test without native code.

const MAX_FRAME_BYTES = 4 * 1024 * 1024;

class FrameError extends Error {
    constructor(code, message) {
        super(message || code);
        this.name = 'FrameError';
        this.code = code;
    }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

function encodeFrame(value) {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    const payload = encoder.encode(text);
    if (payload.length === 0) throw new FrameError('EMPTY_FRAME', 'frame payload is empty');
    if (payload.length > MAX_FRAME_BYTES) throw new FrameError('FRAME_TOO_LARGE', `frame is ${payload.length} bytes`);
    const out = new Uint8Array(4 + payload.length);
    out[0] = (payload.length >>> 24) & 0xff;
    out[1] = (payload.length >>> 16) & 0xff;
    out[2] = (payload.length >>> 8) & 0xff;
    out[3] = payload.length & 0xff;
    out.set(payload, 4);
    return out;
}

class FrameDecoder {
    constructor(maxFrameBytes = MAX_FRAME_BYTES) {
        this.maxFrameBytes = maxFrameBytes;
        this.buf = new Uint8Array(0);
    }

    get bufferedBytes() {
        return this.buf.length;
    }

    push(chunk) {
        if (chunk && chunk.length) {
            const merged = new Uint8Array(this.buf.length + chunk.length);
            merged.set(this.buf, 0);
            merged.set(chunk, this.buf.length);
            this.buf = merged;
        }
        const frames = [];
        for (;;) {
            if (this.buf.length < 4) break;
            const len = ((this.buf[0] << 24) | (this.buf[1] << 16) | (this.buf[2] << 8) | this.buf[3]) >>> 0;
            if (len === 0) {
                this.buf = new Uint8Array(0);
                throw new FrameError('EMPTY_FRAME', 'received a zero-length frame');
            }
            if (len > this.maxFrameBytes) {
                this.buf = new Uint8Array(0);
                throw new FrameError('FRAME_TOO_LARGE', `received a ${len}-byte frame`);
            }
            if (this.buf.length < 4 + len) break;
            const payload = this.buf.subarray(4, 4 + len);
            let value;
            try {
                value = JSON.parse(decoder.decode(payload));
            } catch (e) {
                this.buf = this.buf.slice(4 + len);
                throw new FrameError('BAD_JSON', e?.message || 'invalid JSON frame');
            }
            frames.push(value);
            this.buf = this.buf.slice(4 + len);
        }
        return frames;
    }

    reset() {
        this.buf = new Uint8Array(0);
    }
}

module.exports = { MAX_FRAME_BYTES, FrameError, encodeFrame, FrameDecoder };
