import { describe, expect, it, vi } from "vitest"

vi.mock("../core/user-db", () => ({ stmts: {} }))

import { sniffMime, readImageDimensions } from "./assets"

describe("sniffMime", () => {
	it("detects AVIF even when the filename or declared type says jpeg", () => {
		const buffer = Buffer.alloc(32)
		buffer.writeUInt32BE(24, 0)
		buffer.write("ftyp", 4)
		buffer.write("avif", 8)

		expect(sniffMime(buffer)).toBe("image/avif")
	})

	it("detects HEIC containers that local browser uploads may declare loosely", () => {
		const buffer = Buffer.alloc(32)
		buffer.writeUInt32BE(24, 0)
		buffer.write("ftyp", 4)
		buffer.write("heic", 8)

		expect(sniffMime(buffer)).toBe("image/heic")
	})
})

describe("WebP dimensions for reference editing", () => {
	it.each(["VP8X", "VP8L", "VP8 "])("reads %s geometry", (kind) => {
		const data = Buffer.alloc(10)
		if (kind === "VP8X") {
			data.writeUIntLE(639, 4, 3)
			data.writeUIntLE(479, 7, 3)
		}
		if (kind === "VP8L") {
			data[0] = 0x2f
			data.writeUInt32LE(639 | (479 << 14), 1)
		}
		if (kind === "VP8 ") {
			data.set([0x9d, 0x01, 0x2a], 3)
			data.writeUInt16LE(640, 6)
			data.writeUInt16LE(480, 8)
		}
		const buffer = Buffer.alloc(30)
		buffer.write("RIFF", 0)
		buffer.writeUInt32LE(22, 4)
		buffer.write("WEBP", 8)
		buffer.write(kind, 12)
		buffer.writeUInt32LE(10, 16)
		data.copy(buffer, 20)
		expect(readImageDimensions(buffer, "image/webp")).toEqual({ width: 640, height: 480 })
		expect(readImageDimensions(buffer.subarray(0, 25), "image/webp")).toEqual({ width: null, height: null })
	})
})
