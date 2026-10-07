package clara.app.system.chat

import android.content.Context
import android.content.SharedPreferences
import clara.app.system.service.ChatStreamChunk
import clara.app.system.service.ChatStreamEnd
import clara.app.system.service.DataSyncService
import clara.app.system.sync.CHAT_LOCAL_CREATED_AT
import clara.app.system.sync.CHAT_LOCAL_ORDER_AFTER_ID
import clara.app.system.sync.LOCAL_OUTBOX_DEPENDENCY
import clara.app.system.sync.LOCAL_SESSION_REMOVED_IDS
import clara.app.system.sync.LOCAL_SESSION_RETAINED_IDS
import clara.app.system.sync.MirrorDb
import clara.app.system.sync.MirrorWriteFailure
import clara.app.system.sync.MirrorWriteResult
import clara.app.system.sync.payloadObject
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.util.Collections
import java.util.UUID

enum class ChatDelivery {
	SENDING,
	DELIVERED,
	FAILED,
}

enum class ChatWriteFailure {
	DATABASE_BUSY,
	STORAGE_FULL,
	DISK_IO,
	REJECTED,
	UNKNOWN,
}

data class ChatWriteResult(
	val queued: Boolean,
	val failure: ChatWriteFailure? = null,
) {
	companion object {
		val SUCCESS = ChatWriteResult(queued = true)
		val REJECTED = ChatWriteResult(queued = false, failure = ChatWriteFailure.REJECTED)
	}
}

/** One chat message for display. [pending] = optimistic (not yet mirrored). */
data class ChatMsg(
	val id: String,
	val role: String,
	val content: String,
	val createdAt: Long,
	val pending: Boolean = false,
	val parts: List<ChatPart> = emptyList(),
	val rawContent: String = content,
	val delivery: ChatDelivery? = null,
	val deliveryError: String? = null,
	val idemKey: String? = null,
	/** Session this optimistic row belongs to; null means the not-yet-created chat. */
	val sessionId: String? = null,
	/** Canonical Core message id for optimistic/stream rows whose display id is local. */
	val orderId: Long? = id.toLongOrNull(),
	/** Last Core message visible when an optimistic user row was created. */
	val orderAfterId: Long? = null,
	/** Distinguishes a new-chat anchor from older provisional rows with no anchor metadata. */
	val orderAnchorKnown: Boolean = false,
	val live: Boolean = false,
	val contextSummary: ChatContextSummary? = null,
)

data class ChatContextSummary(
	val summaryMessageId: Long,
	val sourceMessageCount: Int,
	val coveredThroughMessageId: Long,
	val hierarchyLevel: Int,
)

sealed interface ChatPart {
	data class Text(
		val text: String,
	) : ChatPart

	data class Image(
		val assetId: String,
		val filename: String,
		val mimeType: String,
		val alt: String?,
		val width: Int? = null,
		val height: Int? = null,
		val sizeBytes: Long? = null,
	) : ChatPart

	data class Audio(
		val assetId: String,
		val filename: String,
		val mimeType: String,
		val transcript: String? = null,
		val sizeBytes: Long? = null,
	) : ChatPart

	data class Tool(
		val name: String,
		val detail: String,
		val result: Boolean,
		val error: Boolean,
	) : ChatPart

	data class Thinking(
		val text: String,
	) : ChatPart

	/** Provenance-preserving data supplied by another Android app or system surface. */
	data class ExternalContext(
		val source: String,
		val label: String,
		val packageName: String? = null,
		val uri: String? = null,
		val text: String,
		val capturedAt: Long,
		val mimeType: String? = null,
		val sizeBytes: Long? = null,
	) : ChatPart
}

data class ChatSession(
	val id: String,
	val name: String,
	val updatedAt: Long,
	val archived: Boolean = false,
	val isPrivate: Boolean = false,
	val locked: Boolean = false,
	val ttsEnabled: Boolean = false,
	val listeningMode: String = "disabled",
)

/** Test seam for the native chat surface. */
interface ChatController {
	val activeSessionId: String?

	fun onChange(block: () -> Unit): () -> Unit

	/** Immediate transport state used to override a lagging mirrored run row. */
	fun activeLiveRunId(sessionId: String): String? = null

	fun activeLiveRuns(): Map<String, String> = emptyMap()

	fun isLiveRunFinished(runId: String): Boolean = false

	fun hasPendingChatSend(sessionId: String?): Boolean = false

	fun hasPendingChatSendOutside(sessionId: String?): Boolean = false

	suspend fun setActiveSession(id: String?): Boolean

	suspend fun newChat(): Boolean

	suspend fun sessions(): List<ChatSession>

	suspend fun messages(): List<ChatMsg>

	suspend fun send(
		text: String,
		images: List<ChatPart.Image> = emptyList(),
		skillId: String? = null,
		externalContexts: List<ChatPart.ExternalContext> = emptyList(),
		relatedDraftUpdates: Map<String, String?> = emptyMap(),
	): Boolean

	suspend fun sendResult(
		text: String,
		images: List<ChatPart.Image> = emptyList(),
		skillId: String? = null,
		externalContexts: List<ChatPart.ExternalContext> = emptyList(),
		relatedDraftUpdates: Map<String, String?> = emptyMap(),
	): ChatWriteResult =
		if (send(text, images, skillId, externalContexts, relatedDraftUpdates)) ChatWriteResult.SUCCESS else ChatWriteResult.REJECTED

	suspend fun steer(
		text: String,
		images: List<ChatPart.Image> = emptyList(),
		externalContexts: List<ChatPart.ExternalContext> = emptyList(),
	): Boolean

	suspend fun steerResult(
		text: String,
		images: List<ChatPart.Image> = emptyList(),
		externalContexts: List<ChatPart.ExternalContext> = emptyList(),
	): ChatWriteResult = if (steer(text, images, externalContexts)) ChatWriteResult.SUCCESS else ChatWriteResult.REJECTED

	suspend fun temperature(): Double

	suspend fun updateTemperature(value: Double): Boolean

	suspend fun contextUsageTokens(): Long?

	suspend fun clearContextUsage()

	suspend fun selectedSkillId(): String?

	suspend fun updateSelectedSkillId(value: String?): Boolean

	suspend fun truncateBefore(messageId: String): Boolean

	suspend fun editAndResend(
		messageId: String,
		text: String,
		images: List<ChatPart.Image> = emptyList(),
		skillId: String? = null,
		externalContexts: List<ChatPart.ExternalContext> = emptyList(),
	): Boolean

	suspend fun retryDelivery(messageId: String): Boolean = false

	suspend fun draft(): String

	suspend fun updateDraft(value: String): Boolean

	suspend fun draftImages(): List<ChatPart.Image>

	suspend fun updateDraftImages(images: List<ChatPart.Image>): Boolean

	suspend fun draftExternalContexts(): List<ChatPart.ExternalContext> = emptyList()

	suspend fun updateDraftExternalContexts(contexts: List<ChatPart.ExternalContext>): Boolean

	suspend fun updateComposerDraft(
		text: String,
		images: List<ChatPart.Image>,
		skillId: String?,
		externalContexts: List<ChatPart.ExternalContext>,
		relatedDraftUpdates: Map<String, String?> = emptyMap(),
	): Boolean

	suspend fun updateComposerDraftResult(
		text: String,
		images: List<ChatPart.Image>,
		skillId: String?,
		externalContexts: List<ChatPart.ExternalContext>,
		relatedDraftUpdates: Map<String, String?> = emptyMap(),
	): ChatWriteResult =
		if (updateComposerDraft(text, images, skillId, externalContexts, relatedDraftUpdates)) {
			ChatWriteResult.SUCCESS
		} else {
			ChatWriteResult.REJECTED
		}

	fun attach(): () -> Unit
}

/**
 * The UI-facing view over Core's local cached replica: sessions, messages,
 * optimistic user sends, and the live stream buffer. Reads stay local; the
 * transport updates the cache independently of rendering and selection.
 */
class ChatModel(
	context: Context,
) : ChatController,
	AutoCloseable {
	private val appContext = context.applicationContext
	private val db = MirrorDb(appContext)
	private val prefs: SharedPreferences = appContext.getSharedPreferences(CHAT_PREFERENCES_NAME, Context.MODE_PRIVATE)
	private val json = Json { ignoreUnknownKeys = true }

	@Volatile
	override var activeSessionId: String? = prefs.getString(CHAT_ACTIVE_SESSION_KEY, null)
		private set

	/** Optimistic user messages not yet in the mirror. */
	private val pending = Collections.synchronizedList(mutableListOf<ChatMsg>())

	/** Live stream text bound to the exact Core run and assistant row. */
	private val streamLock = Any()
	private val streaming = mutableMapOf<ChatStreamKey, BufferedChatStream>()

	/**
	 * Finalized stream text by exact run and assistant row. The relay is kept
	 * until that same mirror row contains the final content, never applied to
	 * whichever assistant message happens to be newest.
	 */
	private val streamFinal = mutableMapOf<ChatStreamKey, FinalizedChatStream>()
	private val compactionInvalidatedStreams = mutableSetOf<ChatStreamKey>()
	private val activeLiveRuns = mutableMapOf<String, String>()
	private val finishedLiveRuns = mutableSetOf<String>()

	/** Optimistic replacement shown until the removed mirror rows disappear. */
	private val historyOverrides = Collections.synchronizedMap(mutableMapOf<String, HistoryOverride>())

	private val onChangeListeners = Collections.synchronizedList(mutableListOf<() -> Unit>())

	override fun onChange(block: () -> Unit): () -> Unit {
		onChangeListeners += block
		return { onChangeListeners.remove(block) }
	}

	override fun activeLiveRunId(sessionId: String): String? = synchronized(streamLock) { activeLiveRuns[sessionId] }

	override fun activeLiveRuns(): Map<String, String> = synchronized(streamLock) { activeLiveRuns.toMap() }

	override fun isLiveRunFinished(runId: String): Boolean = synchronized(streamLock) { runId in finishedLiveRuns }

	override fun hasPendingChatSend(sessionId: String?): Boolean =
		synchronized(pending) { pending.any { isUnacknowledgedChatSend(it, sessionId) } }

	override fun hasPendingChatSendOutside(sessionId: String?): Boolean =
		synchronized(pending) {
			pending.any { message ->
				message.sessionId != sessionId && isUnacknowledgedChatSend(message, message.sessionId)
			}
		}

	fun notifyChanged() {
		for (l in onChangeListeners) runCatching { l() }
	}

	override suspend fun setActiveSession(id: String?): Boolean {
		val saved = commitActiveChatSession(prefs, id)
		if (!saved) return false
		activeSessionId = id
		notifyChanged()
		id?.let { DataSyncService.INSTANCE?.resumeChatSession(it, force = true) }
		return true
	}

	override suspend fun newChat(): Boolean = setActiveSession(null)

	override suspend fun sessions(): List<ChatSession> {
		val out = ArrayList<ChatSession>()
		for (row in db.projectedRows("sessions")) {
			parseChatSession(row.toString())?.let(out::add)
		}
		return out.sortedByDescending { it.updatedAt }
	}

	/**
	 * Messages for the active session: mirror rows (oldest → newest) +
	 * optimistic pending sends + the live stream buffer. A pending send drops
	 * out only when its exact canonical Core row appears.
	 */
	override suspend fun messages(): List<ChatMsg> {
		val sid = activeSessionId
		restorePendingChatMessages(sid)
		val out = ArrayList<ChatMsg>()
		val rows = sid?.let(db::messageRows).orEmpty()
		val mirroredOrderIds = mutableSetOf<Long>()
		for ((_, payload) in rows) {
			try {
				val o = json.parseToJsonElement(payload).jsonObject
				if (o["session_id"]?.jsonPrimitive?.content != sid) continue
				val messageId = o["id"]?.jsonPrimitive?.content ?: ""
				messageId.toLongOrNull()?.let(mirroredOrderIds::add)
				val content = o["content"]?.jsonPrimitive?.content ?: ""
				val rendered = DisplayContent.render(content)
				val text = rendered.text
				if (text.isEmpty() && rendered.parts.isEmpty()) continue // empty pre-run assistant placeholder
				val role = o["role"]?.jsonPrimitive?.content ?: "user"
				out +=
					ChatMsg(
						id = messageId,
						role = role,
						content = text,
						createdAt = o["created_at"]?.jsonPrimitive?.content?.toLongOrNull() ?: 0L,
						parts = rendered.parts,
						rawContent = content,
						delivery = if (role == "user") ChatDelivery.DELIVERED else null,
					)
			} catch (_: Exception) {
			}
		}
		if (sid != null) out += contextSummaryMessages(db.rows("contextSummaries"), sid)
		out.replaceWithOrderedMessages()
		val mirroredIds = out.mapTo(mutableSetOf()) { it.id }
		val historyProjections = sid?.let(db::chatHistoryProjections).orEmpty()
		val historyRemovedIds = historyProjections.flatMapTo(mutableSetOf()) { it.removedIds }
		if (historyRemovedIds.isNotEmpty()) out.removeAll { it.id in historyRemovedIds }
		val historyOutboxCutoff = historyProjections.maxOfOrNull { it.outboxId }
		val historyCreatedAt = historyProjections.maxOfOrNull { it.createdAt }
		val queuedReplacement = if (historyProjections.isEmpty()) sid?.let(::queuedHistoryReplacement) else null
		if (queuedReplacement != null) out.retainAll { it.id in queuedReplacement.retainedIds }
		val override = sid?.let(historyOverrides::get)
		if (override != null) {
			val failed = db.failedOutbox().any { it.idemKey == override.idemKey }
			if (!keepHistoryOverride(out.mapTo(mutableSetOf()) { it.id }, override.removedIds, failed)) {
				historyOverrides.remove(sid)
			} else {
				out.clear()
				out += override.retained
			}
		}
		// Optimistic sends still absent from the mirror.
		val retainedPending = ArrayList<ChatMsg>()
		val visiblePending = ArrayList<ChatMsg>()
		synchronized(pending) {
			for (p in pending) {
				val outbox = p.idemKey?.let(db::outboxItem)
				if (outbox == null && p.delivery == ChatDelivery.FAILED) continue
				val delivery = pendingDelivery(outbox)
				val refreshed = p.copy(delivery = delivery.first, deliveryError = delivery.second)
				if (p.orderId == null || p.orderId !in mirroredOrderIds) retainedPending += refreshed
				if (!shouldDisplayPendingMessage(p, sid, mirroredOrderIds)) continue
				if (historyOutboxCutoff != null && outbox != null && outbox.id <= historyOutboxCutoff) continue
				if (queuedReplacement != null && outbox != null && outbox.id <= queuedReplacement.outboxId) continue
				if (override != null && p.idemKey in override.removedPendingIdemKeys) continue
				visiblePending += refreshed
			}
			pending.clear()
			pending += retainedPending
		}
		out += visiblePending
		out.replaceWithOrderedMessages()
		// A compaction invalidates old assistant ids, but the old overlay remains
		// visible until the replacement rows have actually reached the local mirror.
		// This prevents both thinking and prose from blinking out on the event alone.
		if (sid != null) {
			synchronized(streamLock) {
				val resolved =
					compactionInvalidatedStreams.filter { key ->
						key.sessionId == sid && shouldRetireCompactedStream(key.assistantMessageId, mirroredOrderIds)
					}
				for (key in resolved) {
					streaming.remove(key)
					streamFinal.remove(key)
					compactionInvalidatedStreams.remove(key)
				}
			}
		}
		val finalized =
			if (sid == null) {
				emptyList()
			} else {
				synchronized(streamLock) {
					streamFinal.entries.filter { it.key.sessionId == sid }.map { it.key to it.value.presentation }
				}
			}
		for ((key, presentation) in finalized) {
			if (chatStreamMatchesMirror(out, presentation)) synchronized(streamLock) { streamFinal.remove(key) }
		}
		val finalPresentations =
			synchronized(streamLock) {
				finalized
					.filterNot { (key, _) -> streamFinal[key] == null }
					.map { it.second }
					.filter { historyCreatedAt == null || it.occurredAt > historyCreatedAt }
			}
		val livePresentations =
			if (sid == null) {
				emptyList()
			} else {
					synchronized(streamLock) {
						streaming.entries
						.filter {
							it.key.sessionId == sid &&
								it.value.content().isNotEmpty() &&
								(historyCreatedAt == null || it.value.startedAt > historyCreatedAt)
						}
						.map { (key, buffer) ->
							ChatStreamPresentation(
								key.runId,
								key.assistantMessageId,
								buffer.content(),
								buffer.startedAt,
								live = true,
							)
						}
				}
			}
		if (sid != null && historyProjections.isNotEmpty()) db.pruneAcknowledgedChatHistoryProjections(sid, mirroredIds)
		return mergeChatStreams(out, finalPresentations + livePresentations)
	}

	private fun queuedHistoryReplacement(sessionId: String): QueuedHistoryReplacement? =
		db
			.outboxForOperations(setOf("session.replace"))
			.asReversed()
			.firstNotNullOfOrNull { item ->
				if (item.status == "failed") return@firstNotNullOfOrNull null
				val payload = runCatching(item::payloadObject).getOrNull() ?: return@firstNotNullOfOrNull null
				if (payload["sessionId"]?.jsonPrimitive?.content != sessionId) return@firstNotNullOfOrNull null
				val retainedIds =
					(payload[LOCAL_SESSION_RETAINED_IDS] as? JsonArray)
						?.mapNotNull { (it as? JsonPrimitive)?.content }
						?.toSet()
						?: return@firstNotNullOfOrNull null
				QueuedHistoryReplacement(retainedIds, item.id)
			}

	/**
	 * The mirror stores message content as the box's serialized envelope
	 * (`{"version":1,"parts":[{type:"text",text},...]}`) — render only the
	 * text parts. Plain (non-JSON) content passes through unchanged.
	 */
	override suspend fun send(
		text: String,
		images: List<ChatPart.Image>,
		skillId: String?,
		externalContexts: List<ChatPart.ExternalContext>,
		relatedDraftUpdates: Map<String, String?>,
	): Boolean = sendResult(text, images, skillId, externalContexts, relatedDraftUpdates).queued

	override suspend fun sendResult(
		text: String,
		images: List<ChatPart.Image>,
		skillId: String?,
		externalContexts: List<ChatPart.ExternalContext>,
		relatedDraftUpdates: Map<String, String?>,
	): ChatWriteResult {
		val targetSessionId = activeSessionId
		val trimmed = text.trim()
		if (trimmed.isEmpty() && images.isEmpty() && externalContexts.isEmpty()) return ChatWriteResult.REJECTED
		if (hasPendingChatSend(targetSessionId)) return ChatWriteResult.REJECTED
		val content = encodedChatContent(trimmed, images, externalContexts)
		val idemKey = "chat-${UUID.randomUUID()}"
		val orderAfterId = latestOrderId(targetSessionId)
		val chatTemperature = temperature()
		val optimistic =
			ChatMsg(
				id = "p-$idemKey",
				role = "user",
				content = trimmed,
				createdAt = System.currentTimeMillis(),
				pending = true,
				parts = listOfNotNull(trimmed.takeIf(String::isNotEmpty)?.let(ChatPart::Text)) + images + externalContexts,
				delivery = ChatDelivery.SENDING,
				idemKey = idemKey,
				sessionId = targetSessionId,
				orderAfterId = orderAfterId,
				orderAnchorKnown = true,
			)
		var writeResult = MirrorWriteResult(false, MirrorWriteFailure.UNKNOWN)
		val queued =
			stagePendingChatMessage(pending, optimistic) {
				writeResult = db.enqueueChatComposerMutationResult(
					"chat.send",
					buildJsonObject {
						put("content", content)
						targetSessionId?.let { put("sessionId", it) }
						put("temperature", chatTemperature)
						skillId?.takeIf(String::isNotBlank)?.let { put("skillId", it) }
						put(CHAT_LOCAL_CREATED_AT, optimistic.createdAt)
						orderAfterId?.let { put(CHAT_LOCAL_ORDER_AFTER_ID, it) }
					},
					idemKey,
					composerDraftKeys(includeSkill = true).associateWith { null } + relatedDraftUpdates,
				)
				writeResult.committed
			}
		if (!queued) return writeResult.toChatWriteResult()
		runCatching { DataSyncService.INSTANCE?.nudgeWrites() ?: DataSyncService.start(appContext) }
		notifyChanged()
		return ChatWriteResult.SUCCESS
	}

	override suspend fun steer(
		text: String,
		images: List<ChatPart.Image>,
		externalContexts: List<ChatPart.ExternalContext>,
	): Boolean = steerResult(text, images, externalContexts).queued

	override suspend fun steerResult(
		text: String,
		images: List<ChatPart.Image>,
		externalContexts: List<ChatPart.ExternalContext>,
	): ChatWriteResult {
		val sessionId = activeSessionId ?: return ChatWriteResult.REJECTED
		val trimmed = text.trim()
		if (trimmed.isEmpty() && images.isEmpty() && externalContexts.isEmpty()) return ChatWriteResult.REJECTED
		val content = encodedChatContent(trimmed, images, externalContexts)
		val idemKey = "steer-${UUID.randomUUID()}"
		val orderAfterId = latestOrderId(sessionId)
		val createdAt = System.currentTimeMillis()
		val optimistic =
			ChatMsg(
				id = "p-$idemKey",
				role = "user",
				content = trimmed,
				createdAt = createdAt,
				pending = true,
				parts = listOfNotNull(trimmed.takeIf(String::isNotEmpty)?.let(ChatPart::Text)) + images + externalContexts,
				delivery = ChatDelivery.SENDING,
				idemKey = idemKey,
				sessionId = sessionId,
				orderAfterId = orderAfterId,
				orderAnchorKnown = true,
			)
		var writeResult = MirrorWriteResult(false, MirrorWriteFailure.UNKNOWN)
		val queued =
			stagePendingChatMessage(pending, optimistic) {
				writeResult = db.enqueueChatComposerMutationResult(
					"chat.steer",
					buildJsonObject {
						put("sessionId", sessionId)
						put("content", content)
						put(CHAT_LOCAL_CREATED_AT, createdAt)
						orderAfterId?.let { put(CHAT_LOCAL_ORDER_AFTER_ID, it) }
					},
					idemKey,
					composerDraftKeys(includeSkill = false),
				)
				writeResult.committed
			}
		if (!queued) return writeResult.toChatWriteResult()
		runCatching { DataSyncService.INSTANCE?.nudgeWrites() ?: DataSyncService.start(appContext) }
		notifyChanged()
		return ChatWriteResult.SUCCESS
	}

	private fun restorePendingChatMessages(sessionId: String?) {
		val known = synchronized(pending) { pending.mapNotNullTo(mutableSetOf(), ChatMsg::idemKey) }
		val restored = mutableListOf<ChatMsg>()
		for (item in db.outboxForOperations(setOf("chat.send", "chat.steer"))) {
			if (item.idemKey in known) continue
			val payload = runCatching(item::payloadObject).getOrNull() ?: continue
			val targetSession = (payload["sessionId"] as? JsonPrimitive)?.content
			if (targetSession != sessionId) continue
			val rawContent = (payload["content"] as? JsonPrimitive)?.content ?: continue
			val rendered = DisplayContent.render(rawContent)
			val createdAt = payload[CHAT_LOCAL_CREATED_AT]?.jsonPrimitive?.longOrNull ?: item.createdAt
			val orderAfterId = payload[CHAT_LOCAL_ORDER_AFTER_ID]?.jsonPrimitive?.longOrNull
			val delivery = pendingDelivery(item)
			restored +=
				ChatMsg(
					id = "p-${item.idemKey}",
					role = "user",
					content = rendered.text,
					createdAt = createdAt,
					pending = true,
					parts = rendered.parts,
					rawContent = rawContent,
					delivery = delivery.first,
					deliveryError = delivery.second,
					idemKey = item.idemKey,
					sessionId = targetSession,
					orderAfterId = orderAfterId,
					orderAnchorKnown = CHAT_LOCAL_ORDER_AFTER_ID in payload || targetSession == null,
				)
		}
		if (restored.isNotEmpty()) synchronized(pending) { pending += restored }
	}

	override suspend fun retryDelivery(messageId: String): Boolean {
		val message = synchronized(pending) { pending.firstOrNull { it.id == messageId } } ?: return false
		val key = message.idemKey ?: return false
		val item = db.outboxItem(key) ?: return false
		val retryKey = failedDependency(item) ?: key
		val service = DataSyncService.INSTANCE
		val retried = service?.retryWrite(retryKey) ?: db.retryOutbox(retryKey).also { if (it) DataSyncService.start(appContext) }
		if (retried) notifyChanged()
		return retried
	}

	private fun pendingDelivery(item: MirrorDb.OutboxItem?): Pair<ChatDelivery, String?> {
		if (item == null) return ChatDelivery.DELIVERED to null
		if (item.status == "failed") return ChatDelivery.FAILED to item.lastError
		val dependency = failedDependency(item)?.let(db::outboxItem)
		return if (dependency == null) {
			ChatDelivery.SENDING to null
		} else {
			ChatDelivery.FAILED to
				listOfNotNull(EDIT_HISTORY_FAILED, dependency.lastError?.takeIf(String::isNotBlank)).joinToString(": ")
		}
	}

	private fun failedDependency(item: MirrorDb.OutboxItem): String? {
		val dependencyKey =
			runCatching { item.payloadObject()[LOCAL_OUTBOX_DEPENDENCY]?.jsonPrimitive?.content }
				.getOrNull()
				?: return null
		return dependencyKey.takeIf { db.outboxItem(it)?.status == "failed" }
	}

	private fun latestOrderId(sessionId: String?): Long? {
		if (sessionId == null) return null
		val pendingIds = synchronized(pending) { pending.filter { it.sessionId == sessionId }.mapNotNull(ChatMsg::orderId) }
		val streamIds =
			synchronized(streamLock) {
				(streaming.keys + streamFinal.keys).filter { it.sessionId == sessionId }.mapNotNull { it.assistantMessageId }
			}
		return (pendingIds + streamIds + listOfNotNull(db.latestMessageId(sessionId))).maxOrNull()
	}

	override suspend fun temperature(): Double = normalizeChatTemperature(prefs.getFloat(KEY_TEMPERATURE, DEFAULT_CHAT_TEMPERATURE.toFloat()).toDouble())

	override suspend fun updateTemperature(value: Double): Boolean {
		val saved = prefs.edit().putFloat(KEY_TEMPERATURE, normalizeChatTemperature(value).toFloat()).commit()
		if (saved) notifyChanged()
		return saved
	}

	override suspend fun contextUsageTokens(): Long? {
		val sid = activeSessionId ?: return null
		val key = contextUsageKey(sid)
		return if (prefs.contains(key)) prefs.getLong(key, 0) else null
	}

	override suspend fun clearContextUsage() {
		activeSessionId?.let { prefs.edit().remove(contextUsageKey(it)).apply() }
		notifyChanged()
	}

	override suspend fun selectedSkillId(): String? = db.loadDraft(skillDraftKey())?.takeIf(String::isNotBlank)

	override suspend fun updateSelectedSkillId(value: String?): Boolean {
		val saved = updateComposerDraft(draft(), draftImages(), value, draftExternalContexts())
		if (saved) notifyChanged()
		return saved
	}

	override suspend fun truncateBefore(messageId: String): Boolean {
		val sid = activeSessionId ?: return false
		val current = messages()
		val index = current.indexOfFirst { it.id == messageId }
		if (index < 0 || messageId.toLongOrNull() == null) return false
		val retained = current.take(index).filter { it.id.toLongOrNull() != null }
		val removedIds = current.drop(index).mapNotNull { message -> message.id.takeIf { it.toLongOrNull() != null } }.toSet()
		val removedPendingIdemKeys = current.drop(index).mapNotNull(ChatMsg::idemKey).toSet()
		val payload = replacementPayload(sid, retained, removedIds)
		val idemKey = "session-replace-${UUID.randomUUID()}"
		val queued =
			db.enqueueChatHistoryReplacement(
				payload,
				idemKey,
				removedPendingIdemKeys,
				mapOf(
					chatEditActiveDraftKey(sid) to null,
					chatEditMessageDraftKey(sid, messageId) to null,
				),
			)
		if (!queued) return false
		historyOverrides[sid] = HistoryOverride(retained, removedIds, removedPendingIdemKeys, idemKey)
		clearContextUsage()
		DataSyncService.INSTANCE?.nudgeWrites() ?: DataSyncService.start(appContext)
		notifyChanged()
		return true
	}

	override suspend fun editAndResend(
		messageId: String,
		text: String,
		images: List<ChatPart.Image>,
		skillId: String?,
		externalContexts: List<ChatPart.ExternalContext>,
	): Boolean {
		val sid = activeSessionId ?: return false
		val trimmed = text.trim()
		if (trimmed.isEmpty() && images.isEmpty() && externalContexts.isEmpty()) return false
		val current = messages()
		val index = current.indexOfFirst { it.id == messageId }
		if (index < 0 || messageId.toLongOrNull() == null) return false
		val retained = current.take(index).filter { it.id.toLongOrNull() != null }
		val removedIds = current.drop(index).mapNotNull { message -> message.id.takeIf { it.toLongOrNull() != null } }.toSet()
		val removedPendingIdemKeys = current.drop(index).mapNotNull(ChatMsg::idemKey).toSet()
		val replacementPayload = replacementPayload(sid, retained, removedIds)
		val replacementIdemKey = "session-replace-${UUID.randomUUID()}"
		val sendIdemKey = "chat-${UUID.randomUUID()}"
		val createdAt = System.currentTimeMillis()
		val orderAfterId = retained.mapNotNull(ChatMsg::orderId).maxOrNull()
		val content = encodedChatContent(trimmed, images, externalContexts)
		val sendPayload =
			buildJsonObject {
				put("content", content)
				put("sessionId", sid)
				put("temperature", temperature())
				skillId?.takeIf(String::isNotBlank)?.let { put("skillId", it) }
				put(CHAT_LOCAL_CREATED_AT, createdAt)
				orderAfterId?.let { put(CHAT_LOCAL_ORDER_AFTER_ID, it) }
				put(LOCAL_OUTBOX_DEPENDENCY, replacementIdemKey)
			}
		val optimistic =
			ChatMsg(
				id = "p-$sendIdemKey",
				role = "user",
				content = trimmed,
				createdAt = createdAt,
				pending = true,
				parts = listOfNotNull(trimmed.takeIf(String::isNotEmpty)?.let(ChatPart::Text)) + images + externalContexts,
				delivery = ChatDelivery.SENDING,
				idemKey = sendIdemKey,
				sessionId = sid,
				orderAfterId = orderAfterId,
				orderAnchorKnown = true,
			)
		val queued =
			stagePendingChatMessage(pending, optimistic) {
				db.enqueueChatEditAndResend(
					replacementPayload,
					replacementIdemKey,
					removedPendingIdemKeys,
					sendPayload,
					sendIdemKey,
					mapOf(
						chatEditActiveDraftKey(sid) to null,
						chatEditMessageDraftKey(sid, messageId) to null,
						skillDraftKey() to null,
					),
				)
			}
		if (!queued) return false
		historyOverrides[sid] = HistoryOverride(retained, removedIds, removedPendingIdemKeys, replacementIdemKey)
		clearContextUsage()
		DataSyncService.INSTANCE?.nudgeWrites() ?: DataSyncService.start(appContext)
		notifyChanged()
		return true
	}

	override suspend fun draft(): String = db.loadDraft(draftKey()).orEmpty()

	override suspend fun updateDraft(value: String): Boolean =
		updateComposerDraft(value, draftImages(), selectedSkillId(), draftExternalContexts())

	override suspend fun draftImages(): List<ChatPart.Image> = decodeImageDraft(db.loadDraft(imageDraftKey()))

	override suspend fun updateDraftImages(images: List<ChatPart.Image>): Boolean =
		updateComposerDraft(draft(), images, selectedSkillId(), draftExternalContexts())

	override suspend fun draftExternalContexts(): List<ChatPart.ExternalContext> =
		decodeExternalContextDraft(db.loadDraft(externalContextDraftKey()))

	override suspend fun updateDraftExternalContexts(contexts: List<ChatPart.ExternalContext>): Boolean =
		updateComposerDraft(draft(), draftImages(), selectedSkillId(), contexts)

	override suspend fun updateComposerDraft(
		text: String,
		images: List<ChatPart.Image>,
		skillId: String?,
		externalContexts: List<ChatPart.ExternalContext>,
		relatedDraftUpdates: Map<String, String?>,
	): Boolean = updateComposerDraftResult(text, images, skillId, externalContexts, relatedDraftUpdates).queued

	override suspend fun updateComposerDraftResult(
		text: String,
		images: List<ChatPart.Image>,
		skillId: String?,
		externalContexts: List<ChatPart.ExternalContext>,
		relatedDraftUpdates: Map<String, String?>,
	): ChatWriteResult =
		db.replaceDraftsResult(
			mapOf(
				draftKey() to text.takeIf(String::isNotEmpty),
				imageDraftKey() to images.takeIf { it.isNotEmpty() }?.let(::encodeImageDraft),
				externalContextDraftKey() to externalContexts.takeIf { it.isNotEmpty() }?.let(::encodeExternalContextDraft),
				skillDraftKey() to skillId?.takeIf(String::isNotBlank),
			) + relatedDraftUpdates,
		).toChatWriteResult()

	private fun draftKey(): String = "chat:${activeSessionId ?: "new"}"

	private fun imageDraftKey(): String = "chat-images:${activeSessionId ?: "new"}"

	private fun externalContextDraftKey(): String = "chat-contexts:${activeSessionId ?: "new"}"

	private fun skillDraftKey(): String = "chat-skill:${activeSessionId ?: "new"}"

	private fun composerDraftKeys(includeSkill: Boolean): Set<String> =
		buildSet {
			add(draftKey())
			add(imageDraftKey())
			add(externalContextDraftKey())
			if (includeSkill) add(skillDraftKey())
		}

	/** Wire-up to process-wide service events; returns a removal handle. */
	override fun attach(): () -> Unit {
		val removeInvalidated = DataSyncService.onChatSessionInvalidated {
			commitActiveChatSession(prefs, null)
			activeSessionId = null
			notifyChanged()
		}
		val removeAck = DataSyncService.onChatAck { ack ->
			val pendingTarget =
				synchronized(pending) { pending.firstOrNull { it.idemKey == ack.idemKey }?.sessionId }
					?: runCatching {
						db.outboxItem(ack.idemKey)?.payloadObject()?.get("sessionId")?.jsonPrimitive?.content
					}.getOrNull()
			// A delayed acknowledgement must not pull the user away from a chat they
			// selected meanwhile. Only a send that created the currently open new-chat
			// surface is allowed to select its newly assigned Core session.
			if (shouldSelectAcknowledgedSession(activeSessionId, pendingTarget)) {
				commitActiveChatSession(prefs, ack.sessionId)
				activeSessionId = ack.sessionId
			}
			acknowledgePendingChatMessage(pending, ack.idemKey, ack.userMessageId, ack.sessionId)
			ack.runId?.let { acknowledgedRunId ->
				synchronized(streamLock) {
					activeLiveRuns[ack.sessionId] = acknowledgedRunId
					finishedLiveRuns.remove(acknowledgedRunId)
				}
			}
			notifyChanged()
		}
		val removeChunk = DataSyncService.onStreamChunk { chunk ->
			if (isCompactionEvent(chunk.event)) {
				// Core has replaced the rows, but the mirror may still contain the old
				// transcript. Mark its overlays stale and retire them only after the new
				// canonical rows arrive, so visible content never has a sync-sized gap.
				synchronized(streamLock) {
					compactionInvalidatedStreams += streaming.keys.filter { it.sessionId == chunk.sessionId }
					compactionInvalidatedStreams += streamFinal.keys.filter { it.sessionId == chunk.sessionId }
				}
				prefs.edit().remove(contextUsageKey(chunk.sessionId)).apply()
				notifyChanged()
				return@onStreamChunk
			}
			chunk.runId?.let { observedRunId ->
				synchronized(streamLock) {
					activeLiveRuns[chunk.sessionId] = observedRunId
					finishedLiveRuns.remove(observedRunId)
				}
			}
			parseContextUsage(chunk.event)?.let { usage ->
				prefs.edit().putLong(contextUsageKey(chunk.sessionId), usage).apply()
				if (chunk.sessionId == activeSessionId) notifyChanged()
				return@onStreamChunk
			}
			val type = chunk.event["type"]?.jsonPrimitive?.content
			if (type !in setOf("text", "tool_call", "tool_result", "image", "audio")) return@onStreamChunk
			val key = chunk.streamKey()
			var changed = false
			synchronized(streamLock) {
				val finalized = streamFinal[key]
				if (finalized != null) {
					changed = finalized.buffer.append(chunk.eventIndex, chunk.event)
					if (changed) {
						streamFinal[key] =
							finalized.copy(
								presentation = finalized.presentation.copy(content = finalized.buffer.content()),
							)
					}
				} else {
					changed =
						streaming
							.getOrPut(key) { BufferedChatStream(System.currentTimeMillis()) }
							.append(chunk.eventIndex, chunk.event)
				}
			}
			if (changed) notifyChanged()
		}
		val removeEnd = DataSyncService.onStreamEnd { end ->
			synchronized(streamLock) {
				end.runId?.let { finishedRunId ->
					finishedLiveRuns += finishedRunId
					if (activeLiveRuns[end.sessionId] == finishedRunId) activeLiveRuns.remove(end.sessionId)
				}
				val finished = streaming.entries.filter { it.key.belongsTo(end) }.map { it.key to it.value }
				for ((key, buffer) in finished) {
					streaming.remove(key)
					val content = buffer.content()
					if (content.isNotEmpty()) {
						streamFinal[key] =
							FinalizedChatStream(
								buffer,
								ChatStreamPresentation(
									key.runId,
									key.assistantMessageId,
									content,
									System.currentTimeMillis(),
									live = false,
								),
							)
					}
				}
			}
			// The final assistant message lands via the engine's nudge; the
			// stream-finalized text covers the in-place-update gap until then.
			notifyChanged()
		}
		activeSessionId?.let { DataSyncService.INSTANCE?.resumeChatSession(it, force = true) }
		return {
			removeInvalidated()
			removeAck()
			removeChunk()
			removeEnd()
		}
	}

	override fun close() {
		db.close()
	}

	companion object {
		private const val EDIT_HISTORY_FAILED = "Could not update the earlier chat history"
		private const val KEY_TEMPERATURE = "temperature_v1"
	}

	private fun contextUsageKey(sessionId: String): String = "context_usage:$sessionId"
}

private fun MirrorWriteResult.toChatWriteResult(): ChatWriteResult {
	if (committed) return ChatWriteResult.SUCCESS
	val chatFailure =
		when (failure) {
			MirrorWriteFailure.BUSY -> ChatWriteFailure.DATABASE_BUSY
			MirrorWriteFailure.STORAGE_FULL -> ChatWriteFailure.STORAGE_FULL
			MirrorWriteFailure.DISK_IO -> ChatWriteFailure.DISK_IO
			MirrorWriteFailure.REJECTED -> ChatWriteFailure.REJECTED
			MirrorWriteFailure.UNKNOWN, null -> ChatWriteFailure.UNKNOWN
		}
	return ChatWriteResult(queued = false, failure = chatFailure)
}

internal const val CHAT_PREFERENCES_NAME = "chat"
internal const val CHAT_ACTIVE_SESSION_KEY = "active_session"

internal fun commitActiveChatSession(preferences: SharedPreferences, sessionId: String?): Boolean =
	if (sessionId == null) preferences.edit().remove(CHAT_ACTIVE_SESSION_KEY).commit()
	else preferences.edit().putString(CHAT_ACTIVE_SESSION_KEY, sessionId).commit()

internal fun shouldSelectAcknowledgedSession(currentSessionId: String?, requestedSessionId: String?): Boolean =
	currentSessionId == null && requestedSessionId == null

private data class HistoryOverride(
	val retained: List<ChatMsg>,
	val removedIds: Set<String>,
	val removedPendingIdemKeys: Set<String>,
	val idemKey: String,
)

private data class QueuedHistoryReplacement(
	val retainedIds: Set<String>,
	val outboxId: Long,
)

private data class ChatStreamKey(
	val sessionId: String,
	val runId: String?,
	val assistantMessageId: Long?,
)

internal class BufferedChatStream(
	val startedAt: Long,
) {
	private val legacyEvents = mutableListOf<JsonObject>()
	private val indexedEvents = sortedMapOf<Long, JsonObject>()

	/** Insert replayed chunks by their stable Core position and ignore duplicates. */
	fun append(
		eventIndex: Long?,
		event: JsonObject,
	): Boolean {
		if (eventIndex == null) {
			legacyEvents += event
			return true
		}
		if (indexedEvents.containsKey(eventIndex)) return false
		indexedEvents[eventIndex] = event
		return true
	}

	fun append(
		eventIndex: Long?,
		text: String,
	): Boolean =
		append(eventIndex, buildJsonObject { put("type", "text"); put("text", text) })

	fun content(): String {
		val events = if (indexedEvents.isEmpty()) legacyEvents else indexedEvents.values
		if (events.all { it["type"]?.jsonPrimitive?.content == "text" }) {
			return events.joinToString(separator = "") { it["text"]?.jsonPrimitive?.content.orEmpty() }
		}
		val parts = ArrayList<JsonObject>()
		for (event in events) {
			when (event["type"]?.jsonPrimitive?.content) {
				"text" -> {
					val text = event["text"]?.jsonPrimitive?.content.orEmpty()
					if (text.isEmpty()) continue
					val previous = parts.lastOrNull()
					if (previous?.get("type")?.jsonPrimitive?.content == "text") {
						parts[parts.lastIndex] =
							buildJsonObject {
								put("type", "text")
								put("text", previous["text"]?.jsonPrimitive?.content.orEmpty() + text)
							}
					} else {
						parts += buildJsonObject { put("type", "text"); put("text", text) }
					}
				}

				"tool_call", "tool_result", "image", "audio" -> parts += event
			}
		}
		return buildJsonObject {
			put("version", 2)
			put("parts", buildJsonArray { parts.forEach(::add) })
		}.toString()
	}
}

private data class FinalizedChatStream(
	val buffer: BufferedChatStream,
	val presentation: ChatStreamPresentation,
)

internal data class ChatStreamPresentation(
	val runId: String?,
	val assistantMessageId: Long?,
	val content: String,
	val occurredAt: Long,
	val live: Boolean,
)

private fun ChatStreamChunk.streamKey(): ChatStreamKey = ChatStreamKey(sessionId, runId, assistantMessageId)

private fun ChatStreamKey.belongsTo(end: ChatStreamEnd): Boolean =
	sessionId == end.sessionId && (end.runId == null || runId == end.runId)

internal fun mergeChatStreams(
	messages: List<ChatMsg>,
	streams: List<ChatStreamPresentation>,
): List<ChatMsg> {
	val merged = messages.toMutableList()
	val orderedStreams =
		streams.sortedWith(
			compareBy<ChatStreamPresentation> { it.assistantMessageId ?: Long.MAX_VALUE }
				.thenBy { it.occurredAt },
		)
	for (stream in orderedStreams) {
		val rendered = DisplayContent.render(stream.content)
		val targetIndex = streamTargetIndex(merged, stream.assistantMessageId)
		if (targetIndex >= 0) {
			merged[targetIndex] =
				merged[targetIndex].copy(
					content = rendered.text,
					parts = rendered.parts,
					rawContent = stream.content,
					live = stream.live,
				)
		} else {
			merged +=
				ChatMsg(
					id = "__stream__:${stream.runId ?: "legacy"}:${stream.assistantMessageId ?: stream.occurredAt}",
					role = "assistant",
					content = rendered.text,
					createdAt = stream.occurredAt,
					parts = rendered.parts,
					rawContent = stream.content,
					orderId = stream.assistantMessageId,
					live = stream.live,
				)
		}
	}
	return orderChatMessages(merged)
}

internal fun chatStreamMatchesMirror(
	messages: List<ChatMsg>,
	stream: ChatStreamPresentation,
): Boolean {
	val index = streamTargetIndex(messages, stream.assistantMessageId)
	if (index < 0) return false
	val target = messages[index]
	if (target.live || target.id.startsWith("__stream__:")) return false
	val rendered = DisplayContent.render(stream.content)
	return target.content == rendered.text && target.parts == rendered.parts
}

private fun streamTargetIndex(
	messages: List<ChatMsg>,
	assistantMessageId: Long?,
): Int =
	if (assistantMessageId != null) {
		messages.indexOfFirst { it.role == "assistant" && it.orderId == assistantMessageId }
	} else {
		messages.indexOfLast { it.role == "assistant" && !it.id.startsWith("__stream__:") }
	}

internal fun keepHistoryOverride(
	mirroredIds: Set<String>,
	removedIds: Set<String>,
	failed: Boolean,
): Boolean = !failed && removedIds.any(mirroredIds::contains)

internal fun replacementPayload(
	sessionId: String,
	messages: List<ChatMsg>,
	removedIds: Set<String> = emptySet(),
): JsonObject =
	buildJsonObject {
		put("sessionId", sessionId)
		put(LOCAL_SESSION_RETAINED_IDS, buildJsonArray { messages.forEach { message -> add(JsonPrimitive(message.id)) } })
		put(LOCAL_SESSION_REMOVED_IDS, buildJsonArray { removedIds.sorted().forEach { add(JsonPrimitive(it)) } })
		put(
			"messages",
			buildJsonArray {
				messages.forEach { message ->
					add(buildJsonObject {
						put("role", message.role)
						put("content", message.rawContent)
					})
				}
			},
		)
	}

internal fun parseChatSession(payload: String): ChatSession? =
	runCatching {
		val row = Json.parseToJsonElement(payload).jsonObject
		ChatSession(
			id = row["id"]?.jsonPrimitive?.content ?: return null,
			name = row["name"]?.jsonPrimitive?.content ?: "Session",
			updatedAt = row["updated_at"]?.jsonPrimitive?.content?.toLongOrNull() ?: 0L,
			archived = row["archived_at"]?.let { it !is JsonNull } == true,
			isPrivate = row["private"]?.jsonPrimitive?.content?.toBooleanStrictOrNull() == true,
			ttsEnabled = row["tts_enabled"]?.jsonPrimitive?.content?.toBooleanStrictOrNull() == true,
			listeningMode = row["listening_mode"]?.jsonPrimitive?.content?.takeIf { it in setOf("disabled", "wake", "always-on") } ?: "disabled",
			locked = row["locked"]?.jsonPrimitive?.content?.toBooleanStrictOrNull() == true,
		)
	}.getOrNull()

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

					"tool_call", "tool_result" -> if (partIndex !in matchedToolIndices) structuredTool(po)?.let(rich::add)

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

internal val CHAT_MESSAGE_ORDER: Comparator<ChatMsg> =
	compareBy<ChatMsg> { it.orderId ?: Long.MAX_VALUE }
		.thenBy { it.createdAt }
		.thenBy { it.id }

/**
 * Core message ids are the transcript clock. A just-sent optimistic row is the
 * one exception: it has no Core id until chat.ack arrives, while the reply can
 * already be streaming with its assistant id. Insert those provisional rows
 * by their local send time without weakening canonical id order for persisted
 * history.
 */
internal fun orderChatMessages(messages: List<ChatMsg>): List<ChatMsg> {
	val canonical = messages.filter { it.orderId != null }.sortedWith(CHAT_MESSAGE_ORDER).toMutableList()
	val provisional =
		messages
			.filter { it.orderId == null }
			.sortedWith(compareBy<ChatMsg> { it.createdAt }.thenBy { it.id })
	for (message in provisional) {
		val index =
			if (message.pending && message.orderAnchorKnown) {
				canonical.indexOfFirst { candidate ->
					candidate.orderId?.let { orderId -> message.orderAfterId == null || orderId > message.orderAfterId } == true
				}
			} else {
				canonical.indexOfFirst { candidate -> candidate.createdAt > message.createdAt }
			}
		if (index < 0) canonical += message else canonical.add(index, message)
	}
	return canonical
}

internal fun contextSummaryMessages(rows: Map<String, String>, sessionId: String): List<ChatMsg> =
	rows.values.mapNotNull { payload ->
		val row = runCatching { Json.parseToJsonElement(payload).jsonObject }.getOrNull() ?: return@mapNotNull null
		if (row["session_id"]?.jsonPrimitive?.content != sessionId) return@mapNotNull null
		val summaryId = row["summary_message_id"]?.jsonPrimitive?.content?.toLongOrNull() ?: return@mapNotNull null
		val coveredThrough = row["covered_through_message_id"]?.jsonPrimitive?.content?.toLongOrNull() ?: return@mapNotNull null
		val sourceCount = row["source_message_count"]?.jsonPrimitive?.content?.toIntOrNull() ?: return@mapNotNull null
		val hierarchyLevel = row["hierarchy_level"]?.jsonPrimitive?.content?.toIntOrNull() ?: 0
		ChatMsg(
			id = "context-summary-$summaryId",
			role = "context_summary",
			content = "",
			createdAt = row["created_at"]?.jsonPrimitive?.content?.toLongOrNull() ?: 0L,
			orderId = coveredThrough,
			contextSummary = ChatContextSummary(summaryId, sourceCount, coveredThrough, hierarchyLevel),
		)
	}

private fun MutableList<ChatMsg>.replaceWithOrderedMessages() {
	val ordered = orderChatMessages(this)
	clear()
	addAll(ordered)
}

fun encodedChatContent(
	text: String,
	images: List<ChatPart.Image>,
	externalContexts: List<ChatPart.ExternalContext> = emptyList(),
): String {
	val cleanText = text.trim()
	if (images.isEmpty() && externalContexts.isEmpty()) return cleanText
	return buildJsonObject {
		put("version", if (externalContexts.isEmpty()) 1 else 3)
		put(
			"parts",
			buildJsonArray {
				if (cleanText.isNotEmpty()) add(buildJsonObject { put("type", "text"); put("text", cleanText) })
				images.forEach { image -> add(image.toJson()) }
				externalContexts.forEach { context -> add(context.toJson()) }
			},
		)
	}.toString()
}

internal fun queueChatMessage(
	content: String,
	sessionId: String?,
	temperature: Double,
	skillId: String?,
	idemKey: String = "chat-${UUID.randomUUID()}",
	sendLive: ((String, String?, Double, String?, String) -> Boolean)?,
	enqueueOffline: (JsonObject, String) -> Boolean,
	wake: () -> Unit,
	localCreatedAt: Long = System.currentTimeMillis(),
	localOrderAfterId: Long? = null,
): Boolean {
	if (sendLive != null) return sendLive(content, sessionId, temperature, skillId, idemKey)
	val queued =
		enqueueOffline(
			buildJsonObject {
				put("content", content)
				sessionId?.let { put("sessionId", it) }
				put("temperature", temperature)
				skillId?.takeIf(String::isNotBlank)?.let { put("skillId", it) }
				put(CHAT_LOCAL_CREATED_AT, localCreatedAt)
				localOrderAfterId?.let { put(CHAT_LOCAL_ORDER_AFTER_ID, it) }
			},
			idemKey,
		)
	if (queued) wake()
	return queued
}

/**
 * Publish the optimistic row before dispatching its durable write. The write
 * acknowledgement can arrive on another coroutine immediately, so staging it
 * afterward leaves no row to receive the canonical Core id.
 */
internal fun stagePendingChatMessage(
	pending: MutableList<ChatMsg>,
	message: ChatMsg,
	dispatch: () -> Boolean,
): Boolean {
	synchronized(pending) { pending += message }
	return try {
		dispatch().also { queued ->
			if (!queued) synchronized(pending) { pending.removeAll { it.idemKey == message.idemKey } }
		}
	} catch (error: Throwable) {
		synchronized(pending) { pending.removeAll { it.idemKey == message.idemKey } }
		throw error
	}
}

internal fun acknowledgePendingChatMessage(
	pending: MutableList<ChatMsg>,
	idemKey: String,
	userMessageId: Long?,
	sessionId: String? = null,
) {
	if (userMessageId == null) return
	synchronized(pending) {
		val index = pending.indexOfFirst { it.idemKey == idemKey }
		if (index >= 0) pending[index] = pending[index].copy(orderId = userMessageId, sessionId = sessionId)
	}
}

internal fun shouldDisplayPendingMessage(
	message: ChatMsg,
	activeSessionId: String?,
	mirroredOrderIds: Set<Long>,
): Boolean = message.sessionId == activeSessionId && (message.orderId == null || message.orderId !in mirroredOrderIds)

internal fun isUnacknowledgedChatSend(
	message: ChatMsg,
	sessionId: String?,
): Boolean =
	message.sessionId == sessionId &&
		message.orderId == null &&
		message.delivery != ChatDelivery.FAILED &&
		message.idemKey?.startsWith("chat-") == true

internal fun shouldRetireCompactedStream(
	assistantMessageId: Long?,
	mirroredOrderIds: Set<Long>,
): Boolean = assistantMessageId != null && assistantMessageId !in mirroredOrderIds

const val DEFAULT_CHAT_TEMPERATURE = 0.7

fun chatEditActiveDraftKey(sessionId: String): String = "chat:edit-active:$sessionId"

fun chatEditMessageDraftKey(
	sessionId: String,
	messageId: String,
): String = "chat:edit-draft:$sessionId:$messageId"

internal fun normalizeChatTemperature(value: Double?): Double =
	value?.takeIf { it.isFinite() && it in 0.0..2.0 } ?: DEFAULT_CHAT_TEMPERATURE

internal fun parseContextUsage(event: JsonObject): Long? {
	if ((event["type"] as? JsonPrimitive)?.content != "context") return null
	val usage = event["usage"] as? JsonObject ?: return null
	return (usage["totalTokens"] as? JsonPrimitive)?.content?.toLongOrNull()?.takeIf { it >= 0 }
}

internal fun isCompactionEvent(event: JsonObject): Boolean =
	(event["type"] as? JsonPrimitive)?.content in setOf("compact", "compaction_committed")

fun imageFromUpload(value: JsonObject): ChatPart.Image? {
	val id =
		((value["id"] ?: value["assetId"]) as? JsonPrimitive)
			?.content
			?.takeIf(String::isNotBlank)
			?: return null
	val filename = (value["filename"] as? JsonPrimitive)?.content?.takeIf(String::isNotBlank) ?: return null
	val mimeType = (value["mimeType"] as? JsonPrimitive)?.content?.takeIf { it.startsWith("image/") } ?: return null
	return ChatPart.Image(
		assetId = id,
		filename = filename,
		mimeType = mimeType,
		alt = (value["alt"] as? JsonPrimitive)?.content?.takeIf(String::isNotBlank) ?: filename,
		width = (value["width"] as? JsonPrimitive)?.content?.toIntOrNull()?.takeIf { it > 0 },
		height = (value["height"] as? JsonPrimitive)?.content?.toIntOrNull()?.takeIf { it > 0 },
		sizeBytes = (value["sizeBytes"] as? JsonPrimitive)?.content?.toLongOrNull()?.takeIf { it >= 0 },
	)
}

internal fun encodeImageDraft(images: List<ChatPart.Image>): String =
	buildJsonArray { images.forEach { add(it.toJson()) } }.toString()

internal fun decodeImageDraft(value: String?): List<ChatPart.Image> =
	runCatching {
		(Json.parseToJsonElement(value ?: return emptyList()) as JsonArray).mapNotNull { element ->
			imageFromUpload(element.jsonObject)
		}
	}.getOrDefault(emptyList())

fun encodeExternalContextDraft(contexts: List<ChatPart.ExternalContext>): String =
	buildJsonArray { contexts.forEach { add(it.toJson()) } }.toString()

fun decodeExternalContextDraft(value: String?): List<ChatPart.ExternalContext> =
	runCatching {
		(Json.parseToJsonElement(value ?: return emptyList()) as JsonArray).mapNotNull { element ->
			val row = element.jsonObject
			if (row["type"]?.jsonPrimitive?.content != "external_context") return@mapNotNull null
			val source = row["source"]?.jsonPrimitive?.content?.takeIf(String::isNotBlank) ?: return@mapNotNull null
			val label = row["label"]?.jsonPrimitive?.content?.takeIf(String::isNotBlank) ?: return@mapNotNull null
			ChatPart.ExternalContext(
				source = source,
				label = label,
				packageName = row["packageName"]?.jsonPrimitive?.content?.takeIf(String::isNotBlank),
				uri = row["uri"]?.jsonPrimitive?.content?.takeIf(String::isNotBlank),
				text = row["text"]?.jsonPrimitive?.content.orEmpty(),
				capturedAt = row["capturedAt"]?.jsonPrimitive?.content?.toLongOrNull()?.takeIf { it >= 0 } ?: return@mapNotNull null,
				mimeType = row["mimeType"]?.jsonPrimitive?.content?.takeIf(String::isNotBlank),
				sizeBytes = row["sizeBytes"]?.jsonPrimitive?.content?.toLongOrNull()?.takeIf { it >= 0 },
			)
		}
	}.getOrDefault(emptyList())

private fun ChatPart.Image.toJson(): JsonObject =
	buildJsonObject {
		put("type", "image")
		put("assetId", assetId)
		put("filename", filename)
		put("mimeType", mimeType)
		alt?.let { put("alt", it) }
		width?.let { put("width", it) }
		height?.let { put("height", it) }
		sizeBytes?.let { put("sizeBytes", it) }
		put("source", "upload")
	}

private fun ChatPart.ExternalContext.toJson(): JsonObject =
	buildJsonObject {
		put("type", "external_context")
		put("source", source)
		put("label", label)
		packageName?.let { put("packageName", it) }
		uri?.let { put("uri", it) }
		mimeType?.let { put("mimeType", it) }
		sizeBytes?.let { put("sizeBytes", it) }
		put("text", text)
		put("capturedAt", capturedAt)
		put("untrusted", true)
	}
