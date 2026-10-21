import { Card, Group, Text, ThemeIcon, Title } from "@mantine/core"
import type { ReactNode } from "react"

export function MetricCard({
	label,
	value,
	detail,
	icon,
	color = "gray",
}: {
	label: string
	value: ReactNode
	detail?: ReactNode
	icon?: ReactNode
	color?: string
}) {
	return (
		<Card className="metric-card">
			<Group justify="space-between" align="flex-start" wrap="nowrap">
				<div>
					<Text size="xs" tt="uppercase" c="dimmed" fw={700}>
						{label}
					</Text>
					<Title order={2} mt={4}>
						{value}
					</Title>
					{detail ? (
						<Text size="xs" c="dimmed" mt={4}>
							{detail}
						</Text>
					) : null}
				</div>
				{icon ? (
					<ThemeIcon color={color} variant="light" size="lg">
						{icon}
					</ThemeIcon>
				) : null}
			</Group>
		</Card>
	)
}
