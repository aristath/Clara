package clara.app.system.chat

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/** Pure renderer for the box's message content envelope (JVM-testable). */
internal object DisplayText {
	fun render(content: String): String = DisplayContent.render(content).text
}

internal data class DisplayContentResult(
	val text: String,
	val parts: List<ChatPart>,
)

internal object DisplayContent {
	private val json = Json { ignoreUnknownKeys = true }

	fun render(content: String): DisplayContentResult {
		val trimmed = content.trimStart()
		if (!trimmed.startsWith("{")) return renderText(content)
		return try {
			val o = json.parseToJsonElement(trimmed).jsonObject
			val parts = o["parts"] as? JsonArray ?: return DisplayContentResult(content, emptyList())
			val objects = parts.mapNotNull { it as? JsonObject }
			val shortcodeCalls = objects.filter {
				it["type"]?.jsonPrimitive?.content == "tool_call" && it["shortcode"] is JsonObject
			}
			val structuredTools =
				parts.mapIndexedNotNull { index, part ->
					structuredTool(part as? JsonObject ?: return@mapIndexedNotNull null)?.let { index to it }
				}
			val renderedText =
				parts.mapIndexedNotNull { index, part ->
					val value = part as? JsonObject ?: return@mapIndexedNotNull null
					if (value["type"]?.jsonPrimitive?.content != "text") return@mapIndexedNotNull null
					index to renderText(value["text"]?.jsonPrimitive?.content.orEmpty())
				}.toMap()
			val availableTools = structuredTools.toMutableList()
			val matchedToolIndices = mutableSetOf<Int>()
			val canonicalTraces = ArrayList<ChatPart.Tool>()
			for (trace in renderedText.values.flatMap { it.parts }.filterIsInstance<ChatPart.Tool>()) {
				val candidates = availableTools.filter { (_, tool) -> tool.name == trace.name && tool.result == trace.result }
				val match = candidates.firstOrNull { (_, tool) -> equivalentToolDetail(tool.detail, trace.detail) } ?: candidates.firstOrNull()
				if (match == null) {
					canonicalTraces += trace
				} else {
					availableTools.remove(match)
					matchedToolIndices += match.first
					canonicalTraces += match.second
				}
			}
			var traceIndex = 0
			val sb = StringBuilder()
			val rich = ArrayList<ChatPart>()
			for ((partIndex, p) in parts.withIndex()) {
				val po = p as? JsonObject ?: continue
				when (po["type"]?.jsonPrimitive?.content) {
					"text" -> {
						val rendered = renderedText[partIndex] ?: continue
						if (rendered.text.isNotEmpty()) {
							if (sb.isNotEmpty()) sb.append('\n')
							sb.append(rendered.text)
						}
						rich +=
							rendered.parts.map { part ->
								if (part is ChatPart.Tool) canonicalTraces.getOrNull(traceIndex++) ?: part else part
							}
					}

					"tool_call", "tool_result" -> if (partIndex !in matchedToolIndices) {
						val origin = shortcodeCalls.find { call -> shortcodeResultFor(po, call, objects) }
						if (po["type"]?.jsonPrimitive?.content == "tool_call" && po["shortcode"] is JsonObject) {
							val receipts = objects.filter {
								it["type"]?.jsonPrimitive?.content == "tool_result" && shortcodeResultFor(it, po, objects)
							}
							val receipt = receipts.lastOrNull { shortcodeStatus(it) != "pending" } ?: receipts.lastOrNull()
							val name = (po["shortcode"] as JsonObject)["name"]?.jsonPrimitive?.content ?: "shortcode"
							val status = receipt?.let(::shortcodeStatus) ?: "pending"
							rich += ChatPart.Tool(
								name,
								po.toString() + "\n" + receipts.joinToString("\n"),
								result = true,
								error = status == "failed",
								shortcodeLabel = shortcodeLabel(name, status, receipt),
							)
						} else if (origin == null) {
							val receipt = po["shortcode"] as? JsonObject
							val tool = structuredTool(po)
							if (tool != null) rich += if (receipt != null) {
								val name = receipt["name"]?.jsonPrimitive?.content ?: "shortcode"
								val status = shortcodeStatus(po)
								tool.copy(name = name, shortcodeLabel = shortcodeLabel(name, status, po))
							} else tool
						}
					}

					"image" -> {
						val assetId = po["assetId"]?.jsonPrimitive?.content ?: continue
						rich +=
							ChatPart.Image(
								assetId,
								po["filename"]?.jsonPrimitive?.content ?: "image",
								po["mimeType"]?.jsonPrimitive?.content ?: "image/*",
								po["alt"]?.jsonPrimitive?.content,
								po["width"]?.jsonPrimitive?.content?.toIntOrNull(),
								po["height"]?.jsonPrimitive?.content?.toIntOrNull(),
								po["sizeBytes"]?.jsonPrimitive?.content?.toLongOrNull(),
							)
					}

					"audio" -> {
						val assetId = po["assetId"]?.jsonPrimitive?.content?.takeIf(String::isNotBlank) ?: continue
						val mime = po["mimeType"]?.jsonPrimitive?.content?.takeIf { it.startsWith("audio/") } ?: continue
						rich += ChatPart.Audio(
							assetId, po["filename"]?.jsonPrimitive?.content ?: "speech.wav", mime,
							po["transcript"]?.jsonPrimitive?.content, po["sizeBytes"]?.jsonPrimitive?.content?.toLongOrNull(),
						)
					}

					"video" -> {
						val assetId = po["assetId"]?.jsonPrimitive?.content?.takeIf(String::isNotBlank) ?: continue
						val mime = po["mimeType"]?.jsonPrimitive?.content?.takeIf { it.startsWith("video/") } ?: continue
						rich += ChatPart.Video(assetId, po["filename"]?.jsonPrimitive?.content ?: "video.mp4", mime)
					}

					"external_context" -> {
						val source = (po["source"] as? JsonPrimitive)?.content?.takeIf(String::isNotBlank) ?: continue
						rich +=
							ChatPart.ExternalContext(
								source = source,
								label = (po["label"] as? JsonPrimitive)?.content?.takeIf(String::isNotBlank) ?: "External context",
								packageName = (po["packageName"] as? JsonPrimitive)?.content?.takeIf(String::isNotBlank),
								uri = (po["uri"] as? JsonPrimitive)?.content?.takeIf(String::isNotBlank),
								text = (po["text"] as? JsonPrimitive)?.content.orEmpty(),
								capturedAt = (po["capturedAt"] as? JsonPrimitive)?.content?.toLongOrNull() ?: 0L,
								mimeType = (po["mimeType"] as? JsonPrimitive)?.content?.takeIf(String::isNotBlank),
								sizeBytes = (po["sizeBytes"] as? JsonPrimitive)?.content?.toLongOrNull(),
							)
					}

					else -> {
						Unit
					}
				}
			}
			DisplayContentResult(sb.toString(), rich)
		} catch (_: Exception) {
			renderText(content)
		}
	}

	private fun renderText(content: String): DisplayContentResult {
		val visible = StringBuilder()
		val parts = ArrayList<ChatPart>()
		var cursor = 0
		var changed = false

		fun appendText(value: String) {
			if (value.isEmpty()) return
			visible.append(value)
			parts += ChatPart.Text(value)
		}

		while (cursor < content.length) {
			val thinkStart = content.indexOf("<think>", cursor).takeIf { it >= 0 }
			val toolStart = content.indexOf(TOOL_TRACE_START, cursor).takeIf { it >= 0 }
			val legacyTool = LEGACY_TOOL_MARKER.find(content, cursor)
			val legacyToolStart = legacyTool?.range?.first
			val next = listOfNotNull(thinkStart, toolStart, legacyToolStart).minOrNull()
			if (next == null) {
				appendText(content.substring(cursor))
				break
			}
			appendText(content.substring(cursor, next))
			when (next) {
				thinkStart -> {
					changed = true
					val thoughtStart = next + "<think>".length
					val end = content.indexOf("</think>", thoughtStart)
					val thought = content.substring(thoughtStart, if (end < 0) content.length else end).trim()
					if (thought.isNotEmpty()) parts += ChatPart.Thinking(thought)
					cursor = if (end < 0) content.length else end + "</think>".length
				}

				toolStart -> {
					val end = content.indexOf(TOOL_TRACE_END, next + TOOL_TRACE_START.length)
					if (end < 0) {
						appendText(content.substring(next))
						cursor = content.length
					} else {
						val body = content.substring(next + TOOL_TRACE_START.length, end)
						val tool = parseToolTrace(body)
						if (tool == null) appendText(content.substring(next, end + TOOL_TRACE_END.length)) else {
							parts += tool
							changed = true
						}
						cursor = end + TOOL_TRACE_END.length
					}
				}

				legacyToolStart -> {
					val marker = legacyTool ?: continue
					parts += ChatPart.Tool(marker.groupValues[1].trim(), "", result = false, error = false)
					changed = true
					cursor = marker.range.last + 1
				}
			}
		}

		val sanitized = parts.toMutableList()
		val firstText = sanitized.indexOfFirst { it is ChatPart.Text }
		if (firstText >= 0) {
			val value = (sanitized[firstText] as ChatPart.Text).text
			sanitized[firstText] = ChatPart.Text(stripSyntheticToolFallback(value))
		}
		val text = if (changed) visible.toString().trim() else content
		return DisplayContentResult(stripSyntheticToolFallback(text), sanitized.filterNot { it is ChatPart.Text && it.text.isEmpty() })
	}

	private fun toolDetail(element: JsonElement?): String =
		when (element) {
			is JsonPrimitive -> element.content
			null -> ""
			else -> element.toString()
		}

	private fun equivalentToolDetail(
		left: String,
		right: String,
	): Boolean {
		if (left.trim() == right.trim()) return true
		return runCatching { json.parseToJsonElement(left) == json.parseToJsonElement(right) }.getOrDefault(false)
	}

	private fun shortcodeLabel(name: String, status: String, receipt: JsonObject?): String {
		val label = "<$name> " + if (status == "completed") "✓" else status
		val reason = if (status == "failed") {
			receipt?.get("result")?.jsonPrimitive?.content
				?.replaceFirst(Regex("^Background job \\S+ \\S+\\.\\r?\\n"), "")
				?.lineSequence()?.firstOrNull()?.removePrefix("Error: ")?.trim()
		} else null
		return if (reason.isNullOrEmpty()) label else "$label: $reason"
	}

	private fun shortcodeStatus(result: JsonObject): String {
		(result["shortcode"] as? JsonObject)?.get("status")?.jsonPrimitive?.content?.let { return it }
		val text = result["result"]?.jsonPrimitive?.content.orEmpty()
		return when {
			text.startsWith("Tool job accepted.") -> "pending"
			Regex("^Background job \\S+ unknown\\.").containsMatchIn(text) || Regex("\"outcomeUnknown\"\\s*:\\s*true").containsMatchIn(text) -> "unknown"
			Regex("^Background job \\S+ cancelled\\.").containsMatchIn(text) -> "cancelled"
			result["isError"]?.jsonPrimitive?.content == "true" -> "failed"
			else -> "completed"
		}
	}

	private fun shortcodeResultFor(result: JsonObject, call: JsonObject, parts: List<JsonObject>): Boolean {
		if (result["type"]?.jsonPrimitive?.content != "tool_result") return false
		val id = call["id"]?.jsonPrimitive?.content ?: return false
		val receipt = result["shortcode"] as? JsonObject
		if (result["id"]?.jsonPrimitive?.content == id || receipt?.get("callId")?.jsonPrimitive?.content == id) return true
		val jobId = result["id"]?.jsonPrimitive?.content?.removePrefix("job-result:") ?: return false
		val accepted = parts.find { it["type"]?.jsonPrimitive?.content == "tool_result" && it["id"]?.jsonPrimitive?.content == id } ?: return false
		val text = accepted["result"]?.jsonPrimitive?.content.orEmpty()
		return text.startsWith("Tool job accepted.") && Regex("\"job_id\"\\s*:\\s*\"([^\"]+)\"").find(text)?.groupValues?.get(1) == jobId
	}

	private fun structuredTool(value: JsonObject): ChatPart.Tool? =
		when (value["type"]?.jsonPrimitive?.content) {
			"tool_call" ->
				ChatPart.Tool(
					value["name"]?.jsonPrimitive?.content ?: "tool",
					toolDetail(value["args"]),
					result = false,
					error = false,
				)

			"tool_result" ->
				ChatPart.Tool(
					value["name"]?.jsonPrimitive?.content ?: "tool",
					toolDetail(value["result"]),
					result = true,
					error = value["isError"]?.jsonPrimitive?.content?.toBooleanStrictOrNull() == true,
				)

			else -> null
		}

	private fun parseToolTrace(body: String): ChatPart.Tool? {
		val trimmed = body.trim()
		val headerEnd = trimmed.indexOf('\n').let { if (it < 0) trimmed.length else it }
		val header = trimmed.substring(0, headerEnd).trim()
		val result = header.startsWith("Tool result:")
		if (!result && !header.startsWith("Tool call:")) return null
		val nameStart = header.indexOf('`')
		val nameEnd = if (nameStart >= 0) header.indexOf('`', nameStart + 1) else -1
		if (nameStart < 0 || nameEnd <= nameStart + 1) return null
		val detail = if (headerEnd < trimmed.length) unwrapMarkdownFence(trimmed.substring(headerEnd + 1)) else ""
		return ChatPart.Tool(header.substring(nameStart + 1, nameEnd), detail, result = result, error = false)
	}

	private fun unwrapMarkdownFence(value: String): String {
		val lines = value.trim().lines()
		if (lines.size < 2) return value.trim()
		val fenceLength = lines.first().takeWhile { it == '`' }.length
		if (fenceLength < 3) return value.trim()
		val closing = "`".repeat(fenceLength)
		val last = lines.indexOfLast { it.trim() == closing }
		if (last <= 0) return value.trim()
		return lines.subList(1, last).joinToString("\n")
	}

	private fun stripSyntheticToolFallback(value: String): String =
		value.replaceFirst(Regex("^\\s*\\(performed a tool call\\)\\s*"), "")

	private const val TOOL_TRACE_START = "<!-- clara-tool-trace:start -->"
	private const val TOOL_TRACE_END = "<!-- clara-tool-trace:end -->"
	private val LEGACY_TOOL_MARKER = Regex("\\[calling tools: ([^]]+)]")
}
