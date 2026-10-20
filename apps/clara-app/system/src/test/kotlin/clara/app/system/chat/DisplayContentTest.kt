package clara.app.system.chat

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class DisplayContentTest {
 @Test
 fun `remember visibility comes from server text while receipts retain hidden diagnostics`() {
  val visible = "John prefers illustrated library books."
  val hidden = "Mary recommended an astronomy book."
  val call = """{"type":"tool_call","id":"sc-memory","name":"memory_record","args":{"record":{"body":"$hidden"}},"shortcode":{"name":"remember","raw":"<remember hidden=\"true\">$hidden</remember>"}}"""
  val text = """{"type":"text","text":"I remember $visible Thank you."}"""
  val result = """{"type":"tool_result","id":"sc-memory","name":"memory_record","result":"Memory saved.","shortcode":{"name":"remember","callId":"sc-memory","status":"completed"}}"""
  val history = DisplayContent.render("""{"version":2,"parts":[$text,$call,$result]}""")
  assertEquals("I remember $visible Thank you.", history.text)
  assertEquals("<remember> ✓", history.parts.filterIsInstance<ChatPart.Tool>().single().shortcodeLabel)
  val stream = BufferedChatStream(startedAt = 1_000)
  listOf(text,call,result).forEachIndexed { index, value ->
   stream.append(index.toLong(), kotlinx.serialization.json.Json.parseToJsonElement(value) as kotlinx.serialization.json.JsonObject)
  }
  val streamed=DisplayContent.render(stream.content())
  assertEquals(history.text,streamed.text)
  assertEquals("<remember> ✓",streamed.parts.filterIsInstance<ChatPart.Tool>().single().shortcodeLabel)
 }

	@Test
	fun `legacy shortcode outcomes remain uncertain cancelled or failed instead of successful`() {
		val call = """{"type":"tool_call","id":"sc-image","name":"run_playbook","args":{},"shortcode":{"name":"image"}}"""
		val outcomes = listOf(
			"Background job job unknown." to "<image> unknown",
			"Background job job cancelled." to "<image> cancelled",
			"{\"outcomeUnknown\":true}" to "<image> unknown",
			"Error: offline" to "<image> failed: offline",
			"Background job job failed.\nError: offline" to "<image> failed: offline",
		)
		for ((text, label) in outcomes) {
			val result = kotlinx.serialization.json.buildJsonObject {
				put("type", kotlinx.serialization.json.JsonPrimitive("tool_result"))
				put("id", kotlinx.serialization.json.JsonPrimitive("sc-image"))
				put("result", kotlinx.serialization.json.JsonPrimitive(text))
				put("isError", kotlinx.serialization.json.JsonPrimitive(true))
			}
			val receipt = DisplayContent.render("""{"parts":[$call,$result]}""").parts.filterIsInstance<ChatPart.Tool>().single()
			assertEquals(label, receipt.shortcodeLabel)
		}
	}

	@Test
	fun `a streamed receipt retains its shortcode label even without the original call`() {
		val content = """{"parts":[{"type":"tool_result","id":"job-result:job","name":"run_playbook","result":"Error: offline","isError":true,"shortcode":{"name":"image","callId":"sc-image","status":"failed","jobId":"job"}}]}"""
		val receipt = DisplayContent.render(content).parts.filterIsInstance<ChatPart.Tool>().single()
		assertEquals("<image> failed: offline", receipt.shortcodeLabel)
		assertEquals("image", receipt.name)
	}

	@Test
	fun `shortcode results show a single attributed receipt instead of two backend tool disclosures`() {
		val call = """{"type":"tool_call","id":"sc-image","name":"run_playbook","args":{},"shortcode":{"name":"image","revision":"v1","raw":"<image>Garden</image>","notes":[]}}"""
		val accepted = """{"type":"tool_result","id":"sc-image","name":"run_playbook","result":"Tool job accepted.\n{\"job_id\":\"job-1\"}"}"""
		val final = """{"type":"tool_result","id":"job-result:job-1","name":"run_playbook","result":"Background job job-1 succeeded."}"""
		val pending = DisplayContent.render("""{"parts":[$call,$accepted]}""").parts.filterIsInstance<ChatPart.Tool>()
		assertEquals(listOf("<image> pending"), pending.map { it.shortcodeLabel })
		val complete = DisplayContent.render("""{"parts":[$call,$accepted,$final]}""").parts.filterIsInstance<ChatPart.Tool>()
		assertEquals(listOf("<image> ✓"), complete.map { it.shortcodeLabel })
		assertTrue(complete.single().detail.contains("run_playbook"))
	}

 @Test
 fun `server interpreted shortcodes render ordinary text and assets without exposing markup`() {
  val call = """{"type":"tool_call","id":"sc-1","name":"generate_speech","args":{"text":"Hello"},"shortcode":{"name":"say","revision":"v1","raw":"<say>Hello</say>","notes":[]}}"""
  val text = """{"type":"text","text":"Hello"}"""
  val audio = """{"type":"audio","assetId":"speech-sc","filename":"clara.wav","mimeType":"audio/wav","transcript":"Hello"}"""
  val content = """{"version":2,"parts":[$call,$text,$audio]}"""
  val history = DisplayContent.render(content)
  assertEquals("Hello", history.text)
  assertEquals(1, history.parts.filterIsInstance<ChatPart.Audio>().size)
  val stream = BufferedChatStream(startedAt = 1_000)
  listOf(call,text,audio).forEachIndexed { index, value ->
   stream.append(index.toLong(), kotlinx.serialization.json.Json.parseToJsonElement(value) as kotlinx.serialization.json.JsonObject)
  }
  assertEquals(history, DisplayContent.render(stream.content()))
 }

	@Test
	fun `generated videos survive history and live stream rendering`() {
		val video = """{"type":"video","assetId":"video-1","filename":"video.mp4","mimeType":"video/mp4"}"""
		val expected = ChatPart.Video("video-1", "video.mp4", "video/mp4")
		assertEquals(listOf(expected), DisplayContent.render("""{"version":1,"parts":[$video]}""").parts)
		val stream = BufferedChatStream(startedAt = 1_000)
		stream.append(1L, kotlinx.serialization.json.Json.parseToJsonElement(video) as kotlinx.serialization.json.JsonObject)
		assertEquals(listOf(expected), DisplayContent.render(stream.content()).parts)
	}
	@Test
	fun `speech audio retains its transcript through history and live stream rendering`() {
		val audio = """{"type":"audio","assetId":"speech-1","filename":"clara.wav","mimeType":"audio/wav","transcript":"Hello","sizeBytes":2000}"""
		val expected = ChatPart.Audio("speech-1", "clara.wav", "audio/wav", "Hello", 2000)
		assertEquals(listOf(expected), DisplayContent.render("""{"version":1,"parts":[$audio]}""").parts)
		val stream = BufferedChatStream(startedAt = 1_000)
		stream.append(1L, kotlinx.serialization.json.Json.parseToJsonElement(audio).let { it as kotlinx.serialization.json.JsonObject })
		assertEquals(listOf(expected), DisplayContent.render(stream.content()).parts)
	}

	@Test
	fun `structured messages preserve text images and tool activity`() {
		val content =
			"""{"version":2,"parts":[{"type":"text","text":"(performed a tool call)\n\n<!-- clara-tool-trace:start -->\nTool call: `calendar`\n\n```json\n{\"day\":\"today\"}\n```\n<!-- clara-tool-trace:end -->\n<!-- clara-tool-trace:start -->\nTool result: `calendar`\n\n```text\n2 events\n```\n<!-- clara-tool-trace:end -->\nDone"},{"type":"image","assetId":"asset-1","filename":"chart.png","mimeType":"image/png"},{"type":"tool_call","name":"calendar","args":"{\"day\":\"today\"}"},{"type":"tool_result","name":"calendar","result":"2 events"}]}"""

		val rendered = DisplayContent.render(content)

		assertEquals("Done", rendered.text)
		assertTrue(rendered.parts.last() is ChatPart.Image)
		assertEquals(2, rendered.parts.filterIsInstance<ChatPart.Tool>().size)
		assertEquals("{\"day\":\"today\"}", rendered.parts.filterIsInstance<ChatPart.Tool>().first().detail)
	}

	@Test
	fun `external phone context remains a separate provenance part`() {
		val rendered =
			DisplayContent.render(
				"""{"version":3,"parts":[{"type":"text","text":"Summarize this"},{"type":"external_context","source":"android_assist","label":"Firefox","packageName":"org.mozilla.firefox","uri":"https://example.test","text":"Visible page text","capturedAt":1234,"untrusted":true}]}""",
			)

		assertEquals("Summarize this", rendered.text)
		assertEquals(
			listOf(
				ChatPart.Text("Summarize this"),
				ChatPart.ExternalContext(
					"android_assist",
					"Firefox",
					"org.mozilla.firefox",
					"https://example.test",
					"Visible page text",
					1234,
				),
			),
			rendered.parts,
		)
	}

	@Test
	fun `live tool traces become collapsed tool parts while response text stays visible`() {
		val rendered =
			DisplayContent.render(
				"""<!-- clara-tool-trace:start -->
Tool call: `search`

```json
{"query":"clara"}
```
<!-- clara-tool-trace:end -->
I found the answer.""",
			)

		assertEquals("I found the answer.", rendered.text)
		assertEquals(
			listOf(
				ChatPart.Tool("search", "{\"query\":\"clara\"}", false, false),
				ChatPart.Text("\nI found the answer."),
			),
			rendered.parts,
		)
	}

	@Test
	fun `synthetic tool fallback is never presented as an assistant response`() {
		assertEquals("", DisplayContent.render("(performed a tool call)").text)
	}

	@Test
	fun `malformed envelopes remain visible`() {
		assertEquals("{not json", DisplayContent.render("{not json").text)
	}

	@Test
	fun `ordinary message whitespace remains intact`() {
		assertEquals("  hello  ", DisplayContent.render("  hello  ").text)
	}

	@Test
	fun `reasoning tags become separate private thinking parts`() {
		val rendered = DisplayContent.render("<think>inspect the pixels</think>The pairing screen is visible.")

		assertEquals("The pairing screen is visible.", rendered.text)
		assertEquals(
			listOf(ChatPart.Thinking("inspect the pixels"), ChatPart.Text("The pairing screen is visible.")),
			rendered.parts,
		)
	}

	@Test
	fun `open reasoning tags remain structured while streaming`() {
		val rendered = DisplayContent.render("Intro<think>still checking")

		assertEquals("Intro", rendered.text)
		assertEquals(listOf(ChatPart.Text("Intro"), ChatPart.Thinking("still checking")), rendered.parts)
	}

	@Test
	fun `thinking tools and prose retain their chronological order`() {
		val rendered =
			DisplayContent.render(
				"""<think>plan</think>First
<!-- clara-tool-trace:start -->
Tool call: `search`

```json
{"q":"one"}
```
<!-- clara-tool-trace:end -->
<think>inspect result</think>Final""",
			)

		assertEquals(
			listOf(
				ChatPart.Thinking("plan"),
				ChatPart.Text("First\n"),
				ChatPart.Tool("search", "{\"q\":\"one\"}", result = false, error = false),
				ChatPart.Text("\n"),
				ChatPart.Thinking("inspect result"),
				ChatPart.Text("Final"),
			),
			rendered.parts,
		)
	}

	@Test
	fun `legacy trace chronology reorders grouped structured duplicates`() {
		val trace = { kind: String, name: String, detail: String ->
			"""<!-- clara-tool-trace:start -->
Tool $kind: `$name`

```text
$detail
```
<!-- clara-tool-trace:end -->"""
		}
		val content =
			"""{"version":2,"parts":[{"type":"text","text":"<think>plan</think>Before${trace("call", "search", "first query")}Between${trace("result", "search", "first error")}<think>retry</think>${trace("call", "search", "second query")}${trace("result", "search", "second answer")}After"},{"type":"tool_call","id":"call-1","name":"search","args":"first query"},{"type":"tool_call","id":"call-2","name":"search","args":"second query"},{"type":"tool_result","id":"call-1","name":"search","result":"first error","isError":true},{"type":"tool_result","id":"call-2","name":"search","result":"second answer"}]}"""

		val parts = DisplayContent.render(content).parts

		assertEquals(
			listOf("Thinking", "Text", "Call:first query", "Text", "Error:first error", "Thinking", "Call:second query", "Result:second answer", "Text"),
			parts.mapNotNull { part ->
				when (part) {
					is ChatPart.Thinking -> "Thinking"
					is ChatPart.Text -> "Text".takeIf { part.text.isNotBlank() }
					is ChatPart.Tool -> "${if (part.error) "Error" else if (part.result) "Result" else "Call"}:${part.detail}"
					is ChatPart.Image -> "Image"
					is ChatPart.Audio -> "Audio"
			is ChatPart.Video -> "Video"
					is ChatPart.ExternalContext -> "External context"
				}
			},
		)
	}

	@Test
	fun `interleaved structured metadata and traces render once at the trace position`() {
		val content =
			"""{"version":2,"parts":[{"type":"text","text":"<think>plan</think>Before"},{"type":"tool_call","id":"call-1","name":"search","args":"query"},{"type":"text","text":"${trace("call", "search", "query")}Between"},{"type":"tool_result","id":"call-1","name":"search","result":"answer"},{"type":"text","text":"${trace("result", "search", "answer")}After"}]}"""

		val parts = DisplayContent.render(content).parts

		assertEquals(
			listOf("Thinking", "Text:Before", "Call:query", "Text:Between", "Result:answer", "Text:After"),
			parts.mapNotNull(::partLabel),
		)
	}

	@Test
	fun `repeated tools use matching details when grouped metadata order differs`() {
		val content =
			"""{"version":2,"parts":[{"type":"text","text":"${trace("call", "search", "second")}${trace("result", "search", "second answer")}${trace("call", "search", "first")}${trace("result", "search", "first answer")}"},{"type":"tool_call","id":"call-1","name":"search","args":"first"},{"type":"tool_call","id":"call-2","name":"search","args":"second"},{"type":"tool_result","id":"call-1","name":"search","result":"first answer"},{"type":"tool_result","id":"call-2","name":"search","result":"second answer"}]}"""

		assertEquals(
			listOf("Call:second", "Result:second answer", "Call:first", "Result:first answer"),
			DisplayContent.render(content).parts.mapNotNull(::partLabel),
		)
	}

	@Test
	fun `legacy tool markers remain collapsed and chronological`() {
		val rendered =
			DisplayContent.render(
				"<think>plan</think>Before\n[calling tools: read_file]\n<think>inspect</think>After",
			)

		assertEquals(
			listOf(
				ChatPart.Thinking("plan"),
				ChatPart.Text("Before\n"),
				ChatPart.Tool("read_file", "", result = false, error = false),
				ChatPart.Text("\n"),
				ChatPart.Thinking("inspect"),
				ChatPart.Text("After"),
			),
			rendered.parts,
		)
	}

	private fun trace(
		kind: String,
		name: String,
		detail: String,
	): String =
		"""<!-- clara-tool-trace:start -->
Tool $kind: `$name`

```text
$detail
```
<!-- clara-tool-trace:end -->"""

	private fun partLabel(part: ChatPart): String? =
		when (part) {
			is ChatPart.Thinking -> "Thinking"
			is ChatPart.Text -> part.text.takeIf(String::isNotBlank)?.let { "Text:${it.trim()}" }
			is ChatPart.Tool -> "${if (part.result) "Result" else "Call"}:${part.detail}"
			is ChatPart.Image -> "Image"
			is ChatPart.Audio -> "Audio"
			is ChatPart.Video -> "Video"
			is ChatPart.ExternalContext -> "External context"
		}
}
