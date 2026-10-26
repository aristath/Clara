import { Accordion, ActionIcon, Badge, Button, Group, Stack, Text } from "@mantine/core"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { ImagePlus, Film, LoaderCircle, X } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import type { MediaGenerationJob } from "@clara/shared"
import { clara } from "@/client"
import { errorMessage } from "@/components/DataState"
import { mediaGenerationsKey } from "./MediaCreateDialog"
const active = (job: MediaGenerationJob) => ["queued", "running", "pending"].includes(job.status)
const statuses: Record<MediaGenerationJob["status"], string> = {
	queued: "Queued",
	running: "Creating",
	pending: "Creating",
	succeeded: "Ready",
	failed: "Failed",
	cancelled: "Cancelled",
	unknown: "Outcome unknown",
}
export function MediaGenerations({
	onOpen,
	onComplete,
}: {
	onOpen: (id: string) => void
	onComplete: (job: MediaGenerationJob) => void
}) {
	const client = useQueryClient(),
		previous = useRef(new Map<string, string>()),
		[expanded, setExpanded] = useState<string | null | undefined>(undefined),
		[shown, setShown] = useState(5)
	const jobs = useQuery({
		queryKey: mediaGenerationsKey,
		queryFn: () => clara.media.generations(),
		refetchInterval: (q) => (q.state.data?.jobs.some(active) ? 1500 : false),
		refetchOnWindowFocus: true,
	})
	const list = useMemo(() => jobs.data?.jobs ?? [], [jobs.data]),
		running = list.filter(active).length
	useEffect(() => {
		for (const job of list) {
			if (
				job.status === "succeeded" &&
				previous.current.has(job.id) &&
				previous.current.get(job.id) !== "succeeded"
			)
				onComplete(job)
			previous.current.set(job.id, job.status)
		}
	}, [list, onComplete])
	const cancel = useMutation({
		mutationFn: (id: string) => clara.media.cancelGeneration(id),
		onSuccess: () => client.invalidateQueries({ queryKey: mediaGenerationsKey }),
	})
	if (jobs.isError)
		return (
			<Group>
				<Text size="sm" c="red">
					Could not load creations.
				</Text>
				<Button variant="subtle" size="xs" onClick={() => void jobs.refetch()}>
					Retry
				</Button>
			</Group>
		)
	if (!list.length) return null
	return (
		<Accordion
			value={expanded === undefined ? (running ? "jobs" : null) : expanded}
			onChange={setExpanded}
			className="media-generations"
		>
			<Accordion.Item value="jobs">
				<Accordion.Control>
					<Group gap="sm">
						<Text size="sm" fw={600}>
							Creations
						</Text>
						<Badge variant="light" color={running ? "blue" : "gray"}>
							{running ? `${running} in progress` : list.length}
						</Badge>
					</Group>
				</Accordion.Control>
				<Accordion.Panel>
					<Stack gap="xs">
						{list.slice(0, shown).map((job) => (
							<div key={job.id} className="media-generation-row">
								<Group justify="space-between" gap="xs">
									<Group gap="xs">
										{job.kind === "image" ? <ImagePlus size={16} /> : <Film size={16} />}
										<Text size="sm">{job.model}</Text>
										<Badge
											variant="light"
											color={
												job.status === "succeeded"
													? "teal"
													: ["failed", "unknown"].includes(job.status)
														? "red"
														: "gray"
											}
										>
											{statuses[job.status]}
										</Badge>
										{active(job) && <LoaderCircle size={14} className="media-generation-spinner" />}
									</Group>
									{active(job) && (
										<ActionIcon
											variant="subtle"
											aria-label={`Cancel ${job.kind} creation`}
											loading={cancel.isPending && cancel.variables === job.id}
											onClick={() => cancel.mutate(job.id)}
										>
											<X size={16} />
										</ActionIcon>
									)}
								</Group>
								<Text size="sm" lineClamp={2} className="media-generation-prompt" mt={6}>
									{job.prompt}
								</Text>
								{job.error && (
									<Text size="sm" c="red" mt={6}>
										{job.error}
									</Text>
								)}
								{job.assetIds.length > 0 && (
									<Group gap="xs" mt="xs">
										{job.assetIds.map((id, index) => (
											<Button key={id} size="xs" variant="light" onClick={() => onOpen(id)}>
												{job.kind === "image" ? "View image" : "View video"}
												{job.assetIds.length > 1 ? ` ${index + 1}` : ""}
											</Button>
										))}
									</Group>
								)}
							</div>
						))}
						{list.length > shown && (
							<Button variant="subtle" size="sm" onClick={() => setShown((n) => n + 10)}>
								Show more creations ({list.length - shown} remaining)
							</Button>
						)}
						{cancel.isError && (
							<Text size="sm" c="red">
								{errorMessage(cancel.error)}
							</Text>
						)}
					</Stack>
				</Accordion.Panel>
			</Accordion.Item>
		</Accordion>
	)
}
