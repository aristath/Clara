import { memoryContextFromSettings } from "@clara/shared"
import {
	Card,
	Checkbox,
	Code,
	NumberInput,
	PasswordInput,
	SimpleGrid,
	Stack,
	Text,
	TextInput,
	Title,
	Textarea,
	Button,
} from "@mantine/core"
import { useQuery } from "@tanstack/react-query"
import type { Settings, MemoryConfiguration } from "@clara/shared"
import { clara } from "../client"
import { ErrorPane } from "../components/DataState"
import { queryKeys } from "../query-keys"

export function memorySettingsDraft(settings: Settings) {
	const context = memoryContextFromSettings(settings)
	const config = settings.memoryStore ?? {}
	return {
		memoryEngine: settings.memoryEngine ?? "songya",
		memoryRevisionPrompt: settings.memoryStore?.revisionPrompt,
		memoryReviewPrompt: settings.memoryStore?.reviewPrompt,
		memoryOrganizationPrompt: config.organizationPrompt,
		memoryOrganizationNeighbors: config.organizationNeighbors ?? 8,
		memoryScope: config.userId ?? "",
		memoryCollection: config.collectionName ?? "",
		embeddingModel: config.embeddingModel ?? "",
		embeddingBaseUrl: config.embeddingBaseUrl ?? "",
		embeddingApiKey: config.embeddingApiKey ?? "",
		embeddingDimensions: config.embeddingDims?.toString() ?? "",
		memoryContextEnabled: context.enabled !== false,
		memoryContextUserLimit: context.user.limit,
		memoryContextUserMinScore: context.user.minScore,
		memoryContextAssistantLimit: context.assistant.limit,
		memoryContextAssistantMinScore: context.assistant.minScore,
		memoryContextTimeoutMs: context.timeoutMs ?? 1800,
	}
}
export type MemorySettingsDraft = ReturnType<typeof memorySettingsDraft>

/** Save only edited Markdown settings, leaving inherited defaults absent. */
export function memoryStoreFromDraft(draft: MemorySettingsDraft, settings: Settings): Settings["memoryStore"] {
	const before = memorySettingsDraft(settings)
	const fields = {
		memoryScope: "userId",
		memoryCollection: "collectionName",
		embeddingModel: "embeddingModel",
		embeddingBaseUrl: "embeddingBaseUrl",
		embeddingApiKey: "embeddingApiKey",
	} as const
	const changed = (Object.keys(fields) as (keyof typeof fields)[]).filter((key) => draft[key] !== before[key])
	const dimensionsChanged = draft.embeddingDimensions !== before.embeddingDimensions
	const promptFields = {
		memoryRevisionPrompt: "revisionPrompt",
		memoryReviewPrompt: "reviewPrompt",
		memoryOrganizationPrompt: "organizationPrompt",
	} as const
	const promptsChanged = (Object.keys(promptFields) as (keyof typeof promptFields)[]).filter(
		(key) => draft[key] !== before[key],
	)
	const organizationChanged = draft.memoryOrganizationNeighbors !== before.memoryOrganizationNeighbors
	if (!changed.length && !dimensionsChanged && !promptsChanged.length && !organizationChanged)
		return settings.memoryStore
	const store = { ...settings.memoryStore }
	if (draft.memoryOrganizationNeighbors !== before.memoryOrganizationNeighbors)
		store.organizationNeighbors = draft.memoryOrganizationNeighbors
	for (const key of promptsChanged) {
		if (draft[key]?.trim()) store[promptFields[key]] = draft[key]
		else delete store[promptFields[key]]
	}
	if (changed.length || dimensionsChanged) {
		for (const key of changed) {
			const value = draft[key].trim()
			if (key === "memoryScope" && value && !/^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?$/.test(value))
				throw new Error(
					"Memory scope must be a canonical user ID: lowercase letters, numbers, underscores or internal hyphens",
				)
			if (key === "memoryCollection" && value && (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value) || value === ".."))
				throw new Error("Invalid Markdown memory collection name")
			if (value) store[fields[key]] = value
			else delete store[fields[key]]
		}
		if (dimensionsChanged) {
			const value = draft.embeddingDimensions.trim()
			if (!value) delete store.embeddingDims
			else {
				const dimensions = Number(value)
				if (!Number.isSafeInteger(dimensions) || dimensions < 1)
					throw new Error("Embedding dimensions must be a positive integer")
				store.embeddingDims = dimensions
			}
		}
	}
	return store
}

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
	const data: MemoryConfiguration | undefined = configuration.data
	const songya = data?.engine === "songya" ? data : undefined
	const effective = data?.engine === "songya" ? undefined : data
	const legacy = draft.memoryEngine === "legacy"
	const defaults = effective?.defaults
	return (
		<Stack gap="md">
			{!legacy && configuration.isError && (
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
						<Text size="sm" c="dimmed">
							Legacy storage, processing and controls are disabled. Its files and unfinished work are
							retained.
						</Text>
					</Stack>
				</Card>
			)}
			{legacy && (
				<>
					<Card className="panel settings-card">
						<Stack gap="sm">
							<Title order={2}>Markdown storage</Title>
							<Text size="sm" c="dimmed">
								Each memory is a Markdown file. All memories share one collection. Optional taxonomy
								labels help organize them.
							</Text>
							<SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm">
								<TextInput
									label="Memory scope"
									value={draft.memoryScope}
									placeholder={defaults?.scope ?? "Server default"}
									description="Leave blank to inherit the server setting."
									onChange={(event) => onChange({ memoryScope: event.currentTarget.value })}
								/>
								<TextInput
									label="Memory collection"
									value={draft.memoryCollection}
									placeholder={defaults?.collection ?? "Server default"}
									description="Changing scope or collection selects different files; it does not move memories."
									onChange={(event) => onChange({ memoryCollection: event.currentTarget.value })}
								/>
							</SimpleGrid>
							{configuration.isError ? (
								<ErrorPane error={configuration.error} onRetry={() => void configuration.refetch()} />
							) : effective ? (
								<>
									<Text size="sm" fw={500}>
										Saved storage locations
									</Text>
									<SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm">
										<Stack gap={4}>
											<Text size="sm">Memories</Text>
											<Code block style={{ overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>
												{effective.collections.normal}
											</Code>
										</Stack>
									</SimpleGrid>
									<Text size="xs" c="dimmed">
										The location reflects saved settings. All memories use this collection.
									</Text>
								</>
							) : (
								<Text size="sm" c="dimmed">
									Loading storage locations…
								</Text>
							)}
						</Stack>
					</Card>
					<Card className="panel settings-card">
						<Stack gap="sm">
							<Title order={2}>Memory processing</Title>
							<Text size="sm" c="dimmed">
								Between 1 a.m. and 6 a.m. local time, after five idle minutes, memory workers process
								incoming accounts and organize related existing memories using xhigh reasoning. MAGI
								reviews each proposal and publishes approved changes. Rejected proposals return to the
								same worker for refinement. New memories save immediately; unfinished processing waits
								for the next night.
							</Text>
							<Text size="sm" c="dimmed">
								Memory length follows its purpose and substance. Embedding matches are candidates;
								unrelated memories stay untouched.
							</Text>
							<SimpleGrid cols={{ base: 1, sm: 2 }}>
								<NumberInput
									label="Related candidates per organization"
									min={1}
									allowDecimal={false}
									value={draft.memoryOrganizationNeighbors}
									onChange={(value) => onChange({ memoryOrganizationNeighbors: Number(value) || 8 })}
								/>
							</SimpleGrid>
							{(
								[
									["revision", "memoryRevisionPrompt", "Revision prompt"],
									["review", "memoryReviewPrompt", "Review prompt"],
									["organization", "memoryOrganizationPrompt", "Organization prompt"],
								] as const
							).map(([stage, key, label]) => {
								return (
									<Stack key={stage} gap="xs">
										<Textarea
											label={label}
											autosize
											minRows={10}
											value={draft[key] ?? effective?.[`${stage}Prompt`] ?? ""}
											onChange={(event) => onChange({ [key]: event.currentTarget.value })}
										/>
										<Button variant="subtle" onClick={() => onChange({ [key]: undefined })}>
											Use default {label.toLowerCase()}
										</Button>
									</Stack>
								)
							})}
						</Stack>
					</Card>
				</>
			)}
			<SimpleGrid cols={{ base: 1, xl: 2 }} spacing="md">
				<Card className="panel settings-card">
					<Stack gap="sm">
						<Title order={2}>Automatic recall</Title>
						<Text size="sm" c="dimmed">
							These settings apply to all chats and private thinking. Memory access stays scoped to each
							conversation.
						</Text>
						<Text size="sm" c="dimmed">
							Add relevant memories to chat context automatically. Clara can still search memory when this
							is off.
						</Text>
						<Checkbox
							label="Recall relevant memories automatically"
							checked={draft.memoryContextEnabled}
							onChange={(event) => onChange({ memoryContextEnabled: event.currentTarget.checked })}
						/>
						<Text size="sm" c="dimmed">
							Recollections appear beside the message that evoked them, separately from the discussion.
							Counts limit retrieved candidates; duplicates and low scores are skipped without
							replacements. Zero disables that side. Full memories are included within the model’s context
							window.
						</Text>
						{(["User", "Assistant"] as const).map((side) => (
							<SimpleGrid key={side} cols={2}>
								<NumberInput
									label={
										side === "User" ? "Memories per user message" : "Memories per Clara response"
									}
									value={draft[`memoryContext${side}Limit`]}
									min={0}
									max={100}
									allowDecimal={false}
									disabled={!draft.memoryContextEnabled}
									onChange={(value) =>
										onChange({ [`memoryContext${side}Limit`]: Number(value) || 0 })
									}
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
									onChange={(value) =>
										onChange({ [`memoryContext${side}MinScore`]: Number(value) || 0 })
									}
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
				{legacy && (
					<Card className="panel settings-card">
						<Stack gap="sm">
							<Title order={2}>Semantic search</Title>
							<Text size="sm" c="dimmed">
								Embeddings support semantic and hybrid searches in the unified collection. Saving
								memories, text searches and taxonomy queries do not need embeddings.
							</Text>
							<Text size="sm" c="dimmed">
								Leave fields blank to inherit server configuration.
							</Text>
							<TextInput
								label="Embedding model"
								value={draft.embeddingModel}
								placeholder={defaults?.embedding.model ?? "Server default"}
								onChange={(event) => onChange({ embeddingModel: event.currentTarget.value })}
							/>
							<NumberInput
								label="Embedding dimensions"
								value={draft.embeddingDimensions}
								placeholder={defaults?.embedding.dimensions.toString() ?? "Server default"}
								min={1}
								allowDecimal={false}
								onChange={(value) => onChange({ embeddingDimensions: String(value) })}
							/>
							<TextInput
								label="Embedding base URL"
								value={draft.embeddingBaseUrl}
								placeholder={defaults?.embedding.baseUrl ?? "Server default"}
								onChange={(event) => onChange({ embeddingBaseUrl: event.currentTarget.value })}
							/>
							<PasswordInput
								label="Embedding API key"
								value={draft.embeddingApiKey}
								placeholder="Server default"
								onChange={(event) => onChange({ embeddingApiKey: event.currentTarget.value })}
							/>
						</Stack>
					</Card>
				)}
			</SimpleGrid>
		</Stack>
	)
}
