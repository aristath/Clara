import { describe, expect, it } from "vitest"
import { PIPE_RPC_METHODS, PIPE_WRITE_OPS } from "./types"

describe("pipe operation surface", () => {
	it("does not expose the retired Telegram integration", () => {
		expect(PIPE_WRITE_OPS.some((operation) => operation.startsWith("telegram."))).toBe(false)
		expect(PIPE_RPC_METHODS.some((method) => method.startsWith("telegram."))).toBe(false)
	})
})
