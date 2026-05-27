import { Readable } from "node:stream"
import { describe, expect, it } from "vitest"
import {
	bodySizeLimitFromEnv,
	cacheIncomingBodyWithLimit,
	DEFAULT_BODY_SIZE_LIMIT_BYTES,
	PayloadTooLargeError,
} from "./body-limit"

describe("body size limits", () => {
	it("keeps the previous 50M default", () => {
		expect(bodySizeLimitFromEnv(undefined)).toBe(DEFAULT_BODY_SIZE_LIMIT_BYTES)
	})

	it("parses byte units", () => {
		expect(bodySizeLimitFromEnv("512")).toBe(512)
		expect(bodySizeLimitFromEnv("2K")).toBe(2 * 1024)
		expect(bodySizeLimitFromEnv("1.5M")).toBe(1.5 * 1024 * 1024)
		expect(bodySizeLimitFromEnv("1G")).toBe(1024 * 1024 * 1024)
		expect(bodySizeLimitFromEnv("Infinity")).toBe(Number.POSITIVE_INFINITY)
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
