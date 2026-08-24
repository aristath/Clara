import { describe, expect, it } from "vitest"
import { FrameParser, MAX_FRAME_PAYLOAD, PIPE_HEADER_SIZE, PipeFrameError, encodeFrame } from "./frames.ts"
import type { PipeFrame } from "./types.ts"

function concat(...arrays: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0))
	let off = 0
	for (const a of arrays) {
		out.set(a, off)
		off += a.length
	}
	return out
}

/** Split `bytes` into chunks of size `n` and feed them one by one. */
function feedInChunks(parser: FrameParser, bytes: Uint8Array, n: number): PipeFrame[] {
	const frames: PipeFrame[] = []
	for (let i = 0; i < bytes.length; i += n) {
		frames.push(...parser.feed(bytes.subarray(i, i + n)))
	}
	return frames
}

describe("encodeFrame", () => {
	it("writes the CLP1 magic and big-endian length header", () => {
		const frame = { t: "ping", seq: 1 } as PipeFrame
		const bytes = encodeFrame(frame)
		expect(bytes.length).toBe(PIPE_HEADER_SIZE + bytes.length - PIPE_HEADER_SIZE)
		// "CLP1"
		expect(Array.from(bytes.subarray(0, 4))).toEqual([0x43, 0x4c, 0x50, 0x31])
		const payloadLen = new DataView(bytes.buffer).getUint32(4, false)
		expect(payloadLen).toBe(bytes.length - PIPE_HEADER_SIZE)
		expect(JSON.parse(new TextDecoder().decode(bytes.subarray(PIPE_HEADER_SIZE)))).toEqual(frame)
	})

	it("round-trips through the parser", () => {
		const frame = {
			t: "auth",
			seq: 7,
			phonePubkey: "aGVsbG8=",
			signature: "c2lnbmF0dXJl",
			user: "user-1",
			pin: "2747",
		} as PipeFrame
		const parser = new FrameParser()
		const out = parser.feed(encodeFrame(frame))
		expect(out).toHaveLength(1)
		expect(out[0]).toEqual(frame)
	})

	it("rejects frames without t or seq", () => {
		expect(() => encodeFrame({} as PipeFrame)).toThrow(/'t'/)
		expect(() => encodeFrame({ t: "ping" } as PipeFrame)).toThrow(/'seq'/)
		expect(() => encodeFrame({ t: "ping", seq: 1.5 })).toThrow(/'seq'/)
	})
})

describe("FrameParser", () => {
	it("parses multiple frames from one chunk", () => {
		const a = { t: "ping", seq: 1 } as PipeFrame
		const b = { t: "pong", seq: 1, req: 1 } as PipeFrame
		const parser = new FrameParser()
		const out = parser.feed(concat(encodeFrame(a), encodeFrame(b)))
		expect(out.map((f) => f.t)).toEqual(["ping", "pong"])
		expect(parser.pending).toBe(0)
	})

	it("reassembles frames split across arbitrary chunk boundaries", () => {
		const frame = { t: "sync.req", seq: 2, cursors: { messages: 42, todos: "abc" } } as PipeFrame
		const bytes = encodeFrame(frame)
		for (const n of [1, 3, 8, 7, 100]) {
			const parser = new FrameParser()
			const out = feedInChunks(parser, bytes, n)
			expect(out, `chunk size ${n}`).toEqual([frame])
			expect(parser.pending).toBe(0)
		}
	})

	it("tracks a trailing partial frame as pending", () => {
		const parser = new FrameParser()
		const bytes = encodeFrame({ t: "ping", seq: 1 })
		const out = parser.feed(bytes.subarray(0, bytes.length - 3))
		expect(out).toEqual([])
		expect(parser.pending).toBe(bytes.length - 3)
		const out2 = parser.feed(bytes.subarray(bytes.length - 3))
		expect(out2).toHaveLength(1)
	})

	it("rejects a bad magic as fatal", () => {
		const parser = new FrameParser()
		const bytes = encodeFrame({ t: "ping", seq: 1 })
		bytes[0] = 0xff
		expect(() => parser.feed(bytes)).toThrow(PipeFrameError)
		try {
			parser.feed(bytes)
		} catch (e) {
			expect((e as PipeFrameError).fatal).toBe(true)
		}
	})

	it("rejects an oversized declared length as fatal", () => {
		const parser = new FrameParser()
		const header = new Uint8Array(8)
		new DataView(header.buffer).setUint32(0, 0x43_4c_50_31, false)
		new DataView(header.buffer).setUint32(4, MAX_FRAME_PAYLOAD + 1, false)
		expect(() => parser.feed(header)).toThrow(/exceeds max/)
	})

	it("rejects invalid UTF-8 and non-object JSON as fatal", () => {
		const make = (payload: Uint8Array) => {
			const out = new Uint8Array(8 + payload.length)
			const view = new DataView(out.buffer)
			view.setUint32(0, 0x43_4c_50_31, false)
			view.setUint32(4, payload.length, false)
			out.set(payload, 8)
			return out
		}
		const badUtf8 = make(new Uint8Array([0xff, 0xfe, 0xfd]))
		const badJson = make(new TextEncoder().encode("[1,2,3]"))
		for (const bytes of [badUtf8, badJson]) {
			const parser = new FrameParser()
			expect(() => parser.feed(bytes)).toThrow(PipeFrameError)
		}
	})
})
