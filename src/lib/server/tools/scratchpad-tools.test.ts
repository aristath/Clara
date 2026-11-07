import { describe, expect, it } from "vitest"
import { testTool as tool } from "./native-tool-test-support"

describe("scratchpad tools", () => {
	it("rejects non-string paths before touching the scratchpad", async () => {
		await expect(tool("scratchpad_read").execute({ path: { bad: true } })).rejects.toThrow()
	})
})
