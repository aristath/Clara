import type { ChatContextSnapshot } from "@clara/shared"
import { Button, Group, Modal, SegmentedControl, Stack, Text, Title } from "@mantine/core"
import { useQuery } from "@tanstack/react-query"
import { useState } from "react"
import { Download, RefreshCw } from "lucide-react"
import { clara } from "@/client"
import { ErrorPane, LoadingPane } from "@/components/DataState"
import { formatDateTime } from "@/format"

function record(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null
}

const json = (value: unknown) => JSON.stringify(value, null, 2)

export function ChatContextInspector({
	sessionId,
	temperature,
	onClose,
}: {
	sessionId: string
	temperature: number
	onClose: () => void
}) {
	const [source, setSource] = useState<"sent" | "preview">("sent")
	const context = useQuery({
		queryKey: ["chat-context", sessionId, source, source === "preview" ? temperature : null],
		queryFn: ({ signal }) => clara.sessions.context(sessionId, source, temperature, signal),
		retry: false,
		gcTime: 0,
		refetchOnWindowFocus: false,
	})
	const snapshot = context.data?.snapshot

	function download() {
		if (!snapshot) return
		const url = URL.createObjectURL(new Blob([json(snapshot.request)], { type: "application/json" }))
		const link = document.createElement("a")
		link.href = url
		link.download = `clara-context-${sessionId}-${source}.json`
		link.click()
		setTimeout(() => URL.revokeObjectURL(url), 0)
	}
	return (
		<Modal
			opened
			onClose={onClose}
			fullScreen
			title="Clara’s context"
			closeButtonProps={{ "aria-label": "Close context inspector" }}
		>
			<Stack gap="md">
				<Group justify="space-between">
					<SegmentedControl
						aria-label="Context source"
						value={source}
						onChange={(value) => setSource(value)}
						data={[
							{ value: "sent", label: "Last sent request" },
							{ value: "preview", label: "Current preview" },
						]}
					/>
					<Group gap="xs">
						<Button
							variant="subtle"
							leftSection={<RefreshCw size={15} />}
							loading={context.isFetching}
							onClick={() => void context.refetch()}
						>
							Refresh
						</Button>
						<Button
							variant="light"
							leftSection={<Download size={15} />}
							disabled={!snapshot || context.isError}
							onClick={download}
						>
							Download JSON
						</Button>
					</Group>
				</Group>
				<Text size="sm" c="dimmed">
					{source === "sent"
						? "The complete request Clara last sent to the model, after context selection and runtime injections. Message content is shown verbatim and in order; tool definitions and request controls follow."
						: "A preview built from the saved chat and current settings. Live steers, tool checkpoints and retries may add context later; Last sent request shows the exact request."}
				</Text>
				{context.isPending ? (
					<LoadingPane label="Loading context" />
				) : context.isError ? (
					<ErrorPane error={context.error} onRetry={() => void context.refetch()} />
				) : !snapshot ? (
					<Stack align="flex-start">
						<Text>
							No saved request is available for this chat. New requests are captured when Clara responds;
							editing or deleting past messages clears the saved request.
						</Text>
						<Button variant="light" onClick={() => setSource("preview")}>
							Build current preview
						</Button>
					</Stack>
				) : (
					<ContextSnapshotView snapshot={snapshot} />
				)}
			</Stack>
		</Modal>
	)
}

/** Pure presentation: never rebuilds context or contacts a model. */
export function ContextSnapshotView({ snapshot }: { snapshot: ChatContextSnapshot }) {
	const controls = snapshot
		? Object.fromEntries(Object.entries(snapshot.request).filter(([key]) => key !== "messages" && key !== "tools"))
		: null
	return (
		<>
			<Text size="sm">
				{snapshot.runId ? `Run ${snapshot.runId} · ` : "Run identity unavailable · "}
				{snapshot.request.model} · {formatDateTime(snapshot.capturedAt)} · {snapshot.request.messages.length}{" "}
				messages
				{snapshot.requestIndex !== undefined ? ` · request ${snapshot.requestIndex}` : ""}
			</Text>
			{snapshot.template && (
				<Text size="sm" style={{ overflowWrap: "anywhere" }}>
					Template: {snapshot.template.kind} · {snapshot.template.path} · SHA-256 {snapshot.template.sha256}
				</Text>
			)}
			{!!snapshot.memoryOmissions?.length && (
				<>
					<Text size="sm">Recalled memories omitted because they could not fit the model context:</Text>
					<pre className="context-inspector-text">{json(snapshot.memoryOmissions)}</pre>
				</>
			)}
			{snapshot.request.messages.map((value, index) => {
				const message = record(value)
				const other = message
					? Object.fromEntries(Object.entries(message).filter(([key]) => key !== "role" && key !== "content"))
					: null
				return (
					<section key={index} className="context-inspector-entry">
						<Title order={3}>
							{index + 1} · {typeof message?.role === "string" ? message.role : "message"}
						</Title>
						{Array.isArray(message?.content) ? (
							message.content.map((part, partIndex) => {
								const item = record(part)
								return (
									<pre className="context-inspector-text" key={partIndex}>
										{item?.type === "text" &&
										typeof item.text === "string" &&
										Object.keys(item).length === 2
											? item.text
											: json(part)}
									</pre>
								)
							})
						) : (
							<pre className="context-inspector-text">
								{typeof message?.content === "string"
									? message.content
									: json(message ? message.content : value)}
							</pre>
						)}
						{other && Object.keys(other).length > 0 && (
							<pre className="context-inspector-text">{json(other)}</pre>
						)}
					</section>
				)
			})}
			<section className="context-inspector-entry">
				<Title order={3}>Tool definitions · {snapshot.request.tools?.length ?? 0}</Title>
				<pre className="context-inspector-text">{json(snapshot.request.tools ?? [])}</pre>
			</section>
			<section className="context-inspector-entry">
				<Title order={3}>Request controls</Title>
				<pre className="context-inspector-text">{json(controls)}</pre>
			</section>
		</>
	)
}
