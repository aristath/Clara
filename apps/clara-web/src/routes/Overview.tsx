import { Badge, Group, SimpleGrid, Stack, Text } from "@mantine/core"
import { useQuery } from "@tanstack/react-query"
import { Bot, Users } from "lucide-react"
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
	const llmOk = data.health.llm?.ok !== false

	return (
		<Stack gap="md">
			<Group justify="space-between" align="flex-start">
				<div>
					<Text c="dimmed" size="sm">
						Current server state from Clara API.
					</Text>
				</div>
				<Badge size="lg" color="teal" variant="light">
					api connected
				</Badge>
			</Group>

			<SimpleGrid cols={{ base: 1, sm: 2 }} spacing="md">
				<MetricCard
					label="LLM"
					value={llmOk ? "Healthy" : "Offline"}
					detail={data.settings.defaultModel || "no model selected"}
					icon={<Bot size={18} />}
					color={llmOk ? "teal" : "red"}
				/>
				<MetricCard
					label="User"
					value={data.activeUserId}
					detail={`${data.users.length} profile${data.users.length === 1 ? "" : "s"}`}
					icon={<Users size={18} />}
					color="orange"
				/>
			</SimpleGrid>
		</Stack>
	)
}
