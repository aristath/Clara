import {
	Badge,
	Button,
	Checkbox,
	Group,
	Modal,
	SegmentedControl,
	Stack,
	Tabs,
	Text,
	TextInput,
	Title,
} from "@mantine/core"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useState } from "react"
import { useNavigate } from "react-router"
import type { InspectedMessage, InspectedSession, SubconsciousDetail } from "@clara/shared"
import { clara } from "@/client"
import { ErrorPane, LoadingPane } from "@/components/DataState"
import { formatDateTime } from "@/format"
import { useSessions } from "../chat/session-context"
import { ContextSnapshotView } from "../chat/ChatContextInspector"
import { MessageProse } from "../chat/messages/MessageProse"
import { StructuredToolParts } from "../chat/messages/StructuredToolParts"
import "../chat/chat.css"
import "./subconscious.css"

const json = (value: unknown) => JSON.stringify(value, null, 2)
const time = (value: number | null | undefined) => (value == null ? "Unavailable" : formatDateTime(value))
const labels = { thought: "Private thought", autonomy: "Self-directed time", worker: "Delegated work" }
const privateQuery = { retry: false, gcTime: 0, refetchOnWindowFocus: false } as const

export default function SubconsciousInspector({ onClose }: { onClose: () => void }) {
	const queryClient = useQueryClient()
	const controlKey = ["subconscious-inspector", "control"]
	const control = useQuery({
		...privateQuery,
		queryKey: controlKey,
		queryFn: ({ signal }) => clara.subconscious.control(signal),
		refetchInterval: 5000,
	})
	const toggle = useMutation({
		mutationFn: (enabled: boolean) => clara.subconscious.setEnabled(enabled),
		onMutate: () => queryClient.cancelQueries({ queryKey: controlKey }),
		onSuccess: (state) => {
			queryClient.setQueryData(controlKey, state)
		},
		onError: () => {
			void queryClient.invalidateQueries({ queryKey: controlKey })
		},
	})
	const [selected, setSelected] = useState<string | null>(null)
	const [filter, setFilter] = useState("all")
	const [search, setSearch] = useState("")
	const [refresh, setRefresh] = useState(true)
	const list = useQuery({
		...privateQuery,
		queryKey: ["subconscious-inspector", "sessions"],
		queryFn: ({ signal }) => clara.subconscious.sessions(signal),
		refetchInterval: refresh ? 5000 : false,
	})
	const rows = (list.data?.sessions ?? []).filter(
		(s) =>
			(filter === "all" || (filter === "archived" && s.archivedAt !== null) || filter === s.kind) &&
			`${s.name} ${s.id} ${s.source?.name ?? ""}`.toLowerCase().includes(search.toLowerCase()),
	)
	const activeId = selected ?? rows[0]?.id ?? null
	return (
		<Modal
			opened
			onClose={onClose}
			fullScreen
			title="Subconscious inspector"
			closeButtonProps={{ "aria-label": "Close subconscious inspector" }}
			className="subconscious-inspector"
		>
			<Stack gap="xs" mb="md">
				<Group justify="space-between">
					<Text fw={600}>
						Subconscious & autonomy:{" "}
						{control.data ? (control.data.enabled ? "enabled" : "disabled") : "unavailable"}
					</Text>
					<Button
						disabled={!control.data}
						loading={toggle.isPending}
						aria-pressed={control.data?.enabled ?? false}
						onClick={() => toggle.mutate(!control.data!.enabled)}
					>
						{control.data?.enabled ? "Disable subconscious & autonomy" : "Enable subconscious & autonomy"}
					</Button>
				</Group>
				<Text size="sm" c="dimmed">
					Disabling stops new private thoughts and autonomy runs. Work already in progress can finish.
				</Text>
				{control.error && <ErrorPane error={control.error} onRetry={() => void control.refetch()} />}
				{toggle.error && <ErrorPane error={toggle.error} />}
			</Stack>
			<Group justify="space-between" mb="md">
				<Text c="dimmed" size="sm">
					Read-only access to Clara’s recorded private thinking.
				</Text>
				<Group>
					<Checkbox
						label="Live refresh"
						checked={refresh}
						onChange={(e) => setRefresh(e.currentTarget.checked)}
					/>
					<Button variant="light" onClick={() => void list.refetch()}>
						Refresh sessions
					</Button>
				</Group>
			</Group>
			<div className="subconscious-layout">
				<nav className="subconscious-sessions" aria-label="Private sessions">
					<TextInput
						aria-label="Find private session"
						placeholder="Find a session"
						value={search}
						onChange={(e) => setSearch(e.currentTarget.value)}
					/>
					<SegmentedControl
						aria-label="Session filter"
						value={filter}
						onChange={(value) => {
							setFilter(value)
							setSelected(null)
						}}
						data={[
							{ value: "all", label: "All" },
							{ value: "thought", label: "Thoughts" },
							{ value: "autonomy", label: "Own time" },
							{ value: "archived", label: "Archived" },
						]}
					/>
					{list.isPending ? (
						<LoadingPane label="Loading private sessions" />
					) : list.isError ? (
						<ErrorPane error={list.error} onRetry={() => void list.refetch()} />
					) : (
						<>
							{list.data?.warnings.map((warning) => (
								<Text c="orange" key={warning}>
									{warning}
								</Text>
							))}
							{!rows.length && <Text c="dimmed">No private sessions match this view.</Text>}
							{rows.map((s) => (
								<button
									key={s.id}
									className="subconscious-session"
									aria-pressed={activeId === s.id}
									onClick={() => setSelected(s.id)}
								>
									<strong>{s.name}</strong>
									<span>
										{labels[s.kind]}
										{s.archivedAt !== null ? " · Archived" : ""}
									</span>
									<span>{s.status}</span>
									<span>Started {time(s.createdAt)}</span>
									<span>Updated {time(s.updatedAt)}</span>
									<span className="subconscious-id">{s.id}</span>
									{s.source?.status === "available" && <span>From: {s.source.name}</span>}
								</button>
							))}
						</>
					)}
				</nav>
				<section className="subconscious-content" aria-label="Selected private session">
					{activeId ? (
						<SessionDetail
							key={activeId}
							id={activeId}
							refresh={refresh}
							onSelect={setSelected}
							onClose={onClose}
						/>
					) : (
						<Text c="dimmed">Private thoughts and self-directed sessions appear here when they exist.</Text>
					)}
				</section>
			</div>
		</Modal>
	)
}
function Source({ source, onClose }: { source: InspectedSession["source"]; onClose: () => void }) {
	const sessions = useSessions(),
		navigate = useNavigate()
	if (!source) return null
	if (source.status !== "available")
		return (
			<Text c="dimmed">
				Source conversation {source.status === "missing" ? "no longer exists" : "is inaccessible"}.
			</Text>
		)
	return (
		<Button
			variant="subtle"
			style={{ alignSelf: "flex-start" }}
			onClick={() => {
				sessions.setScope(source.archived ? "archived" : "active")
				sessions.selectSession(source.id!)
				onClose()
				void navigate("/chat")
			}}
		>
			Open source: {source.name}
		</Button>
	)
}
function SessionDetail({
	id,
	refresh,
	onSelect,
	onClose,
}: {
	id: string
	refresh: boolean
	onSelect: (id: string) => void
	onClose: () => void
}) {
	const [tab, setTab] = useState<string | null>("thinking")
	const detail = useQuery({
		...privateQuery,
		queryKey: ["subconscious-inspector", id],
		queryFn: ({ signal }) => clara.subconscious.detail(id, signal),
		refetchInterval: refresh ? 3000 : false,
	})
	if (detail.isPending) return <LoadingPane label="Loading private session" />
	if (detail.isError) return <ErrorPane error={detail.error} onRetry={() => void detail.refetch()} />
	const d = detail.data,
		s = d.session
	return (
		<Stack gap="md">
			<Group justify="space-between">
				<Title order={2}>{s.name}</Title>
				<Badge variant="light">{s.status}</Badge>
			</Group>
			<Text size="sm">
				{labels[s.kind]} · Started {time(s.createdAt)} · Updated {time(s.updatedAt)}
				{s.archivedAt !== null ? ` · Archived ${time(s.archivedAt)}` : ""}
			</Text>
			<Text size="sm" c="dimmed">
				Session {s.id}
			</Text>
			<Source source={s.source} onClose={onClose} />
			{s.pauseReason && <Text c="orange">Paused: {s.pauseReason}</Text>}
			{d.warnings.map((w) => (
				<Text c="orange" key={w}>
					{w}
				</Text>
			))}
			<Tabs value={tab} onChange={setTab} keepMounted={false}>
				<Tabs.List>
					<Tabs.Tab value="thinking">Thinking</Tabs.Tab>
					<Tabs.Tab value="execution">Execution</Tabs.Tab>
					<Tabs.Tab value="context">Saved request</Tabs.Tab>
				</Tabs.List>
				<Tabs.Panel value="thinking" pt="md">
					<Text size="sm" c="dimmed" mb="md">
						Saved conversation in order. Request-only runtime observations and continuation cues are shown
						in Saved request.
					</Text>
					{!d.messages.length ? (
						<Text>No recorded messages.</Text>
					) : (
						d.messages.map((m) => <InspectionMessage key={m.id} message={m} />)
					)}
					{d.contribution && (
						<section className="subconscious-entry">
							<Title order={3}>Returned to source conversation</Title>
							<Text size="sm">{time(d.contribution.createdAt)}</Text>
							<pre>{d.contribution.text}</pre>
						</section>
					)}
				</Tabs.Panel>
				<Tabs.Panel value="execution" pt="md">
					<Execution detail={d} onSelect={onSelect} />
				</Tabs.Panel>
				<Tabs.Panel value="context" pt="md">
					<SavedContext id={id} refresh={refresh} />
				</Tabs.Panel>
			</Tabs>
		</Stack>
	)
}
function InspectionMessage({ message: m }: { message: InspectedMessage }) {
	return (
		<article className="subconscious-entry" data-message-id={m.id}>
			<Group justify="space-between">
				<Text fw={600}>{m.role === "assistant" ? "Subconscious" : "Saved input"}</Text>
				<Text size="sm" c="dimmed">
					{time(m.created_at)} · #{m.id} · {m.state}
				</Text>
			</Group>
			<div className="markdown-content">
				<MessageProse
					parts={m.content.parts}
					streaming={m.state === "streaming"}
					renderPart={(part, index) =>
						part.type === "tool_call" || part.type === "tool_result" ? (
							<StructuredToolParts
								key={index}
								parts={[part]}
								label={
									part.type === "tool_call" && part.shortcode
										? `Inline element: <${part.shortcode.name}>`
										: undefined
								}
							/>
						) : (
							<details key={index}>
								<summary>{part.type}</summary>
								<pre>{json(part)}</pre>
							</details>
						)
					}
				/>
			</div>
			<details>
				<summary>Stored message parts</summary>
				<pre>{json(m.content)}</pre>
			</details>
		</article>
	)
}
function Execution({ detail: d, onSelect }: { detail: SubconsciousDetail; onSelect: (id: string) => void }) {
	return (
		<Stack>
			<Text c="dimmed" size="sm">
				Run and job states are observations. Missing timing or live events are not reconstructed. Live activity
				and context-usage details may be unavailable after a restart.
			</Text>
			{d.schedule && (
				<section className="subconscious-entry">
					<Title order={3}>Self-directed schedule</Title>
					<Text>Next wake: {time(d.schedule.nextWakeAt)}</Text>
					<Text>Last cycle completed: {time(d.schedule.completedAt)}</Text>
					<Text>
						Chosen rest:{" "}
						{d.schedule.lastRestMinutes === null
							? "Configured fallback"
							: `${d.schedule.lastRestMinutes} minutes`}
					</Text>
				</section>
			)}
			{d.queue
				.filter((q) => q.status === "queued" || q.status === "running" || q.status === "failed")
				.map((q) => (
					<Text key={q.id}>
						Queue #{q.id}: {q.status}
						{q.error ? ` · ${q.error}` : ""}
					</Text>
				))}
			{!d.runs.length && <Text>No saved run records.</Text>}
			{d.runs.map((r) => (
				<section className="subconscious-entry" key={r.id}>
					<Title order={3}>Run {r.id}</Title>
					<Text>
						{r.status}
						{r.phase ? ` · ${r.phase}` : ""}
					</Text>
					<Text>
						Started {time(r.createdAt)} · {r.status === "running" ? "Last update" : "Finished"}{" "}
						{time(r.updatedAt)} · {Math.max(0, r.updatedAt - r.createdAt) / 1000}s recorded
					</Text>
					{r.error && <Text c="red">{r.error}</Text>}
					{r.events.length ? (
						<details>
							<summary>Recorded activity and context usage ({r.events.length})</summary>
							<pre>{json(r.events)}</pre>
						</details>
					) : (
						<Text c="dimmed">Detailed activity and context usage unavailable.</Text>
					)}
				</section>
			))}
			<Title order={3}>Tool jobs</Title>
			{!d.jobs.length && <Text>No recorded tool jobs.</Text>}
			{d.jobs.map((j) => (
				<section key={j.id} className="subconscious-entry">
					<Text fw={600}>
						{j.name} · {j.status}
					</Text>
					<Text size="sm">
						{j.id} · {time(j.createdAt)} to {time(j.updatedAt)}
					</Text>
					<Text size="sm">
						Result delivered: {j.deliveredAt === null ? "Not delivered" : time(j.deliveredAt)}
						{j.eventStatus ? ` · Continuation: ${j.eventStatus}` : ""}
					</Text>
					{j.outcome && <pre>{j.outcome}</pre>}
					<JobDetails id={d.session.id} jobId={j.id} />
				</section>
			))}
			{!!d.children.length && <Title order={3}>Delegated work</Title>}
			{d.children.map((s) => (
				<Button key={s.id} variant="light" onClick={() => onSelect(s.id)}>
					{s.name} · {s.status} · {time(s.createdAt)}
				</Button>
			))}
			{!!d.results.length && <Title order={3}>Saved tool results</Title>}
			{d.results.map((r) => (
				<SavedResult key={r.id} id={d.session.id} resultId={r.id} />
			))}
		</Stack>
	)
}
function JobDetails({ id, jobId }: { id: string; jobId: string }) {
	const [open, setOpen] = useState(false)
	const data = useQuery({
		...privateQuery,
		queryKey: ["subconscious-inspector", id, "job", jobId],
		queryFn: ({ signal }) => clara.subconscious.job(id, jobId, signal),
		enabled: open,
		refetchInterval: open ? 3000 : false,
	})
	return (
		<details onToggle={(e) => setOpen(e.currentTarget.open)}>
			<summary>Saved arguments and result</summary>
			{data.isError ? (
				<ErrorPane error={data.error} onRetry={() => void data.refetch()} />
			) : !data.data ? (
				<Text>Loading saved job…</Text>
			) : (
				<>
					<details>
						<summary>Recorded job state</summary>
						<pre>{json(data.data.record)}</pre>
					</details>
					<Text>Arguments{data.data.arguments === null ? " unavailable" : ""}</Text>
					<pre>{json(data.data.arguments)}</pre>
					<Text>{data.data.resultAvailable ? "Saved result" : "Result unavailable or not yet recorded"}</Text>
					{data.data.resultAvailable && <pre>{json(data.data.result)}</pre>}
				</>
			)}
		</details>
	)
}
function SavedResult({ id, resultId }: { id: string; resultId: string }) {
	const [open, setOpen] = useState(false)
	const data = useQuery({
		...privateQuery,
		queryKey: ["subconscious-inspector", id, "result", resultId],
		queryFn: ({ signal }) => clara.subconscious.result(id, resultId, signal),
		enabled: open,
	})
	return (
		<details onToggle={(e) => setOpen(e.currentTarget.open)}>
			<summary>Result {resultId}</summary>
			{data.isError ? (
				<ErrorPane error={data.error} onRetry={() => void data.refetch()} />
			) : (
				<pre>{data.data?.content ?? "Loading saved result…"}</pre>
			)}
		</details>
	)
}
function SavedContext({ id, refresh }: { id: string; refresh: boolean }) {
	const data = useQuery({
		...privateQuery,
		queryKey: ["subconscious-inspector", id, "context"],
		queryFn: ({ signal }) => clara.subconscious.context(id, signal),
		refetchInterval: refresh ? 5000 : false,
	})
	return (
		<Stack>
			<Text c="dimmed" size="sm">
				Only the latest actual request is retained per session. Its run and request number identify the
				generation it belongs to. Earlier requests are unavailable.
			</Text>
			{data.isPending ? (
				<LoadingPane label="Loading saved request" />
			) : data.isError ? (
				<ErrorPane error={data.error} onRetry={() => void data.refetch()} />
			) : data.data.snapshot ? (
				<ContextSnapshotView snapshot={data.data.snapshot} />
			) : (
				<Text>No saved request is available for this session. Inspection does not create one.</Text>
			)}
		</Stack>
	)
}
