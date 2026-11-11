import { expect, it, vi } from "vitest"
import { restartTestCoreOwner } from "../../../server/test-core-owner"
import { domainTransport } from "../core/domain-client"
import { GoTransportError } from "../core/go-engine"
import { getIdentity, readIdentity } from "../core/identity-test-support"
import { callTestTool as callBuiltinTool } from "./native-tool-test-support"
import { magiTestModel } from "./magi-test-support"
import { loadDeviceSettings } from "../core/settings"
import { settingsMutation } from "../core/settings-engine"

const model = vi.hoisted(() => ({
	review: vi.fn(() => Promise.resolve("=== MAGI VERDICT ===\nCONSENSUS: approve\nTALLY: 3/3\n=== END VERDICT ===")),
}))

it("retains an approved identity edit across a lost completion reply and actual Core loss", async () => {
	const provider = await magiTestModel(model.review)
	await settingsMutation("save-device", { value: { ...loadDeviceSettings(), ...provider.settings } })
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
}, 20000)
