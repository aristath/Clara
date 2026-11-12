import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { vi } from "vitest"
import type { ToolContext, ToolPublication } from "./types"

/** Give each case real canonical stores without replacing a previously observed directory. */
export async function isolatedToolHome() {
	const home = mkdtempSync(join(tmpdir(), "clara-tool-home-"))
	vi.resetModules()
	// The setup clock mock captures its first domain client. These cases need
	// the actual adapter bound to this case's new canonical application root.
	vi.doUnmock("../core/agenda-engine")
	vi.doMock("node:os", async () => ({
		...(await vi.importActual<typeof import("node:os")>("node:os")),
		homedir: () => home,
	}))
	const publications: ToolPublication[] = []
	let stop: (() => Promise<void>) | undefined
	try {
		const registry = await import("./registry")
		const users = await import("../core/users")
		stop = (await import("./jobs/service")).stopToolJobs
		// Complete lazy owner/transport startup as fixture setup. Behavioral
		// deadlines should measure the tool calls, including their real writes.
		registry.getBuiltinToolDefinitions()
		const { enableTestCoreEffects } = await import("../../../server/test-core-owner")
		await enableTestCoreEffects(join(home, ".clara"))
		const { ensureUserDir } = await import("../core/users-test-support")
		ensureUserDir()
		const service = await import("./jobs/service")
		service.startToolJobs()
		const execution = await import("../core/domain-client")
		const started = await execution.domainQueryAsync({
			domain: "execution-host",
			command: "start",
			executionHost: execution.executionHostIdentity,
		})
		if (started.error) throw new Error(started.error)
		const context = (ctx: ToolContext = {}): ToolContext => ({
			...ctx,
			publications,
			invocation: ctx.invocation ?? {
				callId: randomUUID(),
				owner: { userId: users.currentUserId(), runId: randomUUID(), workspace: home, profile: ctx.profile },
			},
		})
		return {
			context,
			tool: (name: string) => ({
				get definition() {
					return registry
						.getBuiltinToolDefinitions()
						.find((tool) => tool.type === "function" && tool.function.name === name)!
				},
				execute: async (args: Record<string, unknown>, ctx?: ToolContext) =>
					(await registry.callBuiltinTool(name, args, context(ctx)))!,
			}),
			async close() {
				try {
					const replies = await Promise.allSettled(
						publications.map((publication) =>
							users.runWithUserContext(publication.owner.userId, () =>
								registry.acknowledgeTool(publication),
							),
						),
					)
					await stop!()
					for (const reply of replies) if (reply.status === "rejected") throw reply.reason
				} finally {
					vi.doUnmock("node:os")
					rmSync(home, { recursive: true, force: true })
				}
			},
		}
	} catch (error) {
		try {
			await stop?.()
		} finally {
			vi.doUnmock("node:os")
			rmSync(home, { recursive: true, force: true })
		}
		throw error
	}
}
