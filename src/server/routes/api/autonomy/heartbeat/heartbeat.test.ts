import { beforeEach, describe, expect, it, vi } from "vitest"

const heartbeatMocks = vi.hoisted(() => ({
	ensure: vi.fn(),
	read: vi.fn(),
	write: vi.fn(),
}))

vi.mock("$lib/server/autonomy/heartbeat", () => ({
	ensureHeartbeatFile: heartbeatMocks.ensure,
	readHeartbeatFile: heartbeatMocks.read,
	writeHeartbeatFile: heartbeatMocks.write,
	MAX_HEARTBEAT_BYTES: 32 * 1024,
}))

const route = await import("./route")

beforeEach(() => {
	vi.clearAllMocks()
	heartbeatMocks.ensure.mockResolvedValue(undefined)
	heartbeatMocks.read.mockResolvedValue("Check the garden.\n")
	heartbeatMocks.write.mockResolvedValue(undefined)
})

function putRequest(body: unknown): Request {
	return new Request("http://test/api/autonomy/heartbeat", {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	})
}

describe("autonomy heartbeat API", () => {
	it("ensures and returns the editable HEARTBEAT.md file", async () => {
		const response = await route.GET()
		expect(await response.json()).toEqual({
			content: "Check the garden.\n",
			filename: "HEARTBEAT.md",
			maxBytes: 32 * 1024,
		})
		expect(heartbeatMocks.ensure).toHaveBeenCalledOnce()
	})

	it("saves heartbeat instructions", async () => {
		const response = await route.PUT({ request: putRequest({ content: "Notice the weather.\n" }) } as never)
		expect(await response.json()).toEqual({ ok: true })
		expect(heartbeatMocks.write).toHaveBeenCalledWith("Notice the weather.\n")
	})

	it("rejects invalid or oversized content", async () => {
		await expect(route.PUT({ request: putRequest({ content: 7 }) } as never)).rejects.toMatchObject({ status: 400 })
		await expect(
			route.PUT({ request: putRequest({ content: "x".repeat(32 * 1024 + 1) }) } as never),
		).rejects.toMatchObject({ status: 400 })
		expect(heartbeatMocks.write).not.toHaveBeenCalled()
	})

	it("does not misreport storage failures as client errors", async () => {
		heartbeatMocks.write.mockRejectedValueOnce(new Error("disk unavailable"))
		await expect(route.PUT({ request: putRequest({ content: "Check the garden.\n" }) } as never)).rejects.toThrow(
			"disk unavailable",
		)
	})
})
