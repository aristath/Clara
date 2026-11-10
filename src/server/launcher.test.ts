import { spawn, type ChildProcess } from "node:child_process"
import { once } from "node:events"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { expect, it } from "vitest"

it.each([
	["SIGTERM", false],
	["SIGINT", false],
	["SIGTERM", true],
] as const)(
	"drains legacy and stops its retained native owner on %s, Core fails during drain=%s",
	async (signal, coreFails) => {
		const root = mkdtempSync(join(tmpdir(), "clara-launcher-"))
		let launcher: ChildProcess | undefined
		try {
			for (const directory of ["scripts", "build", ".bin"]) mkdirSync(join(root, directory))
			copyFileSync(resolve("scripts/run.mjs"), join(root, "scripts/run.mjs"))
			writeFileSync(join(root, "package.json"), '{"type":"module"}')
			const common = `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const mark = value => appendFileSync('order', value + '\\n');`
			writeFileSync(
				join(root, ".bin/core"),
				`#!${process.execPath}\n${common}
const role=process.argv.includes('--execution-provider') ? 'execution' : 'core';
writeFileSync(role+'-pid', String(process.pid));
for (const signal of ['SIGTERM','SIGINT']) process.on(signal, () => {
  if(role==='core') process.kill(Number(readFileSync('execution-pid','utf8')),0);
  mark(role+' stopped'); process.exit(0);
});
setInterval(() => {}, 1000);
`,
				{ mode: 0o700 },
			)
			writeFileSync(
				join(root, "build/index.js"),
				`${common}
writeFileSync('legacy-pid', String(process.pid));
for (const signal of ['SIGTERM','SIGINT']) process.on(signal, () => {
  mark('legacy draining');
  ${coreFails ? `process.kill(Number(readFileSync('core-pid','utf8')), 'SIGKILL');` : ""}
  setTimeout(() => {
    if(!${coreFails}) process.kill(Number(readFileSync('core-pid', 'utf8')), 0);
    process.kill(Number(readFileSync('execution-pid', 'utf8')), 0);
    mark('legacy settled'); process.exit(0);
  }, 80);
});
setInterval(() => {}, 1000);
`,
			)
			launcher = spawn(process.execPath, [join(root, "scripts/run.mjs")], { detached: true, stdio: "pipe" })
			let diagnostic = ""
			launcher.stderr?.on("data", (data: Buffer) => {
				diagnostic += data.toString()
			})
			const closed = once(launcher, "close")
			await expect
				.poll(() => ["legacy", "core", "execution"].every((name) => existsSync(join(root, name + "-pid"))))
				.toBe(true)
			// A terminal sends SIGINT to the whole launcher's process group.
			process.kill(-launcher.pid!, signal)
			const [code] = (await closed) as [number | null, NodeJS.Signals | null]
			expect(code, diagnostic).toBe(0)
			expect(readFileSync(join(root, "order"), "utf8").trim().split("\n")).toEqual([
				"legacy draining",
				"legacy settled",
				...(coreFails ? [] : ["core stopped"]),
				"execution stopped",
			])
		} finally {
			launcher?.kill("SIGKILL")
			for (const name of ["core-pid", "legacy-pid", "execution-pid"]) {
				try {
					process.kill(Number(readFileSync(join(root, name), "utf8")), "SIGKILL")
				} catch {
					/* Already stopped. */
				}
			}
			rmSync(root, { recursive: true, force: true })
		}
	},
	10000,
)
