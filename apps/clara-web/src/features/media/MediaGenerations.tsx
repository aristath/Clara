import { Accordion, ActionIcon, Badge, Button, Group, Stack, Text } from "@mantine/core"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { ImagePlus, Film, LoaderCircle, X } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import type { MediaGenerationJob } from "@clara/shared"
import { clara } from "@/client"
import { errorMessage } from "@/components/DataState"
import { live } from "@/live-client"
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
export function MediaGenerations({ onOpen, onComplete }: { onOpen: (id: string) => void; onComplete: () => void }) {
	const client = useQueryClient(),
		previous = useRef(new Set<string>()),
		[expanded, setExpanded] = useState<string | null | undefined>(undefined),
		[shown, setShown] = useState(5),
		[notice, setNotice] = useState<{ error: boolean; text: string; assets: string[] } | null>(null)
	const jobs = useQuery({
		queryKey: mediaGenerationsKey,
		queryFn: () => clara.media.generations(),
		refetchInterval: (q) => (q.state.data?.jobs.some(active) ? 1500 : false),
		refetchOnWindowFocus: true,
	})
	const list = useMemo(() => jobs.data?.jobs ?? [], [jobs.data]),
		running = list.filter(active).length
	useEffect(() => {
		const current = new Set(list.map((job) => job.id))
		if ([...previous.current].some((id) => !current.has(id))) onComplete()
		previous.current = current
	}, [list, onComplete])
	useEffect(
		() =>
			live.subscribeActivity((envelope) => {
				if (envelope.type !== "media.creation.completed") return
				const event = envelope.event
				setNotice({
					error: event.status !== "succeeded",
					text: typeof event.message === "string" ? event.message : "Creation finished.",
					assets: Array.isArray(event.assetIds)
						? event.assetIds.filter((id): id is string => typeof id === "string")
						: [],
				})
				void client.invalidateQueries({ queryKey: mediaGenerationsKey })
				onComplete()
			}),
		[client, onComplete],
	)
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
	const notification = notice && (
		<Group justify="space-between" role={notice.error ? "alert" : "status"}>
			<Text size="sm" c={notice.error ? "red" : undefined}>
				{notice.text}
			</Text>
			<Group gap="xs">
				{notice.assets.map((id) => (
					<Button key={id} size="xs" variant="light" onClick={() => onOpen(id)}>
						View output
					</Button>
				))}
				<ActionIcon variant="subtle" aria-label="Dismiss creation notice" onClick={() => setNotice(null)}>
					<X size={14} />
				</ActionIcon>
			</Group>
		</Group>
	)
	if (!list.length) return notification
	return (
		<Stack gap="xs">
			{notification}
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
											{active(job) && (
												<LoaderCircle size={14} className="media-generation-spinner" />
											)}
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
		</Stack>
	)
}
