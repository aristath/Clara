import type { ServerType } from "@hono/node-server"
import { chmod, lstat, mkdir, unlink } from "node:fs/promises"
import { dirname } from "node:path"
import { connect } from "node:net"

/** IPC endpoint only. Never replace a live listener, symlink or unrelated file. */
export async function listenPrivate(server: ServerType, path: string): Promise<void> {
	await mkdir(dirname(path), { recursive: true, mode: 0o700 })
	const previous = await lstat(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error
		return null
	})
	if (previous) {
		if (!previous.isSocket()) throw new Error(`Private socket path contains another file: ${path}`)
		await new Promise<void>((resolve, reject) => {
			const probe = connect(path)
			probe.once("connect", () => {
				probe.destroy()
				reject(new Error(`Private socket is already active: ${path}`))
			})
			probe.once("error", (error: NodeJS.ErrnoException) => {
				if (error.code === "ECONNREFUSED" || error.code === "ENOENT") resolve()
				else reject(error)
			})
			probe.setTimeout(1000, () => {
				probe.destroy()
				reject(new Error(`Private socket did not answer: ${path}`))
			})
		})
		const current = await lstat(path).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error
			return null
		})
		if (current) {
			if (current.dev !== previous.dev || current.ino !== previous.ino)
				throw new Error(`Private socket changed while recovering: ${path}`)
			await unlink(path)
		}
	}
	await new Promise<void>((resolve, reject) => {
		const failed = (error: Error) => reject(error)
		server.once("error", failed)
		server.listen(path, () => {
			server.off("error", failed)
			resolve()
		})
	})
	try {
		await chmod(path, 0o600)
	} catch (error) {
		await new Promise<void>((resolve) => server.close(() => resolve()))
		throw error
	}
}
