import { Badge, Card, Group, Progress, SimpleGrid, Stack, Table, Text, Title } from "@mantine/core"
import { useQuery } from "@tanstack/react-query"
import { Bot, Clock, ListChecks, RadioTower, ServerCog, Users } from "lucide-react"
import { formatRoundedDuration } from "@clara/shared"
import { clara } from "../client"
import { ErrorPane, LoadingPane } from "../components/DataState"
import { MetricCard } from "../components/MetricCard"
import { queryKeys } from "../query-keys"

export function Overview() {
	const query = useQuery({
		queryKey: queryKeys.bootstrap,
		queryFn: () => clara.bootstrap(),
		refetchInterval: 15_000,
	})

	if (query.isLoading) return <LoadingPane label="Reading Clara runtime" />
	if (query.isError) return <ErrorPane error={query.error} onRetry={() => void query.refetch()} />

	const data = query.data!
	const scheduler = data.scheduler
	const llmOk = data.health.llm?.ok !== false
	const running = scheduler.summary.runningWork + scheduler.summary.activeWork
	const queued = scheduler.summary.queuedWork
	const activePercent =
		scheduler.summary.tasks > 0 ? Math.round((scheduler.summary.enabledTasks / scheduler.summary.tasks) * 100) : 0

	return (
		<Stack gap="md">
			<Group justify="space-between" align="flex-start">
				<div>
					<Title order={1}>Runtime</Title>
					<Text c="dimmed" size="sm">
						Current server state from Clara API.
					</Text>
				</div>
				<Badge size="lg" color={scheduler.scheduler.started ? "teal" : "red"} variant="light">
					{scheduler.scheduler.started ? "scheduler active" : "scheduler offline"}
				</Badge>
			</Group>

			<SimpleGrid cols={{ base: 1, sm: 2, lg: 4 }} spacing="md">
				<MetricCard
					label="LLM"
					value={llmOk ? "Healthy" : "Offline"}
					detail={data.settings.defaultModel || "no model selected"}
					icon={<Bot size={18} />}
					color={llmOk ? "teal" : "red"}
				/>
				<MetricCard
					label="Work"
					value={`${running} running`}
					detail={`${queued} queued`}
					icon={<RadioTower size={18} />}
					color={running > 0 ? "yellow" : "teal"}
				/>
				<MetricCard
					label="Tasks"
					value={`${scheduler.summary.enabledTasks}/${scheduler.summary.tasks}`}
					detail={`${activePercent}% enabled`}
					icon={<ListChecks size={18} />}
				/>
				<MetricCard
					label="User"
					value={data.activeUserId}
					detail={`${data.users.length} profile${data.users.length === 1 ? "" : "s"}`}
					icon={<Users size={18} />}
					color="orange"
				/>
			</SimpleGrid>

			<SimpleGrid cols={{ base: 1, lg: 2 }} spacing="md">
				<Card className="panel">
					<Group justify="space-between" mb="sm">
						<Title order={2}>Scheduler Mix</Title>
						<ServerCog size={18} />
					</Group>
					<Stack gap="xs">
						<Group justify="space-between">
							<Text size="sm">Enabled schedules</Text>
							<Text size="sm" fw={700}>
								{scheduler.summary.enabledTasks}
							</Text>
						</Group>
						<Progress value={activePercent} color="teal" size="lg" radius="sm" />
						<Group gap="xs">
							<Badge color="teal" variant="light">
								{scheduler.summary.queuedWork} queued
							</Badge>
							<Badge color="yellow" variant="light">
								{scheduler.summary.runningWork} running
							</Badge>
							<Badge color="gray" variant="light">
								{scheduler.summary.disabledTasks} disabled
							</Badge>
						</Group>
					</Stack>
				</Card>

				<Card className="panel">
					<Group justify="space-between" mb="sm">
						<Title order={2}>Recent Queue</Title>
						<Clock size={18} />
					</Group>
					<Table.ScrollContainer minWidth={480}>
						<Table highlightOnHover>
							<Table.Thead>
								<Table.Tr>
									<Table.Th>Task</Table.Th>
									<Table.Th>Status</Table.Th>
									<Table.Th>Age</Table.Th>
								</Table.Tr>
							</Table.Thead>
							<Table.Tbody>
								{scheduler.queue.slice(0, 6).map((item) => (
									<Table.Tr key={item.id}>
										<Table.Td>
											<Text size="sm" fw={600}>
												{item.taskId}
											</Text>
											<Text size="xs" c="dimmed">
												{item.title ?? item.scheduleId}
											</Text>
										</Table.Td>
										<Table.Td>
											<Badge color={statusColor(item.status)} variant="light">
												{item.status}
											</Badge>
										</Table.Td>
										<Table.Td>
											<Text size="sm">{formatRoundedDuration(item.ageMs ?? 0)}</Text>
										</Table.Td>
									</Table.Tr>
								))}
							</Table.Tbody>
						</Table>
					</Table.ScrollContainer>
				</Card>
			</SimpleGrid>
		</Stack>
	)
}

function statusColor(status: string): string {
	if (status === "done") return "teal"
	if (status === "error") return "red"
	if (status === "running" || status === "claimed") return "yellow"
	return "gray"
}
