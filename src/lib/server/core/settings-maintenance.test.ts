import { expect, it } from "vitest"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { spawnSync } from "node:child_process"
import { appRoot } from "./app-root"
it.each([false, true])("configures calendar MCP through native settings (host bridge: %s)", (hostBridge) => {
	const home = mkdtempSync(join(tmpdir(), "clara-calendar-settings-"))
	try {
		const root = appRoot()
		const calendar = JSON.parse(readFileSync(join(root, "data/calendar.json"), "utf8")) as {
			sync: { server: string }
		}
		const path = join(home, ".clara/shared/settings.json")
		mkdirSync(join(home, ".clara/shared"), { recursive: true })
		const server = hostBridge
			? {
					name: calendar.sync.server,
					transport: "stdio",
					command: "/usr/bin/flatpak-spawn",
					args: ["--host", "/old/python", "old.py"],
					env: { SECRET: "synthetic" },
				}
			: {
					name: calendar.sync.server,
					transport: "stdio",
					command: "/old/python",
					args: ["old.py"],
					env: { SECRET: "synthetic" },
				}
		writeFileSync(
			path,
			JSON.stringify({ mcpServers: [server], future: { keep: false }, llmApiKey: "synthetic-key" }),
		)
		const child = spawnSync(process.execPath, [join(root, "scripts/configure-calendar-sync.mjs"), "/new/python"], {
			cwd: root,
			env: { ...process.env, HOME: home },
			encoding: "utf8",
			timeout: 10000,
		})
		expect(child.status, child.stderr).toBe(0)
		const saved = JSON.parse(readFileSync(path, "utf8")) as {
			mcpServers: (typeof server)[]
			future: unknown
			llmApiKey: string
		}
		expect(saved.mcpServers[0]).toMatchObject({
			command: hostBridge ? "/usr/bin/flatpak-spawn" : "/new/python",
			args: [...(hostBridge ? ["--host", "/new/python"] : []), join(root, "scripts/evolution-calendar-mcp.py")],
			env: { SECRET: "synthetic" },
		})
		expect(saved.future).toEqual({ keep: false })
		expect(saved.llmApiKey).toBe("synthetic-key")
		expect(statSync(path).mode & 0o777).toBe(0o600)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})
