import { startTestPhoneDisplay } from "../../../server/native-display-test-support"
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs"
import { join } from "node:path"
import { expect, it } from "vitest"
import { CLARA_DIR, SHARED_DIR } from "../core/paths"
import { domainObservations, domainQueryAsync, domainTransport } from "../core/domain-client"
import { chatStore } from "../chat/file-store"
import { fixtureSession } from "../chat/file-test-support"
import { enableTestCoreEffects, restartTestCoreOwner } from "../../../server/test-core-owner"

it("hands later phone observations through the actual surviving host after an earlier unrelated query", async () => {
	const phone = await startTestPhoneDisplay({ online: true, availability: "quiet" })
	try {
		await enableTestCoreEffects(CLARA_DIR)
		mkdirSync(SHARED_DIR, { recursive: true })
		fixtureSession(chatStore(), "phone-source-public")
		await domainQueryAsync({ domain: "tool-registry", op: "definitions" })
		const root = domainObservations().source
		expect(root).toMatchObject({ path: CLARA_DIR })
		expect(root).not.toHaveProperty("shared")
		const request = {
			domain: "display-application",
			op: "perform",
			name: "display_attention",
			args: { chat_id: "phone-source-public" },
		}
		const first = await domainQueryAsync(request)
		expect(first.error).toBeUndefined()
		expect(first.result).toMatchObject({ online: true })
		expect(domainObservations().source).toMatchObject({
			...(root as object),
			shared: { path: SHARED_DIR },
			phoneLink: true,
		})
		const link = join(SHARED_DIR, "phone-display-link.json")
		for (const target of [SHARED_DIR, link]) {
			const held = target + ".held"
			renameSync(target, held)
			if (target === SHARED_DIR) mkdirSync(target)
			try {
				const { before, after } = await restartTestCoreOwner()
				expect(after).not.toBe(before)
				// No explicit source supplied: the replacement must restore the
				// actual long-lived host's latest opaque observations.
				const failed = await domainTransport.async<Record<string, unknown>>(request)
				expect(failed).toMatchObject({ storage: true, retryable: true })
				expect(failed.next).not.toHaveProperty("stage", "display-link")
				expect(existsSync(link)).toBe(false)
				expect(
					await domainQueryAsync({ domain: "tool-registry", op: "registered", name: "display_status" }),
				).toMatchObject({ result: true })
			} finally {
				if (target === SHARED_DIR) rmSync(target, { recursive: true })
				renameSync(held, target)
			}
			const recovered = await domainQueryAsync(request)
			expect(recovered.error).toBeUndefined()
			expect(recovered.result).toMatchObject({ online: true })
		}
	} finally {
		await phone.close()
	}
})
