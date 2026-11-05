import { Alert, Badge, Button, Group, SegmentedControl, Stack, Text, Textarea } from "@mantine/core"
import { useQuery } from "@tanstack/react-query"
import { FlaskConical, Pencil } from "lucide-react"
import { useState } from "react"
import { clara } from "../client"
import { ErrorPane } from "../components/DataState"

export const recallPreviewKey = ["memory-recall-preview"] as const
export function MemoryRecallTester({
	active,
	onOpen,
}: {
	active: boolean
	onOpen: (id: string, ids: string[]) => void
}) {
	const [text, setText] = useState("")
	const [role, setRole] = useState<"user" | "assistant">("user")
	const [submitted, setSubmitted] = useState<{ text: string; role: "user" | "assistant" } | null>(null)
	const preview = useQuery({
		queryKey: [...recallPreviewKey, submitted],
		queryFn: () => clara.memory.preview(submitted!.text, submitted!.role),
		enabled: active && Boolean(submitted),
		retry: false,
		refetchOnWindowFocus: false,
	})
	const result = preview.data
	const stale = submitted && (submitted.text !== text.trim() || submitted.role !== role)
	const included = result?.candidates.filter((candidate) => candidate.reason === "included") ?? []
	return (
		<div className="memory-recall-pane">
			<form
				className="memory-recall-composer"
				onSubmit={(event) => {
					event.preventDefault()
					if (!text.trim()) return
					if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
					if (submitted?.text === text.trim() && submitted.role === role) void preview.refetch()
					else setSubmitted({ text: text.trim(), role })
				}}
			>
				<Stack gap="sm">
					<SegmentedControl
						aria-label="Message author"
						value={role}
						onChange={(value) => setRole(value)}
						data={[
							{ value: "user", label: "Your message" },
							{ value: "assistant", label: "Clara’s reply" },
						]}
						fullWidth
					/>
					<Textarea
						label="Message to test"
						placeholder="What would you say to Clara?"
						value={text}
						onChange={(event) => setText(event.currentTarget.value)}
						minRows={3}
						maxRows={7}
						autosize
					/>
					<Group justify="space-between" gap="xs">
						<Text size="sm" c="dimmed">
							No chat saved.
						</Text>
						<Button
							type="submit"
							size="sm"
							leftSection={<FlaskConical size={17} />}
							loading={preview.isFetching}
							disabled={!text.trim()}
						>
							Test recall
						</Button>
					</Group>
				</Stack>
			</form>
			<div className="memory-recall-results" aria-busy={preview.isFetching}>
				{preview.isError && <ErrorPane error={preview.error} onRetry={() => void preview.refetch()} />}
				{result?.diagnostics?.length ? <Alert color="orange">{result.diagnostics.join("; ")}</Alert> : null}
				{stale && (
					<Alert color="orange" variant="light">
						Message changed. Test again to update the matches.
					</Alert>
				)}
				{!submitted && (
					<div className="memory-empty">
						<FlaskConical size={30} />
						<Text fw={600}>See what comes to mind</Text>
						<Text size="sm" c="dimmed">
							Try different words, inspect the matches, and edit a memory without losing your test
							message.
						</Text>
					</div>
				)}
				{result && !preview.isError && (
					<Stack gap="sm">
						<div role="status">
							<Text fw={600}>
								{result.status === "unavailable"
									? "Memory recall is unavailable"
									: result.status === "disabled"
										? "Automatic recall is off for this message type"
										: result.status === "continuation"
											? "Continuation messages don’t trigger recall"
											: result.status === "no_text"
												? "No visible message text to test"
												: `${included.length} ${included.length === 1 ? "memory" : "memories"} would be recalled`}
							</Text>
							<Text size="sm" c="dimmed">
								Showing {result.candidates.length} retrieved candidates, highest score first.
							</Text>
							<Text size="sm" c="dimmed">
								Automatic recall: top {result.limit} · minimum similarity {result.minScore.toFixed(3)} ·{" "}
								{(result.elapsedMs / 1000).toFixed(2)} s
							</Text>
						</div>
						{result.text !== submitted?.text && (
							<details>
								<summary>Text used for recall</summary>
								<Text className="memory-prose" size="sm">
									{result.text || "No visible message text"}
								</Text>
							</details>
						)}
						{result.status === "disabled" && (
							<Text size="sm">
								You can enable automatic recall or change the per-message limit in Settings → Memory.
							</Text>
						)}
						{result.status === "ready" && !result.candidates.length && (
							<Text size="sm" c="dimmed">
								No candidates were returned. Try a different message or check that the collection
								contains memories.
							</Text>
						)}
						{result.candidates.map((candidate, index) => (
							<button
								type="button"
								key={`${candidate.id}:${index}`}
								className="memory-row-button memory-recall-result"
								onClick={() =>
									onOpen(candidate.id, [...new Set(result.candidates.map((item) => item.id))])
								}
							>
								<Group justify="space-between" gap="xs">
									<Badge variant="light" color={candidate.reason === "included" ? "teal" : "gray"}>
										{candidate.reason === "included"
											? "Would be recalled"
											: candidate.reason === "below_threshold"
												? "Below threshold"
												: candidate.reason === "outside_limit"
													? `Outside top ${result.limit}`
													: candidate.reason === "disabled"
														? "Automatic recall off"
														: candidate.reason === "continuation"
															? "Continuation message"
															: candidate.reason === "duplicate"
																? "Duplicate"
																: candidate.reason === "empty"
																	? "Empty memory"
																	: "No similarity score"}
									</Badge>
									{candidate.reason === "outside_limit" &&
										candidate.score !== null &&
										candidate.score < result.minScore && (
											<Badge variant="light" color="gray">
												Below threshold
											</Badge>
										)}
									<Text size="sm" c="dimmed">
										#{index + 1} · {candidate.score === null ? "—" : candidate.score.toFixed(3)}
									</Text>
								</Group>
								{candidate.title && (
									<Text fw={600} size="sm">
										{candidate.title}
									</Text>
								)}
								<Text size="sm" className="memory-prose">
									{candidate.content}
								</Text>
								<Group gap={6}>
									<Pencil size={14} />
									<Text size="sm">Read or edit memory</Text>
								</Group>
							</button>
						))}
						<Text size="sm" c="dimmed">
							This tests a message on its own, without sending it to Clara or saving a conversation.
							Existing chats can already contain these memories, and available context can affect what
							fits.
						</Text>
					</Stack>
				)}
			</div>
		</div>
	)
}
