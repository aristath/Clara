import { describe, it, expect } from "vitest"
import { createAppDb } from "./app-db"

describe("createAppDb", () => {
	it("stores global app settings as JSON", () => {
		const handle = createAppDb(":memory:")

		handle.setAppSetting("activity", { maxConcurrency: 1 }, 1000)

		expect(handle.getAppSetting("activity")).toEqual({ maxConcurrency: 1 })
		expect(handle.getAppSetting("missing")).toBeNull()
	})
})
