import { Button, Card, NumberInput, Select, Stack, Text, Textarea, Title } from "@mantine/core"
import { useQuery } from "@tanstack/react-query"
import type { ChatCompactionSettings } from "@clara/shared"
import { clara } from "../client"

export function CompactionSettings({
	value,
	onChange,
}: {
	value: ChatCompactionSettings
	onChange: (value: ChatCompactionSettings) => void
}) {
	const models = useQuery({
		queryKey: ["compaction-models"],
		queryFn: () => clara.settings.compactionModels(),
		retry: false,
	})
	const options = new Map((models.data?.models ?? []).map((m) => [m.id, { value: m.id, label: m.name }]))
	if (!options.has(value.model)) options.set(value.model, { value: value.model, label: value.model })
	return (
		<Card className="panel settings-card">
			<Stack gap="sm">
				<Title order={2}>Conversation compaction</Title>
				<Text size="sm" c="dimmed">
					Older messages use short summaries in Clara’s context. Full conversations remain on disk and can be
					retrieved when details are needed.
				</Text>
				<NumberInput
					label="Recent messages to keep uncompacted"
					description="Prepared summaries are used once messages leave this window. 0 allows summaries for every prepared message."
					min={0}
					allowDecimal={false}
					allowNegative={false}
					value={value.recentMessages}
					onChange={(n) => onChange({ ...value, recentMessages: typeof n === "number" ? n : 0 })}
				/>
				<Select
					label="Subconscious model"
					description="Models and aliases registered with the inference router, including unloaded models."
					searchable
					allowDeselect={false}
					data={[...options.values()]}
					value={value.model}
					onChange={(model) => {
						if (model) onChange({ ...value, model })
					}}
				/>
				{models.isPending && (
					<Text size="sm" c="dimmed">
						Loading router models…
					</Text>
				)}
				{models.isError && (
					<Text size="sm" c="red">
						Could not load router models. Your selected model is retained.
					</Text>
				)}
				<Button variant="subtle" size="xs" loading={models.isFetching} onClick={() => void models.refetch()}>
					Refresh models
				</Button>
				<Textarea
					label="Compaction prompt"
					description="This instruction is followed by the message to summarize. Chats prepare summaries in the background when a message is sent, using the selected model and prompt."
					value={value.prompt}
					minRows={4}
					autosize
					onChange={(event) => onChange({ ...value, prompt: event.currentTarget.value })}
				/>
			</Stack>
		</Card>
	)
}
