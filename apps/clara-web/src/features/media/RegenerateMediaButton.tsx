import { ActionIcon, Button, Group, Text, Tooltip } from "@mantine/core"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { RefreshCw } from "lucide-react"
import { useRef } from "react"
import { clientUuid, type Asset, type MediaGenerationJob } from "@clara/shared"
import { clara } from "@/client"
import { errorMessage } from "@/components/DataState"
import { queryKeys } from "@/query-keys"
import { mediaGenerationsKey } from "./MediaCreateDialog"

export function RegenerateMediaButton({ asset, compact = false }: { asset: Asset; compact?: boolean }) {
	const client = useQueryClient()
	const requestId = useRef<string | null>(null)
	const regenerate = useMutation({
		mutationFn: () => {
			requestId.current ??= clientUuid()
			return clara.media.regenerate(asset.id, requestId.current)
		},
		onSuccess: (job) => {
			requestId.current = null
			client.setQueryData<{ jobs: MediaGenerationJob[] }>(mediaGenerationsKey, (old) => ({
				jobs: [job, ...(old?.jobs ?? []).filter((j) => j.id !== job.id)],
			}))
			void client.invalidateQueries({ queryKey: mediaGenerationsKey })
			if (job.status === "succeeded") void client.invalidateQueries({ queryKey: queryKeys.assets })
		},
	})
	if (!asset.canRegenerate) return null
	const label = "Regenerate with new seed"
	return (
		<Group gap={4}>
			{compact ? (
				<Tooltip
					label={
						regenerate.isError
							? errorMessage(regenerate.error)
							: regenerate.isSuccess
								? "Regeneration queued"
								: label
					}
				>
					<ActionIcon
						variant="subtle"
						size="sm"
						aria-label={`${label}: ${asset.filename}`}
						loading={regenerate.isPending}
						onClick={() => regenerate.mutate()}
					>
						<RefreshCw size={14} />
					</ActionIcon>
				</Tooltip>
			) : (
				<Button
					variant="light"
					leftSection={<RefreshCw size={16} />}
					loading={regenerate.isPending}
					onClick={() => regenerate.mutate()}
				>
					{label}
				</Button>
			)}
			{regenerate.isError && (
				<Text role="alert" size="xs" c="red">
					{errorMessage(regenerate.error)}
				</Text>
			)}
			{!compact && regenerate.isSuccess && (
				<Text role="status" size="xs">
					Regeneration queued. The original is unchanged.
				</Text>
			)}
		</Group>
	)
}
