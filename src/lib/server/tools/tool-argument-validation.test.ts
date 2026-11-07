import { describe, expect, it } from "vitest"
import { testTool } from "./native-tool-test-support"

describe("tool argument validation", () => {
	it("rejects non-string image paths before reading files", async () => {
		await expect(testTool("attach_image").execute({ path: { local: "/tmp/a.png" } })).rejects.toThrow()
	})
})
