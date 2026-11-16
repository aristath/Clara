import { execFile } from "node:child_process"
import { resolve } from "node:path"
import { promisify } from "node:util"

const execute = promisify(execFile)

// Controlled provider counts use the existing native estimator. This finite
// test utility owns no application state and never starts inference.
export async function testTokenCount(input: unknown, contextWindow = 200000) {
	const request = input as { messages?: unknown[]; tools?: unknown[] }
	const child = execute(resolve(".bin/core-test-owner"), ["--library", "tokenizer"])
	child.child.stdin!.end(
		JSON.stringify({ id: 1, request: { messages: request.messages ?? [], tools: request.tools ?? [] } }) + "\n",
	)
	const { stdout } = await child
	const frame = JSON.parse(stdout) as { reply: { value: number } }
	return { tokens: frame.reply.value, contextWindow }
}
