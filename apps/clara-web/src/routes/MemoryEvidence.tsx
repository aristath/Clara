import { Button, Card, Modal, Stack, Text } from "@mantine/core"
import { useQuery } from "@tanstack/react-query"
import { useState } from "react"
import { displayText, type MemoryRecord } from "@clara/shared"
import { clara } from "../client"
import { ErrorPane, LoadingPane } from "../components/DataState"

export function MemoryEvidence({ memory }: { memory: MemoryRecord }) {
	const [selected, setSelected] = useState<{ sessionId: string; messageId: number } | null>(null)
	const messages = useQuery({
		queryKey: ["memory-source", selected?.sessionId],
		queryFn: () => clara.sessions.messages(selected!.sessionId),
		enabled: Boolean(selected),
		retry: false,
	})
	const message = messages.data?.find((item) => item.id === selected?.messageId)
	const accounts = memory.originalAccounts ?? []
	const references = [
		...new Map(
			(memory.sources ?? []).flatMap((source) =>
				typeof source.session_id === "string" && typeof source.message_id === "number"
					? [[`${source.session_id}:${source.message_id}`, source] as const]
					: [],
			),
		).values(),
	]
	if (!accounts.length && !references.length) return null
	return (
		<Stack gap="sm">
			<Text fw={600}>Original accounts and sources</Text>
			<Text size="sm" c="dimmed">
				These provide context for the standalone memory above.
			</Text>
			{accounts.map((account, index) => (
				<Card key={index} withBorder padding="sm">
					<Text size="xs" c="dimmed">
						Original account {index + 1}
						{account.source ? " · from chat" : " · supplied without a chat reference"}
					</Text>
					<Text size="sm" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
						{account.text}
					</Text>
				</Card>
			))}
			{references.map((source) => (
				<Button
					key={`${String(source.session_id)}:${String(source.message_id)}`}
					variant="subtle"
					size="xs"
					justify="flex-start"
					onClick={() =>
						setSelected({ sessionId: source.session_id as string, messageId: source.message_id as number })
					}
				>
					View {source.role === "assistant" ? "assistant" : "user"} message #{String(source.message_id)}
					{source.kind === "context" ? " (supporting context)" : ""}
				</Button>
			))}
			<Modal
				opened={Boolean(selected)}
				onClose={() => setSelected(null)}
				title={`Source message #${selected?.messageId ?? ""}`}
				size="lg"
			>
				{messages.isLoading ? (
					<LoadingPane label="Loading source message" />
				) : messages.isError ? (
					<ErrorPane error={messages.error} onRetry={() => void messages.refetch()} />
				) : message ? (
					<Stack gap="sm">
						<Text size="xs" c="dimmed">
							{message.role} · {new Date(message.created_at).toLocaleString()}
						</Text>
						<Text style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
							{displayText(message.content)}
						</Text>
					</Stack>
				) : (
					<Text>This source message is no longer available.</Text>
				)}
			</Modal>
		</Stack>
	)
}
