import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"
import { Readable } from "node:stream"
import { error } from "@sveltejs/kit"

export function GET() {
	const assistantDir = join(homedir(), ".assistant")
	if (!existsSync(assistantDir)) error(404, "~/.assistant does not exist")

	const child = spawn("tar", ["-czf", "-", "-C", dirname(assistantDir), basename(assistantDir)], {
		stdio: ["ignore", "pipe", "pipe"],
	})
	child.stderr.on("data", (chunk) => console.error("backup tar:", chunk.toString()))

	return new Response(Readable.toWeb(child.stdout) as ReadableStream, {
		headers: {
			"Content-Type": "application/gzip",
			"Content-Disposition": `attachment; filename="assistant-backup-${new Date().toISOString().slice(0, 10)}.tar.gz"`,
			"Cache-Control": "no-store",
		},
	})
}
