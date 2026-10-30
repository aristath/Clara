import { spawn } from "node:child_process"
import { join } from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { appRoot } from "../core/app-root.ts"
import { createGoQuery, decodeGoReply } from "../core/go-engine.ts"

export const mediaQuery = createGoQuery(
	() => join(appRoot(), ".bin", "media"),
	() => join(appRoot(), "scripts", "go-engine-worker.mjs"),
)

/** Open the destination before requesting bytes; only an explicit completion publishes. */
export async function mediaUpload<T>(
	request: Record<string, unknown>,
	source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
): Promise<T> {
	const header = JSON.stringify(request) + "\n"
	const child = spawn(join(appRoot(), ".bin", "media"), ["--stream"], { stdio: ["pipe", "pipe", "pipe"] })
	const transfer = new AbortController()
	let output = "",
		diagnostic = "",
		sending = false,
		sourceError: Error | undefined
	async function* frames() {
		const iterator = Symbol.asyncIterator in source ? source[Symbol.asyncIterator]() : source[Symbol.iterator]()
		let completed = false
		try {
			for (;;) {
				let next: IteratorResult<Uint8Array>
				try {
					next = await iterator.next()
				} catch (error) {
					sourceError = error instanceof Error ? error : new Error(String(error))
					throw error
				}
				if (next.done) {
					completed = true
					break
				}
				if (transfer.signal.aborted) break
				const chunk = next.value
				if (!chunk.byteLength) continue
				const length = Buffer.alloc(4)
				length.writeUInt32BE(chunk.byteLength)
				yield length
				yield chunk
			}
			if (completed && !transfer.signal.aborted) yield Buffer.alloc(4)
		} finally {
			if (!completed) await iterator.return?.()
		}
	}

	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		output += chunk
		const ready = '{"ready":true}\n'
		if (!sending && output.startsWith(ready)) {
			output = output.slice(ready.length)
			sending = true
			// A pipe error follows the child's storage error. Its final reply retains
			// the actual cause; caller-side input failures are captured by frames().
			void pipeline(Readable.from(frames()), child.stdin, { signal: transfer.signal }).catch(() => {
				/* The terminal reply or sourceError carries the cause. */
			})
		}
	})
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		diagnostic += chunk
	})
	// Before readiness no pipeline owns stdin yet. A failed child reports its
	// cause through error/close; do not replace it with a secondary pipe error.
	child.stdin.on("error", () => {
		/* The child reports its failure through error/close. */
	})
	const finished = new Promise<T>((resolve, reject) => {
		child.on("error", reject)
		child.on("close", (code) => {
			try {
				if (sourceError !== undefined) throw sourceError
				if (code !== 0) throw new Error(diagnostic.trim() || `Media upload exited (${code})`)
				resolve(decodeGoReply<T>(output))
			} catch (error) {
				reject(error instanceof Error ? error : new Error(String(error)))
			}
		})
	})
	child.stdin.write(header)
	try {
		return await finished
	} finally {
		transfer.abort()
		child.stdin.destroy()
	}
}
