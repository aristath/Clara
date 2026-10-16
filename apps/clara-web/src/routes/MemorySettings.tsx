import {
	Card,
	Checkbox,
	Code,
	NativeSelect,
	NumberInput,
	PasswordInput,
	SimpleGrid,
	Stack,
	Text,
	TextInput,
	Title,
} from "@mantine/core"
import { useQuery } from "@tanstack/react-query"
import type { Settings } from "@clara/shared"
import { clara } from "../client"
import { ErrorPane } from "../components/DataState"
import { queryKeys } from "../query-keys"

export function memorySettingsDraft(settings: Settings) {
	const context = settings.memoryContext ?? {}
	const config = settings.memoryStore?.mem0 ?? {}
	return {
		memoryBackend: settings.memoryStore?.backend,
		memoryScope: config.userId ?? "",
		memoryCollection: config.collectionName ?? "",
		embeddingModel: config.embeddingModel ?? "",
		embeddingBaseUrl: config.embeddingBaseUrl ?? "",
		embeddingApiKey: config.embeddingApiKey ?? "",
		embeddingDimensions: config.embeddingDims?.toString() ?? "",
		memoryContextEnabled: context.enabled !== false,
		memoryContextLimit: context.limit ?? 5,
		memoryContextMinScore: context.minScore ?? 0.35,
		memoryContextMaxChars: context.maxChars ?? 1600,
		memoryContextTimeoutMs: context.timeoutMs ?? 1800,
	}
}
export type MemorySettingsDraft = ReturnType<typeof memorySettingsDraft>

/** Keep the existing wire format, but never materialize defaults or reconstruct retired settings. */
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
	if (!changed.length && !dimensionsChanged && draft.memoryBackend === before.memoryBackend)
		return settings.memoryStore
	const store = { ...settings.memoryStore }
	if (draft.memoryBackend !== before.memoryBackend) store.backend = draft.memoryBackend
	if (changed.length || dimensionsChanged) {
		store.mem0 = { ...store.mem0 }
		for (const key of changed) {
			const value = draft[key].trim()
			if (key === "memoryScope" && value && !/^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?$/.test(value))
				throw new Error(
					"Memory scope must be a canonical user ID: lowercase letters, numbers, underscores or internal hyphens",
				)
			if (key === "memoryCollection" && value && (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value) || value === ".."))
				throw new Error("Invalid Markdown memory collection name")
			if (value) store.mem0[fields[key]] = value
			else delete store.mem0[fields[key]]
		}
		if (dimensionsChanged) {
			const value = draft.embeddingDimensions.trim()
			if (!value) delete store.mem0.embeddingDims
			else {
				const dimensions = Number(value)
				if (!Number.isSafeInteger(dimensions) || dimensions < 1)
					throw new Error("Embedding dimensions must be a positive integer")
				store.mem0.embeddingDims = dimensions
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
	const effective = configuration.data
	const defaults = effective?.defaults
	return (
		<Stack gap="md">
			<Card className="panel settings-card">
				<Stack gap="sm">
					<Title order={2}>Markdown storage</Title>
					<Text size="sm" c="dimmed">
						Each memory is a Markdown file. Ordinary memories and legacy memories have separate collections.
					</Text>
					<NativeSelect
						label="Memory backend"
						value={draft.memoryBackend === "markdown" ? "markdown" : ""}
						data={[
							{ value: "", label: "Select a backend", disabled: true },
							{ value: "markdown", label: "Markdown files" },
						]}
						onChange={() => onChange({ memoryBackend: "markdown" })}
						description="Selecting Markdown does not migrate existing records."
					/>
					{draft.memoryBackend !== "markdown" && (
						<Text c="orange" size="sm">
							Memory storage is unavailable. Select Markdown files to enable it.
						</Text>
					)}
					<SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm">
						<TextInput
							label="Ordinary memory scope"
							value={draft.memoryScope}
							placeholder={defaults?.scope ?? "Server default"}
							description="Leave blank to inherit the server setting."
							onChange={(event) => onChange({ memoryScope: event.currentTarget.value })}
						/>
						<TextInput
							label="Ordinary memory collection"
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
									<Text size="sm">Ordinary memories</Text>
									<Code block style={{ overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>
										{effective.collections.normal}
									</Code>
								</Stack>
								<Stack gap={4}>
									<Text size="sm">Legacy memories</Text>
									<Code block style={{ overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>
										{effective.collections.legacy}
									</Code>
								</Stack>
							</SimpleGrid>
							<Text size="xs" c="dimmed">
								Locations reflect saved settings. Legacy memories belong to the signed-in user.
							</Text>
						</>
					) : (
						<Text size="sm" c="dimmed">
							Loading storage locations…
						</Text>
					)}
				</Stack>
			</Card>
			<SimpleGrid cols={{ base: 1, xl: 2 }} spacing="md">
				<Card className="panel settings-card">
					<Stack gap="sm">
						<Title order={2}>Automatic recall</Title>
						<Text size="sm" c="dimmed">
							Add relevant ordinary memories to chat context automatically. Clara can still search both
							collections and always receives their taxonomy names when this is off.
						</Text>
						<Checkbox
							label="Recall relevant memories automatically"
							checked={draft.memoryContextEnabled}
							onChange={(event) => onChange({ memoryContextEnabled: event.currentTarget.checked })}
						/>
						<NumberInput
							label="Maximum memories"
							description="Limits automatic recall, not tool searches."
							value={draft.memoryContextLimit}
							min={1}
							max={12}
							allowDecimal={false}
							disabled={!draft.memoryContextEnabled}
							onChange={(value) => onChange({ memoryContextLimit: Number(value) || 5 })}
						/>
						<NumberInput
							label="Minimum relevance score"
							value={draft.memoryContextMinScore}
							min={-10}
							max={10}
							step={0.05}
							disabled={!draft.memoryContextEnabled}
							onChange={(value) => onChange({ memoryContextMinScore: Number(value) || 0 })}
						/>
						<NumberInput
							label="Maximum context characters"
							value={draft.memoryContextMaxChars}
							min={400}
							max={6000}
							step={100}
							disabled={!draft.memoryContextEnabled}
							onChange={(value) => onChange({ memoryContextMaxChars: Number(value) || 1600 })}
						/>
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
				<Card className="panel settings-card">
					<Stack gap="sm">
						<Title order={2}>Semantic search</Title>
						<Text size="sm" c="dimmed">
							Embeddings support semantic and hybrid searches in both collections. Saving memories, text
							searches and taxonomy queries do not need embeddings.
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
			</SimpleGrid>
		</Stack>
	)
}
