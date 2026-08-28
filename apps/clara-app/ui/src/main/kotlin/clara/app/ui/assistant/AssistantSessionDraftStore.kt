package clara.app.ui.assistant

import android.content.Context
import clara.app.system.chat.ChatPart
import clara.app.system.chat.decodeExternalContextDraft
import clara.app.system.chat.encodeExternalContextDraft
import clara.app.system.sync.MirrorDb
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

internal data class AssistantSessionDraft(
	val query: String = "",
	val context: ChatPart.ExternalContext? = null,
	val conversationStarted: Boolean = false,
	val sessionId: String? = null,
)

internal const val ASSISTANT_SESSION_DRAFT_KEY = "assistant-session"

/** Cross-process durable draft for an assistant overlay that Android may kill independently. */
internal class AssistantSessionDraftStore(
	context: Context,
) : AutoCloseable {
	private val db = MirrorDb(context.applicationContext)

	fun load(): AssistantSessionDraft {
		val stored = db.loadDraft(ASSISTANT_SESSION_DRAFT_KEY) ?: return AssistantSessionDraft()
		return decodeAssistantSessionDraft(stored) ?: AssistantSessionDraft().also { db.deleteDraft(ASSISTANT_SESSION_DRAFT_KEY) }
	}

	fun save(draft: AssistantSessionDraft): Boolean =
		db.replaceDrafts(
			mapOf(
				ASSISTANT_SESSION_DRAFT_KEY to
					draft
						.takeUnless { it.query.isEmpty() && it.context == null && !it.conversationStarted }
						?.let(::encodeAssistantSessionDraft),
			),
		)

	fun clear(): Boolean = db.replaceDrafts(mapOf(ASSISTANT_SESSION_DRAFT_KEY to null))

	override fun close() = db.close()
}

internal fun encodeAssistantSessionDraft(
	draft: AssistantSessionDraft,
	savedAt: Long = System.currentTimeMillis(),
): String =
	buildJsonObject {
		put("version", 2)
		put("savedAt", savedAt)
		put("query", draft.query)
		draft.context?.let { context -> put("context", encodeExternalContextDraft(listOf(context))) }
		put("conversationStarted", draft.conversationStarted)
		draft.sessionId?.let { put("sessionId", it) }
	}.toString()

internal fun decodeAssistantSessionDraft(
	value: String?,
	now: Long = System.currentTimeMillis(),
): AssistantSessionDraft? =
	runCatching {
		val row = Json.parseToJsonElement(value ?: return null).jsonObject
		val version = row["version"]?.jsonPrimitive?.content?.toIntOrNull()
		if (version !in 1..2) return null
		val savedAt = row["savedAt"]?.jsonPrimitive?.content?.toLongOrNull() ?: return null
		if (savedAt > now + MAX_CLOCK_SKEW_MS || now - savedAt > MAX_DRAFT_AGE_MS) return null
		val query = row["query"]?.jsonPrimitive?.content.orEmpty()
		if (query.length > MAX_ASSISTANT_QUERY_CHARS) return null
		val encodedContext = row["context"]?.jsonPrimitive?.content
		val context = encodedContext?.let(::decodeExternalContextDraft)?.singleOrNull()
		if (encodedContext != null && !context.validAssistantContext()) return null
		val conversationStarted =
			if (version == 1) {
				false
			} else {
				row["conversationStarted"]?.jsonPrimitive?.content?.toBooleanStrictOrNull() ?: return null
			}
		val rawSessionId = row["sessionId"]?.jsonPrimitive?.content
		val sessionId = rawSessionId?.takeIf(::validAssistantSessionId)
		if (rawSessionId != null && sessionId == null) return null
		if (!conversationStarted && sessionId != null) return null
		AssistantSessionDraft(query, context, conversationStarted, sessionId)
	}.getOrNull()

private const val MAX_ASSISTANT_QUERY_CHARS = 64_000
private const val MAX_ASSISTANT_SESSION_ID_CHARS = 256
private const val MAX_DRAFT_AGE_MS = 60 * 60 * 1_000L
private const val MAX_CLOCK_SKEW_MS = 5 * 60 * 1_000L

private fun ChatPart.ExternalContext?.validAssistantContext(): Boolean =
	this != null &&
		source == "android_assist" &&
		label.length in 1..160 &&
		(packageName?.length ?: 0) <= 255 &&
		(uri?.length ?: 0) <= 2_048 &&
		text.length <= 24_000

private fun validAssistantSessionId(value: String): Boolean =
	value.length in 1..MAX_ASSISTANT_SESSION_ID_CHARS && value.none(Char::isISOControl)
