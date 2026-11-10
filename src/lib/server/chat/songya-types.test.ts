import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { expect, it } from "vitest"
import { runWithUserContext } from "../core/users"
import { acquireMcpPool, shutdownPool } from "../integrations/mcp-pool"
import { toolResultToText } from "../tools/types"
import { createRunToolExposure } from "./tool-exposure"
import { testToolContext } from "../tools/native-tool-test-support"

it("uses the speaker's type schemas and preserves other classifications through actual MCP writes", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clara-songya-types-"))
	const typePath = join(directory, ".types", createHash("sha256").update("user-1").digest("hex") + ".json")
	mkdirSync(join(directory, ".types"))
	writeFileSync(
		typePath,
		JSON.stringify({
			user: "user-1",
			kinds: {
				entities: [{ id: "ingredient", name: "Ingredient", description: "An ingredient used for cooking." }],
				memories: [],
				topics: [],
				stories: [],
			},
		}),
	)
	const config = { name: "songya", command: resolve(".bin/songya-mcp"), args: ["--store", directory] }
	const lease = await acquireMcpPool([config])
	try {
		const exposure = createRunToolExposure({
			toolContext: testToolContext(),
			mcpLease: lease,
			mcpServers: [config],
		})
		const call = (user: string, name: string, args: Record<string, unknown>) =>
			runWithUserContext(user, () => exposure.execute(name, args))
		const decode = (value: Parameters<typeof toolResultToText>[0]) => {
			const text = toolResultToText(value)
			return JSON.parse(text.slice(text.indexOf("{"))) as {
				data: Record<string, unknown>
				instructions: { text: string }[]
			}
		}
		const discovered = decode(await call("user-1", "tools_list", { group: "mcp:songya" }))
		expect(discovered.instructions[0].text).toContain("ingredient")
		const schema = runWithUserContext("user-1", () => exposure.visibleTools()).find(
			(tool) => tool.type === "function" && tool.function.name === "mcp__songya__save_entity",
		)
		expect(schema).toHaveProperty("function.parameters.properties.type.enum", ["", "ingredient"])
		const saved = decode(
			await call("user-1", "mcp__songya__save_entity", {
				create: true,
				name: "Bulgur",
				type: "ingredient",
				type_user: "user-2",
				description: "A cooking ingredient.",
			}),
		).data
		expect(saved.type_user).toBe("user-1")
		const id = saved.id as string
		const bob = decode(await call("user-2", "tools_list", { group: "mcp:songya" }))
		expect(bob.instructions[0].text).not.toContain("ingredient (Ingredient)")
		const bobSchema = runWithUserContext("user-2", () => exposure.visibleTools()).find(
			(tool) => tool.type === "function" && tool.function.name === "mcp__songya__save_entity",
		)
		expect(bobSchema).toHaveProperty("function.parameters.properties.type.enum", expect.arrayContaining(["food"]))
		const updated = decode(
			await call("user-2", "mcp__songya__save_entity", { id, type: "food", type_user: "user-1" }),
		).data
		expect(updated.type_user).toBe("user-2")
		const source = readFileSync(join(directory, "entities", id + "/record.md"), "utf8")
		expect(source).toContain("user-1: ingredient")
		expect(source).toContain("user-2: food")
		expect(source).toContain("A cooking ingredient.")
		// Damaged settings must not hide intact records or block a body-only edit.
		writeFileSync(typePath, "{broken")
		const damaged = decode(await call("user-1", "tools_list", { group: "mcp:songya" }))
		expect(damaged.instructions[0].text).toContain("Type settings could not be read")
		const repairedWords = decode(
			await call("user-1", "mcp__songya__save_entity", { id, description: "A useful cooking ingredient." }),
		).data
		expect(repairedWords.description).toBe("A useful cooking ingredient.")
		expect(readFileSync(join(directory, "entities", id + "/record.md"), "utf8")).toContain("user-2: food")
	} finally {
		await lease.release()
		await shutdownPool()
		rmSync(directory, { recursive: true, force: true })
	}
}, 20000)
