import {
	Alert,
	Badge,
	Button,
	Group,
	Modal,
	Select,
	Stack,
	Tabs,
	Text,
	Textarea,
	TextInput,
	Title,
} from "@mantine/core"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useRef, useState } from "react"
import { clientUuid, type SongyaRecord } from "@clara/shared"
import { clara } from "../client"
import { ErrorPane } from "../components/DataState"
import { MemoryRecallTester } from "./MemoryRecallTester"

export function SongyaMemoryView({ owners }: { owners: string[] }) {
	const client = useQueryClient()
	const [tab, setTab] = useState<string | null>("browse")
	const [query, setQuery] = useState("")
	const [kind, setKind] = useState("memories")
	const [offset, setOffset] = useState(0)
	const [opened, setOpened] = useState<SongyaRecord | null>(null)
	const [draft, setDraft] = useState<{
		id?: string
		text: string
		entities: string
		time: string
		user: string
		key: string
	} | null>(null)
	const [busy, setBusy] = useState(false)
	const opening = useRef(0)
	const [notice, setNotice] = useState("")
	const [failure, setFailure] = useState("")
	const records = useQuery({
		queryKey: ["songya", query, kind, offset],
		queryFn: () => clara.memory.songyaList(query, kind, offset),
	})
	function write(record?: SongyaRecord) {
		setDraft({
			id: record?.id,
			text: "",
			entities: "",
			time: "",
			user: record?.user ?? owners[0],
			key: clientUuid(),
		})
		setFailure("")
	}
	function show(record: SongyaRecord | null) {
		opening.current++
		setOpened(record)
	}
	async function open(id: string, source?: string) {
		const request = ++opening.current
		try {
			const record = await clara.memory.songyaGet(id, source)
			if (request === opening.current) setOpened(record)
		} catch (error) {
			if (request === opening.current) setNotice(String(error))
		}
	}

	async function save() {
		if (!draft?.text.trim()) return
		setBusy(true)
		setFailure("")
		try {
			const input: Record<string, unknown> = { user: draft.user }
			if (draft.id) {
				input.id = draft.id
				input.append = draft.text
			} else {
				input.text = draft.text
				if (draft.entities.trim())
					input.entities = draft.entities
						.split("\n")
						.map((name) => ({ name: name.trim() }))
						.filter((e) => e.name)
				if (draft.time.trim()) input.time = draft.time
			}
			const result = await clara.memory.songyaSave(input, draft.key)
			setNotice(`Songya: ${result.data?.status ?? result.status}`)
			setDraft(null)
			await client.invalidateQueries({ queryKey: ["songya"] })
			if (opened) await open(opened.id)
		} catch (error) {
			setFailure(String(error))
		} finally {
			setBusy(false)
		}
	}
	return (
		<div className="memory-workbench">
			<Stack gap="md" style={{ flex: 1, minHeight: 0 }}>
				<Group justify="space-between" className="memory-toolbar">
					<Title order={2}>Memories</Title>
					<Button onClick={() => write()}>New memory</Button>
				</Group>
				<Text size="sm" c="dimmed">
					Songya · {owners.join(" + ")} · shared entities and topics
				</Text>
				{notice && (
					<Alert onClose={() => setNotice("")} withCloseButton>
						{notice}
					</Alert>
				)}
				<Tabs value={tab} onChange={setTab} className="memory-tabs">
					<Tabs.List grow>
						<Tabs.Tab value="browse">Browse</Tabs.Tab>
						<Tabs.Tab value="recall">Test recall</Tabs.Tab>
					</Tabs.List>
					<Tabs.Panel value="browse" className="memory-browse">
						<Stack style={{ flex: 1, minHeight: 0 }}>
							<Group>
								<TextInput
									aria-label="Search memories"
									placeholder="Find a memory…"
									value={query}
									onChange={(e) => {
										setQuery(e.currentTarget.value)
										setOffset(0)
									}}
								/>
								<Select
									aria-label="Record type"
									value={kind}
									data={["memories", "stories", "entities", "topics"]}
									onChange={(v) => {
										setKind(v ?? "memories")
										setOffset(0)
									}}
								/>
							</Group>
							{records.isError && (
								<ErrorPane error={records.error} onRetry={() => void records.refetch()} />
							)}
							{records.data?.diagnostics?.length ? (
								<Alert color="orange">
									Some records need attention; readable records remain available.
								</Alert>
							) : null}
							<div className="memory-browse-scroll" aria-busy={records.isFetching}>
								<div className="memory-rows">
									{records.data?.items.map((r) => (
										<button
											key={r.id || r.source}
											type="button"
											className="memory-row-button"
											aria-label={`Read ${r.title}`}
											onClick={() => void open(r.id, r.id ? undefined : r.source)}
										>
											<Text component="span" fw={600} size="sm" className="memory-prose">
												{r.title}
											</Text>
											<Text component="span" size="sm" lineClamp={3} className="memory-prose">
												{r.preview}
											</Text>
											<Group component="span">
												<Badge>{r.user?.length ? r.user : "shared"}</Badge>
												{(r.pending === true || r.unconfirmed === true) && (
													<Badge color="orange">Pending</Badge>
												)}
												<Text component="span" size="xs" c="dimmed">
													{r.id}
												</Text>
											</Group>
										</button>
									))}
								</div>
							</div>
							<Group justify="space-between">
								<Button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 25))}>
									Previous
								</Button>
								<Text>{records.data?.total ?? 0} records</Text>
								<Button
									disabled={offset + 25 >= (records.data?.total ?? 0)}
									onClick={() => setOffset(offset + 25)}
								>
									Next
								</Button>
							</Group>
						</Stack>
					</Tabs.Panel>
					<Tabs.Panel value="recall" pt="md">
						<MemoryRecallTester active={tab === "recall"} onOpen={(id) => void open(id)} />
					</Tabs.Panel>
				</Tabs>
				<Modal opened={!!opened} onClose={() => show(null)} title={opened?.title} size="lg">
					<Stack>
						<Text size="xs">
							{opened?.id} · {opened?.user?.length ? opened.user : "shared"}
						</Text>
						{opened?.time && (
							<Text size="sm">
								{opened.time.description ??
									[opened.time.earliest, opened.time.latest].filter(Boolean).join(" – ")}
							</Text>
						)}
						<Text style={{ whiteSpace: "pre-wrap" }}>{opened?.body}</Text>
						{opened?.context && (
							<Text size="sm" style={{ whiteSpace: "pre-wrap" }}>
								{opened.context}
							</Text>
						)}
						{opened?.relations?.map((r, i) => (
							<Button key={i} variant="subtle" onClick={() => void open(r.target)}>
								{r.type}: {r.target}
							</Button>
						))}
						{opened?.kind === "memories" && opened.id && (
							<Button onClick={() => write(opened)}>Enrich memory</Button>
						)}
					</Stack>
				</Modal>
				<Modal
					opened={!!draft}
					onClose={() => {
						if (!busy) setDraft(null)
					}}
					title={draft?.id ? "Enrich memory" : "New memory"}
					size="lg"
				>
					<Stack>
						{failure && <Alert color="red">{failure}</Alert>}
						<Textarea
							disabled={busy}
							label={draft?.id ? "Add to this memory" : "Memory"}
							autosize
							minRows={5}
							value={draft?.text ?? ""}
							onChange={(e) => {
								const text = e.currentTarget.value
								setDraft((d) => d && { ...d, text })
							}}
						/>
						{!draft?.id && (
							<>
								<Textarea
									disabled={busy}
									label="Connected entities, one name per line"
									value={draft?.entities ?? ""}
									onChange={(e) => {
										const entities = e.currentTarget.value
										setDraft((d) => d && { ...d, entities })
									}}
								/>
								<TextInput
									disabled={busy}
									label="When it happened"
									value={draft?.time ?? ""}
									onChange={(e) => {
										const time = e.currentTarget.value
										setDraft((d) => d && { ...d, time })
									}}
								/>
							</>
						)}
						<TextInput
							disabled={busy}
							label="Owner"
							value={draft?.user ?? ""}
							onChange={(e) => {
								const user = e.currentTarget.value
								setDraft((d) => d && { ...d, user })
							}}
						/>
						<Button loading={busy} disabled={!draft?.text.trim()} onClick={() => void save()}>
							Save
						</Button>
					</Stack>
				</Modal>
			</Stack>
		</div>
	)
}
