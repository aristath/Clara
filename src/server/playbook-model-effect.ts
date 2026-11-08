import { nativeInvocation, type ModelClient, type NativeRequestOptions } from "$lib/server/llm/native-request"

/** The existing physical-call receipt retains raw Go response frames across Core replacement. */
export async function playbookModelRequest(
	request: Record<string, unknown> & { client: ModelClient; options?: NativeRequestOptions },
	signal: AbortSignal,
	publish: (event: unknown) => void,
) {
	for await (const event of nativeInvocation(request.client, request, {
		...request.options,
		signal,
		onLoopDetected: ({ error, attempt, willRetry }) => {
			publish({ type: "loop", detection: error.detection, attempt, willRetry })
		},
	}))
		publish(event)
	return null
}
