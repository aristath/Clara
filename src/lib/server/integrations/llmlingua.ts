import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { homedir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"

/** One warm, CPU-only child. Core's compaction queue serializes requests. */
export class LinguaWorker {
	private child?: ChildProcessWithoutNullStreams
	private pending?: { resolve: (text: string) => void; reject: (error: Error) => void }
	private sequence = 0

	async compress(text: string, signal: AbortSignal): Promise<string> {
		signal.throwIfAborted()
		if (this.pending) throw new Error("LLMLingua worker is busy")
		if (!this.child) {
			const python =
				process.env.LLMLINGUA_PYTHON ?? join(homedir(), ".local/share/clara-compaction/.venv/bin/python")
			const child = spawn(python, [join(process.cwd(), "scripts/llmlingua-worker.py")], {
				env: {
					...process.env,
					HF_HUB_OFFLINE: "1",
					TRANSFORMERS_OFFLINE: "1",
					OMP_NUM_THREADS: "2",
					TIKTOKEN_CACHE_DIR:
						process.env.TIKTOKEN_CACHE_DIR ?? join(homedir(), ".local/share/clara-compaction/tiktoken"),
				},
				stdio: ["pipe", "pipe", "pipe"],
			})
			this.child = child
			// Libraries may log model-loading warnings. Do not log input text or model answers.
			child.stderr.resume()
			const lines = createInterface({ input: child.stdout })
			lines.on("line", (line) => {
				try {
					const result = JSON.parse(line) as { id?: number; text?: unknown; error?: unknown }
					if (result.id !== this.sequence || !this.pending) return
					if (typeof result.text !== "string") this.pending.reject(new Error("LLMLingua compression failed"))
					else this.pending.resolve(result.text)
				} catch {
					this.pending?.reject(new Error("Invalid LLMLingua worker response"))
				}
			})
			const failed = () => {
				if (this.child !== child) return
				this.child = undefined
				this.pending?.reject(new Error("LLMLingua worker unavailable; check provisioning"))
			}
			child.on("error", failed)
			child.on("exit", failed)
			child.stdin.on("error", failed)
		}
		const onAbort = () => this.stop()
		signal.addEventListener("abort", onAbort, { once: true })
		try {
			return await new Promise<string>((resolve, reject) => {
				this.pending = { resolve, reject }
				this.child!.stdin.write(JSON.stringify({ id: ++this.sequence, text }) + "\n")
			})
		} finally {
			this.pending = undefined
			signal.removeEventListener("abort", onAbort)
		}
	}

	stop(): void {
		const child = this.child
		this.child = undefined
		child?.kill("SIGKILL")
		this.pending?.reject(new Error("LLMLingua worker stopped"))
	}
}
