import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, statSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"
import { migrateContextSettings } from "./migrate-context-settings"

let root: string
const recall = {
	enabled: true,
	user: { limit: 3, minScore: 0.5 },
	assistant: { limit: 1, minScore: 0.8 },
	timeoutMs: 10000,
}
function write(path: string, value: unknown) {
	writeFileSync(join(root, path), JSON.stringify(value))
}
function read(path: string) {
	return JSON.parse(readFileSync(join(root, path), "utf8")) as Record<string, unknown>
}
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "clara-context-settings-"))
	for (const directory of ["shared", "users/ari", "users/clara", "users/clara/chats"])
		mkdirSync(join(root, directory), { recursive: true })
	write("shared/settings.json", {
		defaultModel: "outer",
		innerVoiceModel: "subconcious",
		llmApiKey: "retained",
		chatCompaction: { recentMessages: 12 },
	})
	write("shared/settings.json.bak", { defaultModel: "old" })
	write("users/ari/settings.json", {
		contextSize: 250000,
		memoryContext: recall,
		workspace: "/ari",
		defaultBreathingPreset: "calm.wav",
	})
	write("users/clara/settings.json", { contextSize: 0, workspace: "/clara" })
	writeFileSync(join(root, "users/clara/chats/private.md"), "Private thought, left untouched")
	writeFileSync(join(root, "SOUL.md"), "Protected identity")
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

it("requires an explicit source for conflicting settings and dry-runs without changing files", () => {
	const original = readFileSync(join(root, "shared/settings.json"))
	expect(() => migrateContextSettings(root)).toThrow(/Conflicting contextSize/)
	expect(migrateContextSettings(root, { sourceUser: "ari" })).toMatchObject({
		status: "would-migrate",
		resolved: [{ field: "contextSize", source: "ari" }],
	})
	expect(readFileSync(join(root, "shared/settings.json"))).toEqual(original)
	expect(read("users/ari/settings.json").memoryContext).toEqual(recall)
})

it("preserves the selected tuning, backs up originals, cleans profiles, and reruns without resetting later settings", () => {
	const ari = readFileSync(join(root, "users/ari/settings.json"), "utf8")
	const shared = readFileSync(join(root, "shared/settings.json"), "utf8")
	expect(migrateContextSettings(root, { sourceUser: "ari", apply: true }).status).toBe("migrated")
	const result = read("shared/settings.json")
	expect(result).toMatchObject({
		defaultModel: "outer",
		innerVoiceModel: "subconcious",
		llmApiKey: "retained",
		contextSize: 250000,
		memoryContext: recall,
		chatCompaction: { recentMessages: 12 },
	})
	expect(read("shared/settings.json.bak")).toEqual(result)
	expect(read("users/ari/settings.json")).toEqual({ workspace: "/ari", defaultBreathingPreset: "calm.wav" })
	expect(read("users/clara/settings.json")).toEqual({ workspace: "/clara" })
	const backup = "shared/context-settings-migration-backups/"
	expect(readFileSync(join(root, backup, "users/ari/settings.json"), "utf8")).toBe(ari)
	expect(readFileSync(join(root, backup, "shared/settings.json"), "utf8")).toBe(shared)
	expect(read(backup + "shared/settings.json.bak")).toEqual({ defaultModel: "old" })
	expect(statSync(join(root, backup, "users/ari/settings.json")).mode & 0o777).toBe(0o600)
	write("shared/settings.json", { ...result, contextSize: 128000 })
	expect(migrateContextSettings(root, { sourceUser: "ari", apply: true }).status).toBe("already-migrated")
	expect(read("shared/settings.json").contextSize).toBe(128000)
	expect(readFileSync(join(root, "users/clara/chats/private.md"), "utf8")).toBe("Private thought, left untouched")
	expect(readFileSync(join(root, "SOUL.md"), "utf8")).toBe("Protected identity")
})

it("merges agreeing partial policies without choosing a profile or materializing defaults", () => {
	write("users/ari/settings.json", { contextSize: 0, memoryContext: { user: { limit: 0 } }, workspace: "/ari" })
	write("users/clara/settings.json", {
		contextSize: 0,
		memoryContext: { assistant: { minScore: 0.9 } },
		workspace: "/clara",
	})
	migrateContextSettings(root, { apply: true })
	expect(read("shared/settings.json").memoryContext).toEqual({ user: { limit: 0 }, assistant: { minScore: 0.9 } })
})

it("detects conflicts in individual policy fields without discarding nonconflicting values", () => {
	write("users/clara/settings.json", {
		contextSize: 250000,
		memoryContext: { user: { limit: 1 }, timeoutMs: 1800 },
		workspace: "/clara",
	})
	expect(() => migrateContextSettings(root)).toThrow(/Conflicting memoryContext.user.limit/)
	migrateContextSettings(root, { apply: true, sourceUser: "ari" })
	expect(read("shared/settings.json").memoryContext).toEqual(recall)
})

it("rejects malformed settings and symlinks before writing anything", () => {
	write("users/clara/settings.json", { memoryContext: { user: { limit: "bad" } } })
	expect(() => migrateContextSettings(root, { apply: true, sourceUser: "ari" })).toThrow(
		/Invalid device settings field/,
	)
	rmSync(join(root, "users/clara/settings.json"))
	symlinkSync(join(root, "users/ari/settings.json"), join(root, "users/clara/settings.json"))
	expect(() => migrateContextSettings(root, { apply: true, sourceUser: "ari" })).toThrow(/regular files/)
	expect(read("shared/settings.json")).not.toHaveProperty("contextSize")
})
