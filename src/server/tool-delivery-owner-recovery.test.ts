import { afterEach, expect, it } from "vitest"
import { createHash } from "node:crypto"
import { existsSync, renameSync } from "node:fs"
import { join } from "node:path"
import { imagePartFromAsset } from "../../apps/clara-ui/src/browser/index.js"
import { saveAssetBuffer } from "../lib/server/chat/assets"
import { chatStore } from "../lib/server/chat/file-store"
import { fixtureSession, fixtureMessage } from "../lib/server/chat/file-test-support"
import { runWithUserContext, userDataDir } from "../lib/server/core/users"
import { getToolJobStore } from "../lib/server/tools/jobs/runtime-store"
import { domainObservations, domainTransport } from "../lib/server/core/domain-client"
import { GoTransportError } from "../lib/server/core/go-engine"
import { CLARA_DIR } from "../lib/server/core/paths"
import { enableTestCoreEffects, interceptTestCoreEffect, restartTestCoreOwner } from "./test-core-owner"

afterEach(() => interceptTestCoreEffect())

it.each(["prepared", "saved"])(
	"repairs native result delivery after actual Core loss with its %s receipt retained",
	async (stage) => {
		const user = `delivery-owner-loss-${stage}`
		await runWithUserContext(user, async () => {
			const files = chatStore()
			fixtureSession(files, "chat", "Delivery recovery")
			const messageId = fixtureMessage(files, "chat", "assistant", "Original reply", 1000)
			const jobs = getToolJobStore()
			const input = {
				name: "fixture",
				callId: "accepted-once",
				args: { once: true },
				owner: { userId: user, sessionId: "chat", messageId, runId: "origin", workspace: CLARA_DIR },
				resources: [],
				dependencies: [],
			}
			await enableTestCoreEffects(CLARA_DIR)
			const asset = await saveAssetBuffer(Buffer.from("Accepted image bytes"), {
				id: "retained-image",
				filename: "image.png",
				mimeType: "image/png",
				source: "tool",
			})
			const job = jobs.create(input)
			jobs.finish(job.id, "succeeded", {
				ok: true,
				text: "Accepted exactly once α😀",
				attachments: [{ assetId: asset.id }],
			})
			await domainTransport.async({ domain: "_test-http", method: "GET", path: "/api/sessions/chat", user })
			let reached!: () => void, release!: () => void
			const retained = new Promise<void>((resolve) => {
				reached = resolve
			})
			const gate = new Promise<void>((resolve) => {
				release = resolve
			})
			let captured: Record<string, unknown> | undefined
			let repairAttempts = 0
			interceptTestCoreEffect(async (request) => {
				const pending = (request.args as { pending?: Record<string, unknown> } | undefined)?.pending
				if (
					request.action !== "domainObservations" ||
					pending?.domain !== "tool-delivery" ||
					pending.user !== user
				)
					return
				if (captured) {
					if (stage === "prepared" && pending.saved === undefined) repairAttempts++
					return
				}
				if ((pending.saved !== undefined) !== (stage === "saved")) return
				captured = structuredClone(pending)
				reached()
				await gate
			})
			const callId = `tool-delivery:${createHash("sha256")
				.update(JSON.stringify([CLARA_DIR, user, job.id]))
				.digest("hex")}`
			// Send the publication once. Recovery must finish its retained native
			// intent, rather than dispatching another action or replacement write.
			const lost = domainTransport
				.async({
					domain: "tool-delivery",
					user,
					callId,
					job: jobs.getMetadata(job.id),
					fields: {
						hasCall: false,
						parts: [
							{
								type: "tool_result",
								id: input.callId,
								name: input.name,
								result: "Accepted exactly once α😀",
								isError: false,
							},
							imagePartFromAsset(asset, { source: "tool" }),
						],
					},
					event: {
						type: "chat.message.updated",
						userId: user,
						sessionId: "chat",
						messageId,
						runId: "origin",
					},
				})
				.catch((error: unknown) => error)
			const assetsDirectory = join(userDataDir(), "assets")
			let assetsHeld = false
			try {
				try {
					await Promise.race([
						retained,
						lost.then(() => {
							throw new Error("Delivery ended before its receipt was retained")
						}),
					])
					if (stage === "prepared") {
						renameSync(assetsDirectory, assetsDirectory + ".held")
						assetsHeld = true
					}
					const replacement = await restartTestCoreOwner()
					expect(replacement.after).toBeDefined()
					expect(replacement.after).not.toBe(replacement.before)
					files.updateMessage("chat", messageId, (message) => {
						message.content.parts.push({ type: "text", text: "Newer edit survives" })
					})
				} finally {
					release()
				}
				expect(await lost).toBeInstanceOf(GoTransportError)
				await domainTransport.async({ domain: "_test-http", method: "GET", path: "/api/sessions/chat", user })
				if (stage === "prepared") {
					await expect.poll(() => repairAttempts, { timeout: 5000 }).toBeGreaterThan(0)
					expect(domainObservations().active.find((q) => q.callId === callId)?.completed).not.toBe(true)
					expect(
						files
							.messages("chat")
							.find((row) => row.id === messageId)!
							.content.parts.filter((part) => part.type === "tool_result"),
					).toEqual([])
					expect(jobs.getMetadata(job.id)?.deliveredAt).toBeNull()
					expect(jobs.getResult(job.id)?.text).toBe("Accepted exactly once α😀")
					expect(existsSync(assetsDirectory)).toBe(false)
					renameSync(assetsDirectory + ".held", assetsDirectory)
					assetsHeld = false
				}
				await expect
					.poll(() => domainObservations().active.find((q) => q.callId === callId)?.completed, {
						timeout: 5000,
					})
					.toBe(true)
				const row = files.messages("chat").find((row) => row.id === messageId)!
				expect(row.content.parts.filter((part) => part.type === "tool_result")).toEqual([
					{
						type: "tool_result",
						id: input.callId,
						name: input.name,
						result: "Accepted exactly once α😀",
					},
				])
				expect(row.content.parts.filter((part) => part.type === "image")).toEqual([
					imagePartFromAsset(asset, { source: "tool" }),
				])
				expect(row.content.parts).toContainEqual({ type: "text", text: "Newer edit survives" })
				expect(jobs.getResult(job.id)?.text).toBe("Accepted exactly once α😀")
				expect(jobs.create(input).id).toBe(job.id)
				expect(domainObservations().active.some((q) => q.callId === callId)).toBe(true)
				jobs.markDelivered(job.id)
				await expect.poll(() => domainObservations().active.some((q) => q.callId === callId)).toBe(false)
				expect(captured?.callId).toBe(callId)
			} finally {
				if (assetsHeld) renameSync(assetsDirectory + ".held", assetsDirectory)
			}
		})
	},
)
