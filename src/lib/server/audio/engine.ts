import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { resolve } from "node:path"
import { getSystemErrorName } from "node:util"
import runtime from "../core/runtime-config"
import { appRoot } from "../core/app-root"
import { currentUserId } from "../core/users"
import { executionEffect, executionEffectAsync } from "../core/execution-client"
import { HttpError } from "../http-kit"

interface Reply<T> {
	result: T
	error?: string
	status?: number
	errno?: number
}

export function audioInput(op: string, args: Record<string, unknown>) {
	return {
		op,
		userId: currentUserId(),
		...args,
		config: {
			appRoot: appRoot(),
			audioConfigPath: resolve(appRoot(), "data/audio.json"),
			wakeRoot: resolve(homedir(), runtime.audio.wakeRoot),
			speechURL: runtime.services.ttsBaseUrl,
			speechTimeoutMs: runtime.media.ttsTimeoutMs,
			ffmpeg: runtime.media.ffmpeg,
		},
	}
}
function result<T>(reply: Reply<T>): T {
	if (reply.error) {
		const error =
			reply.status === undefined ? new Error(reply.error) : new HttpError(reply.status, { message: reply.error })
		throw Object.assign(error, {
			result: reply.result,
			errno: reply.errno,
			code: reply.errno === undefined ? undefined : getSystemErrorName(reply.errno),
		})
	}
	return reply.result
}
export function audioCall<T>(op: string, args: Record<string, unknown> = {}): T {
	return result(executionEffect<Reply<T>>("audio", audioInput(op, args)))
}

/** Side effects are submitted once. Cancel the admitted operation without replay. */
export async function audioRequest<T>(
	op: string,
	args: Record<string, unknown> = {},
	signal?: AbortSignal,
): Promise<T> {
	signal?.throwIfAborted()
	const requestId = randomUUID()
	const input = audioInput(op, { ...args, requestId })
	const abort = () => {
		void executionEffectAsync("audio", audioInput("cancel", { requestId })).catch(() => undefined)
	}
	const pending = executionEffectAsync<Reply<T>>("audio", input)
	signal?.addEventListener("abort", abort, { once: true })
	if (signal?.aborted) abort()
	try {
		return result(await pending)
	} finally {
		signal?.removeEventListener("abort", abort)
	}
}
