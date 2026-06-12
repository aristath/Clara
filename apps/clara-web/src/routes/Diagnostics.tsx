import {
	ActionIcon,
	Alert,
	Badge,
	Button,
	Card,
	Group,
	Progress,
	SimpleGrid,
	Stack,
	Table,
	Text,
	Title,
	Tooltip,
} from "@mantine/core"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Activity, Bell, Brain, CheckCircle2, HardDrive, RefreshCw, Server, TriangleAlert } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import {
	formatDateTime,
	firstNonEmpty,
	formatElapsedDuration,
	formatRelativeAge,
	formatTimeOfDay,
	isAbortError,
	readActivityStream,
	type ActivityEnvelope,
	type ScheduledTaskSnapshot,
	type SchedulerSnapshot,
	type WorkItemSnapshot,
} from "@clara/shared"
import { clara } from "../client"
import { ErrorPane, LoadingPane, errorMessage } from "../components/DataState"
import { MetricCard } from "../components/MetricCard"
import { queryKeys } from "../query-keys"

export function Diagnostics() {
	const queryClient = useQueryClient()
	const [notificationPermission, setNotificationPermission] = useState(
		typeof Notification === "undefined" ? "unsupported" : Notification.permission,
	)
	const [notice, setNotice] = useState("")
	const [activityStatus, setActivityStatus] = useState<"connecting" | "live" | "offline">("connecting")
	const [activityEvents, setActivityEvents] = useState<ActivityEnvelope[]>([])
	const [lastHeartbeat, setLastHeartbeat] = useState<ActivityEnvelope | null>(null)
	const activitySeqRef = useRef(0)

	const diagnosticsQuery = useQuery({
		queryKey: queryKeys.diagnostics,
		queryFn: () => clara.diagnostics.get(),
		refetchInterval: 30_000,
	})
	const schedulerQuery = useQuery({
		queryKey: queryKeys.scheduler,
		queryFn: () => clara.scheduler.get(),
		refetchInterval: 10_000,
	})

	const indexMutation = useMutation({
		mutationFn: () => clara.chatEmbeddings.index(1000),
		onSuccess: async (result) => {
			setNotice(`Indexed ${result.indexed ?? 0}, skipped ${result.skipped ?? 0}`)
			await queryClient.invalidateQueries({ queryKey: queryKeys.diagnostics })
		},
		onError: (error) => setNotice(errorMessage(error)),
	})

	useEffect(() => {
		let stopped = false
		let controller: AbortController | null = null
		let retryTimer: number | null = null

		const connect = async () => {
			controller = new AbortController()
			setActivityStatus("connecting")
			try {
				const body = await clara.activity.openStream(activitySeqRef.current, controller.signal)
				if (stopped || controller.signal.aborted) return
				setActivityStatus("live")
				await readActivityStream(
					body,
					(event) => {
						activitySeqRef.current = Math.max(activitySeqRef.current, event.seq)
						if (event.type === "system.heartbeat") {
							setLastHeartbeat(event)
							return
						}
						setActivityEvents((current) =>
							[event, ...current.filter((item) => item.seq !== event.seq)].slice(0, 30),
						)
					},
					{
						isActive: () => !stopped && !controller?.signal.aborted,
					},
				)
				if (!stopped) {
					setActivityStatus("offline")
					retryTimer = window.setTimeout(() => void connect(), 1200)
				}
			} catch (error) {
				if (stopped || isAbortError(error)) return
				setActivityStatus("offline")
				retryTimer = window.setTimeout(() => void connect(), 2500)
			}
		}

		void connect()
		return () => {
			stopped = true
			if (retryTimer) clearTimeout(retryTimer)
			controller?.abort()
		}
	}, [])

	function refresh() {
		setNotice("")
		void diagnosticsQuery.refetch()
		void schedulerQuery.refetch()
	}

	if (diagnosticsQuery.isLoading && !diagnosticsQuery.data) return <LoadingPane label="Loading diagnostics" />
	if (diagnosticsQuery.isError) return <ErrorPane error={diagnosticsQuery.error} onRetry={refresh} />

	const diagnostics = diagnosticsQuery.data
	const scheduler = schedulerQuery.data
	if (!diagnostics) return null

	async function requestNotifications() {
		if (typeof Notification === "undefined") return
		setNotificationPermission(await Notification.requestPermission())
	}

	const embeddingCoverage = diagnostics.memory?.chatEmbeddings?.coverage ?? 0
	const diskPercent = capacityPercent(diagnostics.disk?.capacity)
	const schedulerBusy = Boolean(scheduler?.agent?.busy)
	const mcpDetail =
		firstNonEmpty(
			diagnostics.mcp?.connected?.map((server) => `${server.name}:${server.tools}`).join(" · "),
			diagnostics.mcp?.error,
		) ?? "none"

	return (
		<Stack gap="md" className="diagnostics-workbench">
			<Group justify="space-between" align="flex-start">
				<div>
					<Title order={1}>Diagnostics</Title>
					<Text c="dimmed" size="sm">
						Service, scheduler, MCP, memory, and disk state
					</Text>
				</div>
				<Group gap="xs">
					{diagnosticsQuery.isFetching || schedulerQuery.isFetching ? (
						<Badge variant="light">refreshing</Badge>
					) : null}
					<Tooltip label="Refresh diagnostics">
						<ActionIcon aria-label="Refresh diagnostics" onClick={refresh} variant="light">
							<RefreshCw size={16} />
						</ActionIcon>
					</Tooltip>
				</Group>
			</Group>

			{notice ? (
				<Alert color={notice.toLowerCase().includes("failed") ? "red" : "teal"} variant="light">
					{notice}
				</Alert>
			) : null}

			<SimpleGrid cols={{ base: 1, sm: 2, lg: 4 }} spacing="md">
				<MetricCard
					label="LLM"
					value={diagnostics.llm?.ok ? "healthy" : "offline"}
					detail={
						firstNonEmpty(diagnostics.settings.defaultModel, diagnostics.llm?.error) ?? "no default model"
					}
					color={diagnostics.llm?.ok ? "teal" : "red"}
					icon={diagnostics.llm?.ok ? <CheckCircle2 size={18} /> : <TriangleAlert size={18} />}
				/>
				<MetricCard
					label="Scheduler"
					value={schedulerBusy ? "busy" : diagnostics.scheduler?.started ? "idle" : "stopped"}
					detail={`${scheduler?.summary?.enabledTasks ?? 0}/${scheduler?.summary?.tasks ?? 0} tasks · ${scheduler?.summary?.activeWork ?? 0} active`}
					color={schedulerBusy ? "orange" : diagnostics.scheduler?.started ? "teal" : "red"}
					icon={<Activity size={18} />}
				/>
				<MetricCard
					label="MCP"
					value={
						diagnostics.mcp?.ok
							? `${diagnostics.mcp.connected?.length ?? 0}/${diagnostics.mcp.configured ?? 0}`
							: "error"
					}
					detail={mcpDetail}
					color={diagnostics.mcp?.ok ? "teal" : "red"}
					icon={<Server size={18} />}
				/>
				<MetricCard
					label="Disk"
					value={diagnostics.disk?.capacity ?? "?"}
					detail={`${diagnostics.disk?.available ?? "?"} free on ${diagnostics.disk?.mount ?? "?"}`}
					color={diskPercent > 90 ? "red" : diskPercent > 75 ? "orange" : "teal"}
					icon={<HardDrive size={18} />}
				/>
			</SimpleGrid>

			<div className="diagnostics-grid">
				<Card className="panel diagnostics-card">
					<Stack gap="md">
						<Group justify="space-between">
							<div>
								<Text size="xs" fw={800} c="dimmed" tt="uppercase">
									Runtime
								</Text>
								<Text fw={800}>
									Service up {formatElapsedDuration(diagnostics.uptimeSeconds * 1000)}
								</Text>
							</div>
							<Badge variant="light">{formatDateTime(diagnostics.now)}</Badge>
						</Group>
						<SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm">
							<Fact label="Model" value={firstNonEmpty(diagnostics.settings.defaultModel) ?? "none"} />
							<Fact
								label="Context"
								value={`${diagnostics.defaultModelCapabilities.contextWindow ?? "unknown"} tokens`}
							/>
							<Fact
								label="Vision"
								value={diagnostics.defaultModelCapabilities.multimodal ? "yes" : "no"}
							/>
							<Fact label="Tools" value={diagnostics.defaultModelCapabilities.tools ? "yes" : "no"} />
							<Fact label="Balanced" value={diagnostics.recommendedModels?.balanced?.text ?? "none"} />
							<Fact
								label="Vision Model"
								value={diagnostics.recommendedModels?.balanced?.vision ?? "none"}
								tone={diagnostics.recommendedModels?.balanced?.vision ? "normal" : "bad"}
							/>
							<Fact label="Workspace" value={diagnostics.settings.workspace ?? "none"} />
							<Fact label="Post Run Hook" value={diagnostics.settings.postRunHook?.taskId ?? "none"} />
						</SimpleGrid>
					</Stack>
				</Card>

				<Card className="panel diagnostics-card">
					<Stack gap="md">
						<Group justify="space-between" align="flex-start">
							<div>
								<Text size="xs" fw={800} c="dimmed" tt="uppercase">
									Memory
								</Text>
								<Text fw={800}>Chat embeddings {embeddingCoverage}%</Text>
							</div>
							<Button
								leftSection={<Brain size={15} />}
								onClick={() => indexMutation.mutate()}
								loading={indexMutation.isPending}
								variant="light"
								size="xs"
							>
								Index
							</Button>
						</Group>
						<Progress value={embeddingCoverage} color={embeddingCoverage < 80 ? "orange" : "teal"} />
						<SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm">
							<Fact
								label="Embeddings"
								value={`${diagnostics.memory?.chatEmbeddings?.embeddings ?? 0}/${diagnostics.memory?.chatEmbeddings?.messages ?? 0}`}
							/>
							<Fact
								label="Pending Review"
								value={String(diagnostics.memory?.chatEmbeddings?.pendingReviewMessages ?? 0)}
							/>
							<Fact
								label="Context"
								value={diagnostics.memory?.context?.enabled === false ? "off" : "on"}
								tone={diagnostics.memory?.context?.enabled === false ? "bad" : "normal"}
							/>
							<Fact
								label="Review Task"
								value={diagnostics.memory?.reviewTask?.enabled ? "scheduled" : "disabled"}
								tone={diagnostics.memory?.reviewTask?.enabled ? "normal" : "bad"}
							/>
						</SimpleGrid>
					</Stack>
				</Card>

				<Card className="panel diagnostics-card">
					<Stack gap="md">
						<Group justify="space-between" align="flex-start">
							<div>
								<Text size="xs" fw={800} c="dimmed" tt="uppercase">
									Notifications
								</Text>
								<Text fw={800}>{notificationPermission}</Text>
							</div>
							<Button
								leftSection={<Bell size={15} />}
								onClick={() => void requestNotifications()}
								disabled={notificationPermission !== "default"}
								variant="light"
								size="xs"
							>
								Enable
							</Button>
						</Group>
						<SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm">
							<Fact
								label="Tasks"
								value={diagnostics.tasks?.ok ? String(diagnostics.tasks.count ?? 0) : "error"}
								tone={diagnostics.tasks?.ok ? "normal" : "bad"}
							/>
							<Fact
								label="Invalid Tasks"
								value={String(diagnostics.tasks?.invalid ?? 0)}
								tone={(diagnostics.tasks?.invalid ?? 0) > 0 ? "bad" : "normal"}
							/>
							<Fact label="Queue" value={`${scheduler?.summary?.queuedWork ?? 0} queued`} />
							<Fact
								label="Running"
								value={`${scheduler?.summary?.runningWork ?? 0} running`}
								tone={(scheduler?.summary?.runningWork ?? 0) > 0 ? "warn" : "normal"}
							/>
						</SimpleGrid>
					</Stack>
				</Card>
			</div>

			<ActivityStreamCard status={activityStatus} events={activityEvents} lastHeartbeat={lastHeartbeat} />

			<SchedulerTables scheduler={scheduler} />
		</Stack>
	)
}

function ActivityStreamCard({
	status,
	events,
	lastHeartbeat,
}: {
	status: "connecting" | "live" | "offline"
	events: ActivityEnvelope[]
	lastHeartbeat: ActivityEnvelope | null
}) {
	return (
		<Card className="panel activity-card">
			<Group justify="space-between" className="scheduler-card-head">
				<div>
					<Text size="xs" fw={800} c="dimmed" tt="uppercase">
						Live Activity
					</Text>
					<Text size="sm" c="dimmed">
						{lastHeartbeat ? `heartbeat ${formatTimeOfDay(lastHeartbeat.ts)}` : "waiting for heartbeat"}
					</Text>
				</div>
				<Badge variant="light" color={status === "live" ? "teal" : status === "connecting" ? "yellow" : "red"}>
					{status}
				</Badge>
			</Group>
			<Table.ScrollContainer minWidth={760}>
				<Table className="diagnostics-table" verticalSpacing="sm">
					<Table.Thead>
						<Table.Tr>
							<Table.Th>Type</Table.Th>
							<Table.Th>Scope</Table.Th>
							<Table.Th>Run</Table.Th>
							<Table.Th>Detail</Table.Th>
							<Table.Th>Time</Table.Th>
						</Table.Tr>
					</Table.Thead>
					<Table.Tbody>
						{events.slice(0, 12).map((event) => (
							<ActivityRow key={event.seq} event={event} />
						))}
						{events.length === 0 ? (
							<Table.Tr>
								<Table.Td colSpan={5}>
									<Text c="dimmed" size="sm">
										No non-heartbeat activity in this browser session yet.
									</Text>
								</Table.Td>
							</Table.Tr>
						) : null}
					</Table.Tbody>
				</Table>
			</Table.ScrollContainer>
		</Card>
	)
}

function ActivityRow({ event }: { event: ActivityEnvelope }) {
	return (
		<Table.Tr>
			<Table.Td>
				<Badge size="xs" variant="light">
					{event.type}
				</Badge>
			</Table.Td>
			<Table.Td>
				<Text size="sm">{stringField(event.event.scope) || "runtime"}</Text>
			</Table.Td>
			<Table.Td>
				<Text size="sm" lineClamp={1}>
					{stringField(event.event.runId) || stringField(event.event.taskId) || "-"}
				</Text>
			</Table.Td>
			<Table.Td>
				<Text size="sm" lineClamp={2}>
					{activityDetail(event)}
				</Text>
			</Table.Td>
			<Table.Td>
				<Text size="xs" c="dimmed">
					{formatTimeOfDay(event.ts)}
				</Text>
			</Table.Td>
		</Table.Tr>
	)
}

function SchedulerTables({ scheduler }: { scheduler: SchedulerSnapshot | undefined }) {
	return (
		<Card className="panel scheduler-card">
			<Group justify="space-between" className="scheduler-card-head">
				<div>
					<Text size="xs" fw={800} c="dimmed" tt="uppercase">
						Scheduler Tasks
					</Text>
					<Text size="sm" c="dimmed">
						{scheduler ? formatDateTime(scheduler.now) : "not loaded"}
					</Text>
				</div>
				<Badge variant="light" color={scheduler?.agent?.busy ? "orange" : "teal"}>
					{scheduler?.agent?.busy ? "busy" : "idle"}
				</Badge>
			</Group>
			<Table.ScrollContainer minWidth={820}>
				<Table className="diagnostics-table" verticalSpacing="sm">
					<Table.Thead>
						<Table.Tr>
							<Table.Th>Task</Table.Th>
							<Table.Th>Status</Table.Th>
							<Table.Th>Eligibility</Table.Th>
							<Table.Th>Failures</Table.Th>
						</Table.Tr>
					</Table.Thead>
					<Table.Tbody>
						{(scheduler?.tasks ?? []).slice(0, 12).map((task) => (
							<SchedulerTaskRow key={task.id} task={task} />
						))}
						{(scheduler?.tasks ?? []).length === 0 ? (
							<Table.Tr>
								<Table.Td colSpan={4}>
									<Text c="dimmed" size="sm">
										No scheduler tasks recorded yet.
									</Text>
								</Table.Td>
							</Table.Tr>
						) : null}
					</Table.Tbody>
				</Table>
			</Table.ScrollContainer>

			{(scheduler?.queue ?? []).length > 0 ? (
				<>
					<Group justify="space-between" className="scheduler-card-head sub">
						<Text size="xs" fw={800} c="dimmed" tt="uppercase">
							Queue
						</Text>
						<Badge variant="light">{scheduler?.queue.length ?? 0} recent</Badge>
					</Group>
					<Table.ScrollContainer minWidth={820}>
						<Table className="diagnostics-table" verticalSpacing="sm">
							<Table.Thead>
								<Table.Tr>
									<Table.Th>Work</Table.Th>
									<Table.Th>Status</Table.Th>
									<Table.Th>Priority</Table.Th>
									<Table.Th>Age</Table.Th>
								</Table.Tr>
							</Table.Thead>
							<Table.Tbody>
								{(scheduler?.queue ?? []).slice(0, 10).map((item) => (
									<QueueRow key={item.id} item={item} />
								))}
							</Table.Tbody>
						</Table>
					</Table.ScrollContainer>
				</>
			) : null}
		</Card>
	)
}

function SchedulerTaskRow({ task }: { task: ScheduledTaskSnapshot }) {
	const state = task.state as
		| { status?: string; consecutiveFailures?: number; lastError?: string | null }
		| null
		| undefined
	const status = state?.status ?? (task.enabled ? "enabled" : "disabled")
	const failures = state?.consecutiveFailures ?? 0
	return (
		<Table.Tr>
			<Table.Td>
				<Text fw={700} lineClamp={1}>
					{task.taskId}
				</Text>
				<Text size="xs" c="dimmed" lineClamp={1}>
					{task.id}
				</Text>
			</Table.Td>
			<Table.Td>
				<Badge
					variant="light"
					color={!task.enabled || status === "disabled" ? "gray" : failures > 0 ? "orange" : "teal"}
				>
					{status}
				</Badge>
				<Text size="xs" c="dimmed" mt={4}>
					{describeTrigger(task.trigger)}
				</Text>
			</Table.Td>
			<Table.Td>
				<Text size="sm">
					{task.nextEligibleInMs === null ? "no eligibility" : formatRelativeAge(task.nextEligibleInMs)}
				</Text>
				<Text size="xs" c="dimmed">
					{describePolicy(task.policy)}
				</Text>
			</Table.Td>
			<Table.Td>
				<Text size="sm" c={failures > 0 ? "orange" : undefined}>
					{failures}
				</Text>
				<Text size="xs" c="dimmed" lineClamp={1}>
					{state?.lastError ?? "ok"}
				</Text>
			</Table.Td>
		</Table.Tr>
	)
}

function QueueRow({ item }: { item: WorkItemSnapshot }) {
	return (
		<Table.Tr>
			<Table.Td>
				<Text fw={700} lineClamp={1}>
					{item.title ?? item.taskId}
				</Text>
				<Text size="xs" c="dimmed" lineClamp={1}>
					{item.id}
				</Text>
			</Table.Td>
			<Table.Td>
				<Badge variant="light">{item.status}</Badge>
				<Text size="xs" c="dimmed" mt={4}>
					{item.scheduleId}
				</Text>
			</Table.Td>
			<Table.Td>
				<Text size="sm">p{item.priority}</Text>
				<Text size="xs" c="dimmed" lineClamp={1}>
					{item.dedupeKey ??
						((item.eligibleInMs ?? 0) <= 0 ? "eligible" : `in ${formatRelativeAge(item.eligibleInMs)}`)}
				</Text>
			</Table.Td>
			<Table.Td>
				<Text size="sm">{formatRelativeAge(item.ageMs)} ago</Text>
				<Text size="xs" c="dimmed" lineClamp={1}>
					{item.error ?? "ok"}
				</Text>
			</Table.Td>
		</Table.Tr>
	)
}

function Fact({ label, value, tone = "normal" }: { label: string; value: string; tone?: "normal" | "warn" | "bad" }) {
	return (
		<div className={`diagnostics-fact ${tone}`}>
			<Text size="xs" c="dimmed" tt="uppercase" fw={800}>
				{label}
			</Text>
			<Text size="sm" fw={700} lineClamp={1}>
				{value}
			</Text>
		</div>
	)
}

// Render a value from an untyped record as text, falling back when it is absent or a
// non-primitive (so objects never leak as "[object Object]").
function primitiveText(value: unknown, fallback: string): string {
	if (typeof value === "string" && value) return value
	if (typeof value === "number" || typeof value === "boolean") return String(value)
	return fallback
}

function describeTrigger(trigger: Record<string, unknown> | undefined) {
	if (trigger?.type === "cron") return primitiveText(trigger.schedule, "cron")
	if (trigger?.type === "stale_after") return `stale ${formatRelativeAge(Number(trigger.seconds ?? 0) * 1000)}`
	return primitiveText(trigger?.type, "unknown")
}

function describePolicy(policy: Record<string, unknown> | undefined) {
	return `${primitiveText(policy?.runWhen, "idle")} · p${primitiveText(policy?.priority, "0")}`
}

function capacityPercent(value: string | undefined): number {
	if (!value) return 0
	const parsed = Number(value.replace("%", ""))
	return Number.isFinite(parsed) ? parsed : 0
}

function activityDetail(event: ActivityEnvelope): string {
	const payload = event.event
	return (
		stringField(payload.text) ||
		stringField(payload.error) ||
		stringField(payload.name) ||
		stringField(payload.status) ||
		stringField(payload.channel) ||
		event.type
	)
}

function stringField(value: unknown): string {
	return typeof value === "string" ? value : ""
}
