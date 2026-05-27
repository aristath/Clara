import { Readable } from "node:stream"
import { describe, expect, it } from "vitest"
import {
	cacheIncomingBodyWithLimit,
	DEFAULT_BODY_SIZE_LIMIT_BYTES,
	PayloadTooLargeError,
} from "./body-limit"

describe("body size limits", () => {
	it("uses a fixed 50MB limit", () => {
		expect(DEFAULT_BODY_SIZE_LIMIT_BYTES).toBe(50 * 1024 * 1024)
	})

	it("caches request bodies for the Hono adapter fast path", async () => {
		const incoming = Readable.from([Buffer.from("hello"), Buffer.from(" world")]) as Readable & { rawBody?: Buffer }
		await cacheIncomingBodyWithLimit(incoming, 20)
		expect(incoming.rawBody?.toString("utf8")).toBe("hello world")
	})

	it("rejects bodies above the configured limit", async () => {
		const incoming = Readable.from([Buffer.from("hello"), Buffer.from(" world")]) as Readable & { rawBody?: Buffer }
		await expect(cacheIncomingBodyWithLimit(incoming, 5)).rejects.toBeInstanceOf(PayloadTooLargeError)
	})
})
