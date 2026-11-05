import { memoryContextFromSettings, type Settings } from "@clara/shared"
import { Card, Checkbox, Code, NumberInput, SimpleGrid, Stack, Text, Title } from "@mantine/core"
import { useQuery } from "@tanstack/react-query"
import { clara } from "../client"
import { ErrorPane } from "../components/DataState"
import { queryKeys } from "../query-keys"

export function memorySettingsDraft(settings: Settings) {
	const context = memoryContextFromSettings(settings)
	return {
		memoryContextEnabled: context.enabled !== false,
		memoryContextUserLimit: context.user.limit,
		memoryContextUserMinScore: context.user.minScore,
		memoryContextAssistantLimit: context.assistant.limit,
		memoryContextAssistantMinScore: context.assistant.minScore,
		memoryContextTimeoutMs: context.timeoutMs ?? 1800,
	}
}
export type MemorySettingsDraft = ReturnType<typeof memorySettingsDraft>

export function MemorySettings({
	draft,
	onChange,
}: {
	draft: MemorySettingsDraft
	onChange: (patch: Partial<MemorySettingsDraft>) => void
}) {
	const configuration = useQuery({
		queryKey: [...queryKeys.settings, "memory"],
		queryFn: () => clara.memory.configuration(),
		retry: false,
	})
	const songya = configuration.data
	return (
		<Stack gap="md">
			{configuration.isError && (
				<ErrorPane error={configuration.error} onRetry={() => void configuration.refetch()} />
			)}
			{songya && (
				<Card className="panel settings-card">
					<Stack gap="sm">
						<Title order={2}>Songya memory</Title>
						{songya.incomplete && (
							<Text c="orange">
								Embedding configuration needs attention; readable settings and defaults are in use.
							</Text>
						)}
						<Text>
							Automatic recall uses the current user’s and Clara’s memories. Entities and topics are
							shared.
						</Text>
						<Code block>{songya.store}</Code>
						<Text size="sm">Embedding model: {songya.model}</Text>
						<Text size="sm">Embedding endpoint: {songya.base_url}</Text>
						<Text size="sm">
							Configure embeddings in <Code>{songya.config}</Code>. Both queries and records use this
							configuration.
						</Text>
					</Stack>
				</Card>
			)}
			<Card className="panel settings-card">
				<Stack gap="sm">
					<Title order={2}>Automatic recall</Title>
					<Text size="sm" c="dimmed">
						These settings apply to all chats and private thinking. Memory access stays scoped to each
						conversation.
					</Text>
					<Text size="sm" c="dimmed">
						Add relevant memories to chat context automatically. Clara can still search memory when this is
						off.
					</Text>
					<Checkbox
						label="Recall relevant memories automatically"
						checked={draft.memoryContextEnabled}
						onChange={(event) => onChange({ memoryContextEnabled: event.currentTarget.checked })}
					/>
					<Text size="sm" c="dimmed">
						Recollections appear beside the message that evoked them, separately from the discussion. Counts
						limit retrieved candidates; duplicates and low scores are skipped without replacements. Zero
						disables that side. Full memories are included within the model’s context window.
					</Text>
					{(["User", "Assistant"] as const).map((side) => (
						<SimpleGrid key={side} cols={2}>
							<NumberInput
								label={side === "User" ? "Memories per user message" : "Memories per Clara response"}
								value={draft[`memoryContext${side}Limit`]}
								min={0}
								max={100}
								allowDecimal={false}
								disabled={!draft.memoryContextEnabled}
								onChange={(value) => onChange({ [`memoryContext${side}Limit`]: Number(value) || 0 })}
							/>
							<NumberInput
								label={
									side === "User"
										? "User message relevance threshold"
										: "Clara response relevance threshold"
								}
								value={draft[`memoryContext${side}MinScore`]}
								min={-1}
								max={1}
								step={0.05}
								disabled={!draft.memoryContextEnabled}
								onChange={(value) => onChange({ [`memoryContext${side}MinScore`]: Number(value) || 0 })}
							/>
						</SimpleGrid>
					))}
					<NumberInput
						label="Recall timeout (ms)"
						description="Recall is skipped if this time is exceeded."
						value={draft.memoryContextTimeoutMs}
						min={100}
						max={10000}
						step={100}
						disabled={!draft.memoryContextEnabled}
						onChange={(value) => onChange({ memoryContextTimeoutMs: Number(value) || 1800 })}
					/>
				</Stack>
			</Card>
		</Stack>
	)
}
