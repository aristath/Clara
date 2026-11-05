import { chromium } from "playwright-core"
import { mkdtemp, writeFile, symlink, rm } from "node:fs/promises"
import { execFileSync, spawn } from "node:child_process"
import { createServer } from "node:net"
import { once } from "node:events"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
export async function nativeFixture({ coreBaseUrl = "http://127.0.0.1:1", serviceAuthPath } = {}) {
	const root = resolve(import.meta.dirname, "../../.."),
		dir = await mkdtemp(join(tmpdir(), "clara-native-fixture-"))
	const reservation = createServer()
	await new Promise((r) => reservation.listen(0, "127.0.0.1", r))
	const port = reservation.address().port
	await new Promise((r) => reservation.close(r))
	execFileSync("go", ["build", "-o", join(dir, "ui"), "."], { cwd: join(root, "apps/clara-ui") })
	for (const name of ["web", "templates"]) await symlink(join(root, "apps/clara-ui", name), join(dir, name))
	await writeFile(
		join(dir, "config.json"),
		JSON.stringify({
			listen: "127.0.0.1:" + port,
			coreBaseUrl,
			serviceAuthPath: serviceAuthPath ?? join(dir, "service-auth.json"),
		}),
	)
	const server = spawn(join(dir, "ui"), [], { cwd: dir, stdio: "ignore" }),
		browser = await chromium.launch({ headless: true })

	for (let i = 0; i < 50; i++) {
		try {
			await fetch("http://127.0.0.1:" + port + "/chat")
			break
		} catch {
			await new Promise((r) => setTimeout(r, 50))
		}
	}
	return {
		browser,
		port,
		directory: dir,
		async close() {
			await browser.close()
			if (server.exitCode === null && server.signalCode === null) {
				const exited = once(server, "exit")
				server.kill("SIGTERM")
				await exited
			}
			await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
		},
	}
}
