/**
 * Pipe frame codec (SPEC §3).
 *
 * Frame = 8-byte header + JSON payload (UTF-8).
 *   header: bytes 0-3 magic "CLP1" (0x43 0x4C 0x50 0x31), bytes 4-7 big-endian uint32 payload length.
 * The version is carried in the magic: an incompatible protocol becomes "CLP2" and both ends
 * reject it at the magic check.
 */

import type { PipeFrame } from "./types.ts"

export const PIPE_MAGIC = 0x43_4c_50_31 // "CLP1"
export const PIPE_HEADER_SIZE = 8
export const MAX_FRAME_PAYLOAD = 16 * 1024 * 1024 // 16 MiB hard cap

export class PipeFrameError extends Error {
	readonly fatal: boolean

	constructor(message: string, fatal = false) {
		super(message)
		this.name = "PipeFrameError"
		this.fatal = fatal
	}
}

const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true })

/** Encode a frame object into header + payload bytes. The caller sets `t` and `seq`. */
export function encodeFrame(frame: PipeFrame): Uint8Array {
	if (typeof frame.t !== "string" || frame.t.length === 0) throw new PipeFrameError("frame missing 't'")
	if (typeof frame.seq !== "number" || !Number.isSafeInteger(frame.seq)) {
		throw new PipeFrameError("frame missing valid 'seq'")
	}
	const payload = encoder.encode(JSON.stringify(frame))
	if (payload.length > MAX_FRAME_PAYLOAD) {
		throw new PipeFrameError(`frame payload ${payload.length} exceeds max ${MAX_FRAME_PAYLOAD}`)
	}
	const out = new Uint8Array(PIPE_HEADER_SIZE + payload.length)
	const view = new DataView(out.buffer)
	view.setUint32(0, PIPE_MAGIC, false)
	view.setUint32(4, payload.length, false)
	out.set(payload, PIPE_HEADER_SIZE)
	return out
}

/**
 * Incremental frame parser. Feed arbitrary byte chunks from the socket; complete
 * frames come out of `feed()`. A corrupted frame raises `PipeFrameError` with
 * `fatal: true` — the connection must be dropped (we cannot resynchronize a stream).
 */
export class FrameParser {
	private buf = new Uint8Array(0)

	/** Feed raw bytes; returns zero or more complete frames. */
	feed(chunk: Uint8Array): PipeFrame[] {
		const merged = new Uint8Array(this.buf.length + chunk.length)
		merged.set(this.buf, 0)
		merged.set(chunk, this.buf.length)
		this.buf = merged

		const frames: PipeFrame[] = []
		for (;;) {
			if (this.buf.length < PIPE_HEADER_SIZE) break
			const view = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength)
			const magic = view.getUint32(0, false)
			if (magic !== PIPE_MAGIC) {
				throw new PipeFrameError(`bad magic 0x${magic.toString(16)}`, true)
			}
			const length = view.getUint32(4, false)
			if (length > MAX_FRAME_PAYLOAD) {
				throw new PipeFrameError(`frame length ${length} exceeds max ${MAX_FRAME_PAYLOAD}`, true)
			}
			if (this.buf.length < PIPE_HEADER_SIZE + length) break // wait for more bytes
			const payloadBytes = this.buf.subarray(PIPE_HEADER_SIZE, PIPE_HEADER_SIZE + length)
			this.buf = this.buf.subarray(PIPE_HEADER_SIZE + length)
			frames.push(decodePayload(payloadBytes))
		}
		return frames
	}

	/** Bytes still buffered (partial frame); 0 when idle. */
	get pending(): number {
		return this.buf.length
	}
}

function decodePayload(payload: Uint8Array): PipeFrame {
	let text: string
	try {
		text = decoder.decode(payload)
	} catch {
		throw new PipeFrameError("payload is not valid UTF-8", true)
	}
	let frame: unknown
	try {
		frame = JSON.parse(text)
	} catch {
		throw new PipeFrameError("payload is not valid JSON", true)
	}
	if (typeof frame !== "object" || frame === null || Array.isArray(frame)) {
		throw new PipeFrameError("payload is not a JSON object", true)
	}
	const obj = frame as Record<string, unknown>
	if (typeof obj.t !== "string" || obj.t.length === 0) {
		throw new PipeFrameError("frame missing 't'", true)
	}
	if (typeof obj.seq !== "number" || !Number.isSafeInteger(obj.seq)) {
		throw new PipeFrameError("frame missing valid 'seq'", true)
	}
	// SAFETY: t (string) and seq (safe integer) are the only structural invariants a
	// PipeFrame requires; per-verb payload validation is the connection layer's job.
	return obj as unknown as PipeFrame
}
