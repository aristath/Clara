import { vi } from "vitest"
const settingsFault = vi.hoisted(() => ({ mode: "", publishAttempts: 0 }))
vi.mock("./go-engine.ts", async (original) => {
	const actual = await original<typeof import("./go-engine.ts")>()
	return {
		...actual,
		createGoQuery: (...args: Parameters<typeof actual.createGoQuery>) => {
			const query = actual.createGoQuery(...args)
			if (!args[0]().endsWith("/settings")) return query
			function mode(input: Record<string, unknown>) {
				if (input.op !== "publish") {
					if (input.op === "save-editor" && settingsFault.mode === "lost-prepare") {
						settingsFault.mode = ""
						return "lost-prepare"
					}
					return ""
				}
				settingsFault.publishAttempts++
				const mode = settingsFault.mode
				settingsFault.mode = ""
				return mode
			}
			const before = (mode: string) =>
				mode === "before" || mode === "file-flush"
					? {
							error:
								mode === "before" ? "Simulated primary publication failure" : "Simulated flush failure",
							errno: -28,
							retryable: true,
						}
					: undefined
			function after<T>(mode: string, reply: T): T {
				if (mode === "lost-reply" || mode === "lost-prepare")
					throw new actual.GoTransportError("Reply lost after publication")
				if (mode === "directory-flush")
					return { ...reply, error: "Simulated flush failure", published: true, retryable: true }
				return reply
			}
			const sync = <T>(input: Record<string, unknown>): T => {
				const m = mode(input)
				return (before(m) as T | undefined) ?? after(m, query<T>(input))
			}
			const asyncQuery = async <T>(input: Record<string, unknown>): Promise<T> => {
				const m = mode(input)
				const error = before(m)
				if (error) return error as T
				return after(m, await query.async<T>(input))
			}
			return Object.assign(sync, { async: asyncQuery })
		},
	}
})

export { settingsFault }
