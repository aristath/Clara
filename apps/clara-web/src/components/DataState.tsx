import { Alert, Button, Center, Loader, Stack, Text } from "@mantine/core"
import { AlertTriangle, RefreshCw } from "lucide-react"
import { errorMessage } from "@clara/shared"

export { errorMessage }

export function LoadingPane({ label = "Loading" }: { label?: string }) {
	return (
		<Center className="fill">
			<Stack align="center" gap="sm">
				<Loader size="sm" />
				<Text size="sm" c="dimmed">
					{label}
				</Text>
			</Stack>
		</Center>
	)
}

export function ErrorPane({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
	return (
		<Alert
			color="red"
			variant="light"
			icon={<AlertTriangle size={16} />}
			title="Request failed"
			className="error-pane"
		>
			<Stack gap="sm">
				<Text size="sm">{errorMessage(error)}</Text>
				{onRetry ? (
					<Button leftSection={<RefreshCw size={14} />} onClick={onRetry} variant="light" color="red">
						Retry
					</Button>
				) : null}
			</Stack>
		</Alert>
	)
}
