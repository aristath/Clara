import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { getSystemErrorName } from "node:util"
import runtime from "../core/runtime-config"
import { appRoot } from "../core/app-root"
import { currentUserId } from "../core/users"
import { createGoQuery } from "../core/go-engine"
import { HttpError } from "../http-kit"
import { audioConfigPath } from "./config"

interface Reply<T> {
	result: T
	error?: string
	status?: number
	errno?: number
}

export const audioQuery = createGoQuery(
	() => join(appRoot(), ".bin/audio-runtime"),
	() => join(appRoot(), "scripts/go-store-worker.mjs"),
)

export function audioInput(op: string, args: Record<string, unknown>) {
	return {
		op,
		userId: currentUserId(),
		...args,
		config: {
			appRoot: appRoot(),
			audioConfigPath,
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
	return result(audioQuery<Reply<T>>(audioInput(op, args)))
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
		void audioQuery.async(audioInput("cancel", { requestId })).catch(() => undefined)
	}
	const pending = audioQuery.async<Reply<T>>(input)
	signal?.addEventListener("abort", abort, { once: true })
	if (signal?.aborted) abort()
	try {
		return result(await pending)
	} finally {
		signal?.removeEventListener("abort", abort)
	}
}
