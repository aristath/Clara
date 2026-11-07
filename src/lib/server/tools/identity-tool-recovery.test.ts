import { expect, it, vi } from "vitest"
import { restartTestCoreOwner } from "../../../server/test-core-owner"
import { domainTransport } from "../core/domain-client"
import { GoTransportError } from "../core/go-engine"
import { getIdentity, readIdentity } from "../core/identity"
import { callTestTool as callBuiltinTool } from "./native-tool-test-support"

const model = vi.hoisted(() => ({ review: vi.fn(() => Promise.resolve("CONSENSUS: approve")) }))
vi.mock("../chat/context", () => ({ runSubAgent: model.review }))

it("retains an approved identity edit across a lost completion reply and actual Core loss", async () => {
	const original = domainTransport.async
	let lost = false
	vi.spyOn(domainTransport, "async").mockImplementation(async (request, signal) => {
		const reply = await original<Record<string, unknown>>(request, signal)
		if (
			!lost &&
			request.domain === "execution-host" &&
			request.command === "invoke" &&
			typeof reply.result === "string" &&
			reply.result.includes("approved") &&
			!reply.next &&
			!reply.error
		) {
			lost = true
			await restartTestCoreOwner()
			throw new GoTransportError("Accepted identity completion reply lost")
		}
		return reply
	})
	try {
		const result = await callBuiltinTool(
			"propose_identity_edit",
			{ key: "soul", content: "A retained approved identity.", rationale: "Clearer wording." },
			{ agentAvailable: true },
		)
		expect(lost).toBe(true)
		expect(result).toEqual(expect.stringContaining("approved"))
		expect(model.review).toHaveBeenCalledOnce()
		expect(getIdentity("soul")).toBe("A retained approved identity.")
		expect(readIdentity("soul")?.version).toBe(1)
	} finally {
		vi.restoreAllMocks()
	}
})
