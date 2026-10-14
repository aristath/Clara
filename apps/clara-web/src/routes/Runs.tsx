import {
	ActionIcon,
	Alert,
	Badge,
	Button,
	Card,
	Code,
	Group,
	ScrollArea,
	SimpleGrid,
	Stack,
	Text,
	Title,
	Tooltip,
} from "@mantine/core"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Play, RefreshCw, Square } from "lucide-react"
import { useState } from "react"
import { clara } from "../client"
import { ErrorPane, LoadingPane, errorMessage } from "../components/DataState"
import { formatDateTime, type RunDetail, type RunListItem, type RunViewEvent } from "@clara/shared"
import { queryKeys } from "../query-keys"

export function Runs() {
	const queryClient = useQueryClient()
	const runsQuery = useQuery({
		queryKey: queryKeys.runs.all,
		queryFn: () => clara.runs.list(80),
		refetchInterval: 5_000,
	})
	const [selectedId, setSelectedId] = useState<string | null>(null)
	const [notice, setNotice] = useState("")
	const runs = runsQuery.data ?? []
	const activeId = selectedId && runs.some((run) => run.id === selectedId) ? selectedId : (runs[0]?.id ?? null)
	const runQuery = useQuery({
		queryKey: queryKeys.runs.detail(activeId),
		queryFn: () => (activeId ? clara.runs.get(activeId) : Promise.resolve(null)),
		enabled: Boolean(activeId),
		refetchInterval: 5_000,
	})
	const stopMutation = useMutation({
		mutationFn: async (run: RunListItem) => {
			if (run.kind === "chat") {
				await clara.chat.stopRun(run.id)
			} else if (run.refId) {
				await clara.playbooks.stopRun(run.refId)
			}
		},
		onSuccess: async () => {
			setNotice("Stopped")
			await refreshRuns(queryClient)
		},
		onError: (error) => setNotice(errorMessage(error)),
	})
	const retryMutation = useMutation({
		mutationFn: async (detail: RunDetail) => {
			if (detail.run.kind !== "playbook" || !detail.run.refId)
				throw new Error("Only playbook runs can be retried")
			const body = await clara.playbooks.startRun(detail.run.refId, {
				inputs: detail.inputs ?? {},
				reasoning_effort: detail.reasoningEffort,
			})
			await drainStream(body)
		},
		onSuccess: async () => {
			setNotice("Retry started")
			await refreshRuns(queryClient)
		},
		onError: (error) => setNotice(errorMessage(error)),
	})

	if (runsQuery.isLoading) return <LoadingPane label="Loading runs" />
	if (runsQuery.isError) return <ErrorPane error={runsQuery.error} onRetry={() => void runsQuery.refetch()} />

	const detail = runQuery.data
	const selected = detail?.run ?? runs.find((run) => run.id === activeId) ?? null

	function refresh() {
		setNotice("")
		void runsQuery.refetch()
		void runQuery.refetch()
	}

	return (
		<Stack gap="md" className="fill">
			<Group justify="space-between" align="flex-start">
				<div>
					<Text c="dimmed" size="sm">
						{runs.length} recent runs
					</Text>
				</div>
				<Tooltip label="Refresh runs">
					<ActionIcon aria-label="Refresh runs" variant="light" onClick={refresh}>
						<RefreshCw size={16} />
					</ActionIcon>
				</Tooltip>
			</Group>

			{notice ? (
				<Alert color={isErrorNotice(notice) ? "red" : "teal"} variant="light">
					{notice}
				</Alert>
			) : null}

			<SimpleGrid cols={{ base: 1, md: 2 }} spacing="md" className="split-grid">
				<Card className="panel scroll-panel">
					<ScrollArea h="100%">
						<Stack gap="xs">
							{runs.map((run) => (
								<RunButton
									key={run.id}
									run={run}
									active={run.id === activeId}
									onClick={() => setSelectedId(run.id)}
								/>
							))}
							{runs.length === 0 ? (
								<Text c="dimmed" size="sm" p="md">
									No runs recorded yet.
								</Text>
							) : null}
						</Stack>
					</ScrollArea>
				</Card>
				<Card className="panel scroll-panel">
					{runQuery.isLoading ? <LoadingPane label="Loading run" /> : null}
					{selected ? (
						<Stack gap="md" h="100%">
							<Group justify="space-between" align="flex-start">
								<div className="min-w-0">
									<Title order={2} lineClamp={1}>
										{selected.title}
									</Title>
									<Text size="xs" c="dimmed">
										{selected.kind}
										{selected.refId ? ` · ${selected.refId}` : ""}
									</Text>
								</div>
								<Group gap="xs">
									<Badge color={statusColor(selected.status)} variant="light">
										{selected.status}
									</Badge>
									{selected.status === "running" ? (
										<Button
											size="xs"
											color="red"
											variant="light"
											leftSection={<Square size={14} />}
											loading={stopMutation.isPending}
											onClick={() => stopMutation.mutate(selected)}
										>
											Stop
										</Button>
									) : selected.kind === "playbook" && selected.refId && detail ? (
										<Button
											size="xs"
											variant="light"
											leftSection={<Play size={14} />}
											loading={retryMutation.isPending}
											onClick={() => retryMutation.mutate(detail)}
										>
											Retry
										</Button>
									) : null}
								</Group>
							</Group>
							{selected.error ? (
								<Alert color="red" variant="light">
									{selected.error}
								</Alert>
							) : null}
							{selected.summary ? <Code block>{selected.summary}</Code> : null}
							{detail?.inputs && Object.keys(detail.inputs).length > 0 ? (
								<Code block>{JSON.stringify(detail.inputs, null, 2)}</Code>
							) : null}
							<ScrollArea className="run-events-scroll">
								<Stack gap="xs">
									{(detail?.events ?? []).map((event) => (
										<RunEventRow key={event.id} event={event} />
									))}
									{detail && detail.events.length === 0 ? (
										<Text c="dimmed" size="sm">
											No events recorded.
										</Text>
									) : null}
								</Stack>
							</ScrollArea>
						</Stack>
					) : (
						<Text c="dimmed" size="sm">
							Select a run.
						</Text>
					)}
				</Card>
			</SimpleGrid>
		</Stack>
	)
}

function RunButton({ run, active, onClick }: { run: RunListItem; active: boolean; onClick: () => void }) {
	return (
		<button className={active ? "list-row active" : "list-row"} onClick={onClick} type="button">
			<Group justify="space-between" wrap="nowrap" align="flex-start">
				<div className="min-w-0">
					<Text size="sm" fw={700}>
						{run.title}
					</Text>
					<Text size="xs" c="dimmed">
						{run.refId ?? run.id}
					</Text>
					<Text size="xs" c="dimmed">
						{formatDateTime(run.updatedAt ?? run.finishedAt ?? run.startedAt ?? run.createdAt, "unknown")}
					</Text>
					{run.error ? (
						<Text size="xs" c="red" lineClamp={1}>
							{run.error}
						</Text>
					) : null}
				</div>
				<Badge color={statusColor(run.status)} variant="light">
					{run.status}
				</Badge>
			</Group>
		</button>
	)
}

function RunEventRow({ event }: { event: RunViewEvent }) {
	return (
		<div className="run-event-row">
			<Group justify="space-between" gap="xs" mb={5}>
				<Badge size="xs" variant="light">
					{event.eventType}
				</Badge>
				<Text size="xs" c="dimmed">
					{formatDateTime(event.createdAt, "unknown")}
				</Text>
			</Group>
			<Code block>{eventText(event)}</Code>
		</div>
	)
}

function statusColor(status: string): string {
	if (status === "done") return "teal"
	if (status === "error") return "red"
	if (status === "running") return "yellow"
	if (status === "cancelled") return "gray"
	if (status === "interrupted") return "orange"
	return "gray"
}

function eventText(event: RunViewEvent): string {
	if (typeof event.payload === "string") return event.payload
	if (event.payload && typeof event.payload === "object") {
		const payload = event.payload as Record<string, unknown>
		for (const key of ["text", "error", "output", "warning", "summary"]) {
			if (typeof payload[key] === "string") return payload[key]
		}
	}
	return JSON.stringify(event.payload, null, 2)
}

async function drainStream(body: ReadableStream<Uint8Array>) {
	const reader = body.getReader()
	while (!(await reader.read()).done) {
		// Drain playbook output so the retry request can complete cleanly.
	}
}

async function refreshRuns(queryClient: ReturnType<typeof useQueryClient>) {
	await Promise.all([
		queryClient.invalidateQueries({ queryKey: queryKeys.runs.all }),
		queryClient.invalidateQueries({ queryKey: queryKeys.runs.detailAll }),
	])
}

function isErrorNotice(value: string): boolean {
	return /\b(error|failed|invalid|not found|only)\b/i.test(value)
}
