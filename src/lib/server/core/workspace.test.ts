import { describe, it, expect } from "vitest"
import { homedir } from "node:os"
import {
	CLARA_DATA_DIR,
	defaultPlaybookCwd,
	defaultWorkspace,
	expandPath,
	expandPaths,
	expandSettings,
	resolvePlaybookCwd,
} from "./workspace"
import type { Settings } from "$lib/types/settings"

const WS = "/tmp/ws"
const HOME = homedir()
const CLARA = `${HOME}/.clara`

describe("expandPath", () => {
	it("substitutes @/ globally", () => {
		expect(expandPath("@/raw/sentinel/index.md", WS)).toBe(`${CLARA}/raw/sentinel/index.md`)
	})

	it("substitutes @/ in the middle of a string (e.g. shell command)", () => {
		expect(expandPath("find @/raw -name '*.md'", WS)).toBe(`find ${CLARA}/raw -name '*.md'`)
	})

	it("substitutes multiple occurrences", () => {
		expect(expandPath("cp @/raw/a.md @/compiled/a.md", WS)).toBe(`cp ${CLARA}/raw/a.md ${CLARA}/compiled/a.md`)
	})

	it("substitutes ~/ to the home directory", () => {
		expect(expandPath("~/Documents/foo")).toBe(`${HOME}/Documents/foo`)
	})

	it("leaves strings without @/ or ~/ untouched", () => {
		expect(expandPath("plain string", WS)).toBe("plain string")
		expect(expandPath("user@host:/path", WS)).toBe("user@host:/path")
	})

	it("handles both @/ and ~/ in the same string", () => {
		expect(expandPath("cp ~/notes.md @/raw/imported.md", WS)).toBe(`cp ${HOME}/notes.md ${CLARA}/raw/imported.md`)
	})

	it("defaults @/ to the Clara data root when no workspace passed", () => {
		expect(expandPath("@/foo")).toBe(`${CLARA}/foo`)
	})

	it("returns empty string unchanged", () => {
		expect(expandPath("", WS)).toBe("")
	})
})

describe("expandPaths", () => {
	it("expands strings inside an object", () => {
		expect(expandPaths({ path: "@/raw/a.md", other: 7 }, WS)).toEqual({
			path: `${CLARA}/raw/a.md`,
			other: 7,
		})
	})

	it("expands strings inside arrays", () => {
		expect(expandPaths(["@/a", "~/b", "plain"], WS)).toEqual([`${CLARA}/a`, `${HOME}/b`, "plain"])
	})

	it("recurses into nested structures", () => {
		const input = { args: { path: "@/foo", meta: { cwd: "~/bar" } } }
		expect(expandPaths(input, WS)).toEqual({
			args: { path: `${CLARA}/foo`, meta: { cwd: `${HOME}/bar` } },
		})
	})

	it("preserves non-string scalars", () => {
		expect(expandPaths({ n: 1, b: true, x: null, u: undefined }, WS)).toEqual({
			n: 1,
			b: true,
			x: null,
			u: undefined,
		})
	})

	it("handles top-level string", () => {
		expect(expandPaths("@/foo", WS)).toBe(`${CLARA}/foo`)
	})
})

describe("Playbook_CWD path expansion", () => {
	it("expands PLAYBOOK_CWD to the current playbook working directory", () => {
		expect(
			expandPath("cp PLAYBOOK_CWD/latest.json PLAYBOOK_CWD/.work/input.json", { playbookId: "rate-portfolio" }),
		).toBe(
			`cp ${CLARA}/playbooks/artifacts/rate-portfolio/latest.json ${CLARA}/playbooks/artifacts/rate-portfolio/.work/input.json`,
		)
	})

	it("expands Playbook_CWD() to the current playbook working directory", () => {
		expect(expandPath("Playbook_CWD()/latest.json", { playbookId: "rate-portfolio" })).toBe(
			`${CLARA}/playbooks/artifacts/rate-portfolio/latest.json`,
		)
	})

	it('expands Playbook_CWD("playbook-id") to a named playbook working directory', () => {
		expect(
			expandPath("cp Playbook_CWD('analyze-security')/AAPL.md Playbook_CWD()/input.md", {
				playbookId: "rate-portfolio",
			}),
		).toBe(
			`cp ${CLARA}/playbooks/artifacts/analyze-security/AAPL.md ${CLARA}/playbooks/artifacts/rate-portfolio/input.md`,
		)
	})

	it("expands a named future playbook cwd without requiring the playbook to exist", () => {
		expect(expandPath('Playbook_CWD("build-shopping-list")/state.json')).toBe(
			`${CLARA}/playbooks/artifacts/build-shopping-list/state.json`,
		)
	})

	it("uses the resolved current playbook cwd when provided", () => {
		expect(
			expandPath("Playbook_CWD()/latest.json", {
				playbookId: "rate-portfolio",
				playbookCwd: "/tmp/rate-work",
			}),
		).toBe("/tmp/rate-work/latest.json")
	})

	it("uses a playbook cwd resolver for named playbook directories", () => {
		expect(
			expandPath('Playbook_CWD("analyze-security")/AAPL.md', {
				playbookId: "rate-portfolio",
				playbookCwd: "/tmp/rate-work",
				playbookCwdResolver: (playbookId) => `/tmp/playbooks/${playbookId}`,
			}),
		).toBe("/tmp/playbooks/analyze-security/AAPL.md")
	})

	it("requires a current playbook for Playbook_CWD() without an explicit id", () => {
		expect(() => expandPath("Playbook_CWD()/latest.json")).toThrow(/require a playbook execution context/)
		expect(() => expandPath("PLAYBOOK_CWD/latest.json")).toThrow(/require a playbook execution context/)
	})

	it("rejects playbook ids that could escape the playbook root", () => {
		expect(() => defaultPlaybookCwd("../bad")).toThrow(/Playbook_CWD playbook id/)
	})

	it("rejects malformed Playbook_CWD calls instead of leaving them literal", () => {
		expect(() => expandPath("Playbook_CWD(other-playbook)/data.json", { playbookId: "daily-research" })).toThrow(
			/Malformed playbook cwd/,
		)
		expect(() =>
			expandPath('Playbook_CWD("other-playbook", "extra")/data.json', { playbookId: "daily-research" }),
		).toThrow(/Malformed playbook cwd/)
		expect(() => expandPath("PLAYBOOK_CWD()/data.json", { playbookId: "daily-research" })).toThrow(
			/Malformed playbook cwd/,
		)
	})

	it("does not rewrite shell environment variables named PLAYBOOK_CWD", () => {
		expect(
			expandPath('printf "%s %s" "$PLAYBOOK_CWD" "${PLAYBOOK_CWD}" && cp PLAYBOOK_CWD/file .', {
				playbookId: "daily-research",
			}),
		).toBe(
			`printf "%s %s" "$PLAYBOOK_CWD" "\${PLAYBOOK_CWD}" && cp ${CLARA}/playbooks/artifacts/daily-research/file .`,
		)
	})

	it("resolves the playbook cwd fallback and playbook-id placeholder", () => {
		expect(defaultPlaybookCwd("daily-research")).toBe(`${CLARA}/playbooks/artifacts/daily-research`)
		expect(resolvePlaybookCwd("daily-research", "@/playbooks/artifacts/{{playbook-id}}")).toBe(
			`${CLARA}/playbooks/artifacts/daily-research`,
		)
	})
})

describe("workspace roots", () => {
	it("keeps the shared app data root separate from the default user workspace", () => {
		expect(CLARA_DATA_DIR).toBe(`${HOME}/.clara`)
		expect(defaultWorkspace()).toBe(`${HOME}/.clara/users/user-1`)
	})
})

describe("expandSettings", () => {
	const base: Settings = {
		llmBaseUrl: "http://localhost:8080/v1",
		llmApiKey: "local",
		defaultModel: "qwen",
		contextSize: 0,
		mcpServers: [],
		workspace: defaultWorkspace(),
	}

	it("resolves ~/ in the workspace field", () => {
		const out = expandSettings({ ...base, workspace: "~/my-data" })
		expect(out.workspace).toBe(`${HOME}/my-data`)
	})

	it("expands @/ in mcpServers args using the Clara data root", () => {
		const out = expandSettings({
			...base,
			workspace: "~/my-data",
			mcpServers: [{ name: "fs", command: "npx", args: ["-y", "fs-mcp", "@/raw"] }],
		})
		expect(out.mcpServers[0].args).toEqual(["-y", "fs-mcp", `${CLARA}/raw`])
	})

	it("expands ~/ in mcpServers env values", () => {
		const out = expandSettings({
			...base,
			mcpServers: [
				{
					name: "toolbox",
					command: "npx",
					args: [],
					env: { TOOLBOX_DB_PATH: "~/toolbox.db" },
				},
			],
		})
		expect(out.mcpServers[0].env?.TOOLBOX_DB_PATH).toBe(`${HOME}/toolbox.db`)
	})

	it("expands @/ in mcpServers command", () => {
		const out = expandSettings({
			...base,
			workspace: "/data/ws",
			mcpServers: [{ name: "custom", command: "@/bin/run", args: [] }],
		})
		expect(out.mcpServers[0].command).toBe(`${CLARA}/bin/run`)
	})

	it("passes through settings without any @/ or ~/ tokens unchanged", () => {
		const out = expandSettings(base)
		expect(out).toEqual(base)
	})

	it("does not mutate the input", () => {
		const input: Settings = {
			...base,
			workspace: "~/ws",
			mcpServers: [{ name: "a", command: "~/bin/a", args: ["@/x"] }],
		}
		const snapshot = JSON.parse(JSON.stringify(input)) as Settings
		expandSettings(input)
		expect(input).toEqual(snapshot)
	})

	it("falls back to the active user workspace when workspace is empty", () => {
		const out = expandSettings({ ...base, workspace: "" })
		expect(out.workspace).toBe(defaultWorkspace())
	})
})
