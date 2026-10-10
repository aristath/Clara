package clara.app.system.chat

import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class ChatMessageOrderTest {
	@Test
	fun `generated images survive later text and duplicate replay`() {
		val stream = BufferedChatStream(startedAt = 1_000)
		val image = buildJsonObject {
			put("type", "image")
			put("assetId", "asset-1")
			put("filename", "generated.png")
			put("mimeType", "image/png")
			put("source", "tool")
		}
		stream.append(1, "Done.")
		assertEquals(true, stream.append(0, image))
		assertEquals(false, stream.append(0, image))
		val parts = DisplayContent.render(stream.content()).parts
		assertEquals("asset-1", (parts[0] as ChatPart.Image).assetId)
		assertEquals("Done.", (parts[1] as ChatPart.Text).text)
	}

	@Test
	fun `unacknowledged send blocks a duplicate start only in its own session`() {
		val starting =
			ChatMsg(
				id = "p-chat-one",
				role = "user",
				content = "hello",
				createdAt = 1,
				idemKey = "chat-one",
				sessionId = null,
			)
		assertEquals(true, isUnacknowledgedChatSend(starting, null))
		assertEquals(false, isUnacknowledgedChatSend(starting, "a"))
		assertEquals(false, isUnacknowledgedChatSend(starting.copy(orderId = 41), null))
		assertEquals(false, isUnacknowledgedChatSend(starting.copy(idemKey = "steer-one"), null))
		assertEquals(false, isUnacknowledgedChatSend(starting.copy(delivery = ChatDelivery.FAILED), null))
	}

	@Test
	fun `only a new-chat acknowledgement selects its assigned session`() {
		assertEquals(true, shouldSelectAcknowledgedSession(null, null))
		assertEquals(false, shouldSelectAcknowledgedSession("chat-b", null))
		assertEquals(false, shouldSelectAcknowledgedSession(null, "chat-a"))
		assertEquals(false, shouldSelectAcknowledgedSession("chat-b", "chat-a"))
	}

	@Test
	fun `repeated pending text stays visible until its own canonical id arrives`() {
		val pending =
			ChatMsg(
				"pending-2",
				"user",
				"yes",
				2_000,
				pending = true,
				sessionId = "chat-a",
				orderId = 12,
			)

		assertEquals(true, shouldDisplayPendingMessage(pending, "chat-a", setOf(10)))
		assertEquals(false, shouldDisplayPendingMessage(pending, "chat-a", setOf(10, 12)))
	}

	@Test
	fun `pending messages never leak across sessions`() {
		val pending = ChatMsg("pending", "user", "question", 1_000, pending = true, sessionId = "chat-a")

		assertEquals(false, shouldDisplayPendingMessage(pending, "chat-b", emptySet()))
		assertEquals(true, shouldDisplayPendingMessage(pending, "chat-a", emptySet()))
	}

	@Test
	fun `compacted stream remains until its old row leaves the mirror`() {
		assertEquals(false, shouldRetireCompactedStream(42, setOf(41, 42)))
		assertEquals(true, shouldRetireCompactedStream(42, setOf(51, 52)))
		assertEquals(false, shouldRetireCompactedStream(null, emptySet()))
	}

	@Test
	fun `compaction stream events are recognized as server refresh signals`() {
		assertEquals(true, isCompactionEvent(buildJsonObject { put("type", "compaction_committed") }))
		assertEquals(true, isCompactionEvent(buildJsonObject { put("type", "compact") }))
		assertEquals(false, isCompactionEvent(buildJsonObject { put("type", "text") }))
	}

	@Test
	fun `replayed stream chunks are deduplicated and restored by event chronology`() {
		val stream = BufferedChatStream(startedAt = 1_000)

		assertEquals(true, stream.append(2, "third"))
		assertEquals(true, stream.append(0, "first"))
		assertEquals(true, stream.append(1, "second"))
		assertEquals(false, stream.append(1, "duplicate"))

		assertEquals("firstsecondthird", stream.content())
	}

	@Test
	fun `legacy stream chunks retain arrival order`() {
		val stream = BufferedChatStream(startedAt = 1_000)

		stream.append(null, "first")
		stream.append(null, "second")

		assertEquals("firstsecond", stream.content())
	}

	@Test
	fun `structured stream events retain thinking tool and prose chronology`() {
		val stream = BufferedChatStream(startedAt = 1_000)

		stream.append(0, buildJsonObject { put("type", "text"); put("text", "<think>plan</think>Before") })
		stream.append(
			1,
			buildJsonObject {
				put("type", "tool_call")
				put("id", "call-1")
				put("name", "search")
				put("args", "{\"q\":\"one\"}")
			},
		)
		stream.append(
			2,
			buildJsonObject {
				put("type", "tool_result")
				put("id", "call-1")
				put("name", "search")
				put("result", "answer")
			},
		)
		stream.append(3, buildJsonObject { put("type", "text"); put("text", "<think>verify</think>After") })

		val parts = DisplayContent.render(stream.content()).parts
		assertEquals(
			listOf("Thinking", "Text", "Tool call", "Tool result", "Thinking", "Text"),
			parts.mapNotNull { part ->
				when (part) {
					is ChatPart.Thinking -> "Thinking"
					is ChatPart.Text -> "Text".takeIf { part.text.isNotBlank() }
					is ChatPart.Tool -> if (part.result) "Tool result" else "Tool call"
					is ChatPart.Image -> "Image"
					is ChatPart.Audio -> "Audio"
					is ChatPart.Video -> "Video"
					is ChatPart.ExternalContext -> "External context"
				}
			},
		)
	}

	@Test
	fun `append-only message ids own chronology when timestamps go backwards`() {
		val messages =
			listOf(
				ChatMsg("12", "assistant", "second", 1_000),
				ChatMsg("11", "user", "first", 2_000),
				ChatMsg("13", "user", "third", 1_001),
			)

		assertEquals(listOf("11", "12", "13"), messages.sortedWith(CHAT_MESSAGE_ORDER).map(ChatMsg::id))
	}

	@Test
	fun `acked optimistic rows and exact streamed replies use canonical message ids`() {
		val messages =
			listOf(
				ChatMsg("18", "assistant", "older reply", 3_000),
				ChatMsg("pending", "user", "question", 4_000, orderId = 19),
				ChatMsg("stream", "assistant", "answer", 5_000, orderId = 20, live = true),
			)

		assertEquals(listOf("18", "pending", "stream"), orderChatMessages(messages).map(ChatMsg::id))
	}

	@Test
	fun `unacknowledged user send remains before its streamed assistant reply`() {
		val messages =
			listOf(
				ChatMsg("18", "assistant", "older reply", 1_000),
				ChatMsg("pending", "user", "question", 2_000, pending = true, orderId = null),
				ChatMsg("stream", "assistant", "thinking and tools", 2_001, orderId = 20, live = true),
			)

		assertEquals(listOf("18", "pending", "stream"), orderChatMessages(messages).map(ChatMsg::id))
	}

	@Test
	fun `optimistic user row uses its message id anchor instead of clocks`() {
		val messages =
			listOf(
				ChatMsg("18", "assistant", "older reply", 1_000),
				ChatMsg(
					"pending",
					"user",
					"question",
					5_000,
					pending = true,
					orderId = null,
					orderAfterId = 18,
					orderAnchorKnown = true,
				),
				// Core's clock can be behind the phone even though this row is later.
				ChatMsg("20", "assistant", "answer", 4_000, orderId = 20, live = true),
			)

		assertEquals(listOf("18", "pending", "20"), orderChatMessages(messages).map(ChatMsg::id))
	}

	@Test
	fun `first optimistic row stays before the first mirrored reply despite clock skew`() {
		val messages =
			listOf(
				ChatMsg("pending", "user", "question", 5_000, pending = true, orderId = null, orderAnchorKnown = true),
				ChatMsg("20", "assistant", "answer", 4_000, orderId = 20, live = true),
			)

		assertEquals(listOf("pending", "20"), orderChatMessages(messages).map(ChatMsg::id))
	}

	@Test
	fun `a finalized stream replaces only its exact assistant row`() {
		val messages =
			listOf(
				ChatMsg("20", "assistant", "older reply", 1_000),
				ChatMsg("21", "user", "new question", 2_000),
				ChatMsg("22", "assistant", "stale partial", 2_001),
			)
		val stream = ChatStreamPresentation("run-new", 22, "complete answer", 3_000, live = false)

		val merged = mergeChatStreams(messages, listOf(stream))

		assertEquals(listOf("older reply", "new question", "complete answer"), merged.map(ChatMsg::content))
		assertEquals("22", merged.last().id)
	}

	@Test
	fun `a live stream replaces its exact partial mirror row without a duplicate bubble`() {
		val messages =
			listOf(
				ChatMsg("21", "user", "question", 2_000),
				ChatMsg("22", "assistant", "partial", 2_001),
			)
		val stream = ChatStreamPresentation("run", 22, "complete so far", 3_000, live = true)

		val merged = mergeChatStreams(messages, listOf(stream))

		assertEquals(2, merged.size)
		assertEquals("complete so far", merged.last().content)
		assertEquals(true, merged.last().live)
	}

	@Test
	fun `a stale finalized stream cannot overwrite the newest assistant row`() {
		val messages =
			listOf(
				ChatMsg("20", "assistant", "old partial", 1_000),
				ChatMsg("21", "user", "new question", 2_000),
				ChatMsg("22", "assistant", "new answer", 2_001),
			)
		val stale = ChatStreamPresentation("run-old", 20, "old complete", 3_000, live = false)

		val merged = mergeChatStreams(messages, listOf(stale))

		assertEquals(listOf("old complete", "new question", "new answer"), merged.map(ChatMsg::content))
	}

	@Test
	fun `stream merge keeps thinking calls results and prose in emitted order`() {
		val trace =
			"""<think>plan</think>Before
				<!-- clara-tool-trace:start -->
				Tool call: `search`

				```json
				{"q":"one"}
				```
				<!-- clara-tool-trace:end -->
				<!-- clara-tool-trace:start -->
				Tool result: `search`

				```text
				answer
				```
				<!-- clara-tool-trace:end -->
				<think>verify</think>After
			""".trimIndent()
		val stream = ChatStreamPresentation("run", 2, trace, 2_000, live = true)

		val merged = mergeChatStreams(listOf(ChatMsg("1", "user", "question", 1_000)), listOf(stream))

		assertEquals(
			listOf("Thinking", "Text", "Tool call", "Tool result", "Thinking", "Text"),
			merged.last().parts.mapNotNull { part ->
				when (part) {
					is ChatPart.Thinking -> "Thinking"
					is ChatPart.Text -> "Text".takeIf { part.text.isNotBlank() }
					is ChatPart.Tool -> if (part.result) "Tool result" else "Tool call"
					is ChatPart.Image -> "Image"
					is ChatPart.Audio -> "Audio"
					is ChatPart.Video -> "Video"
					is ChatPart.ExternalContext -> "External context"
				}
			},
		)
	}
}
