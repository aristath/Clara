package clara.app.system.chat

import android.content.Context
import android.content.SharedPreferences
import clara.app.system.service.DataSyncService
import clara.app.system.sync.MirrorDb
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.util.Collections

/** One chat message for display. [pending] = optimistic (not yet mirrored). */
data class ChatMsg(
	val id: String,
	val role: String,
	val content: String,
	val createdAt: Long,
	val pending: Boolean = false,
)

data class ChatSession(
	val id: String,
	val name: String,
	val updatedAt: Long,
)

/**
 * The UI-facing view over the local mirror: sessions, messages, optimistic
 * user sends, and the live stream buffer. All reads are local — the network
 * is driven by the sync engine, never the UI.
 */
class ChatModel(
	context: Context,
) {
	private val db = MirrorDb(context)
	private val prefs: SharedPreferences = context.getSharedPreferences("chat", Context.MODE_PRIVATE)
	private val json = Json { ignoreUnknownKeys = true }

	@Volatile
	var activeSessionId: String? = prefs.getString(KEY_SESSION, null)
		private set

	/** Optimistic user messages not yet in the mirror. */
	private val pending = Collections.synchronizedList(mutableListOf<ChatMsg>())

	/** Live stream text per session (cleared on stream.end). */
	private val streaming = Collections.synchronizedMap(mutableMapOf<String, StringBuilder>())

	private val onChangeListeners = Collections.synchronizedList(mutableListOf<() -> Unit>())

	fun onChange(block: () -> Unit) {
		onChangeListeners += block
	}

	fun notifyChanged() {
		for (l in onChangeListeners) runCatching { l() }
	}

	fun setActiveSession(id: String?) {
		activeSessionId = id
		prefs.edit().putString(KEY_SESSION, id).apply()
		notifyChanged()
	}

	fun newChat() = setActiveSession(null)

	fun sessions(): List<ChatSession> {
		val out = ArrayList<ChatSession>()
		for ((_, payload) in db.rows("sessions")) {
			try {
				val o = json.parseToJsonElement(payload).jsonObject
				val id = o["id"]?.jsonPrimitive?.content ?: continue
				if (o["archived_at"] != null) continue
				out +=
					ChatSession(
						id = id,
						name = o["name"]?.jsonPrimitive?.content ?: "Session",
						updatedAt = o["updated_at"]?.jsonPrimitive?.content?.toLongOrNull() ?: 0L,
					)
			} catch (_: Exception) {
			}
		}
		return out.sortedByDescending { it.updatedAt }
	}

	/**
	 * Messages for the active session: mirror rows (oldest → newest) +
	 * optimistic pending sends + the live stream buffer. A pending send drops
	 * out once a mirrored user row with the same content appears.
	 */
	fun messages(): List<ChatMsg> {
		val sid = activeSessionId
		val out = ArrayList<ChatMsg>()
		val rows = db.rows("messages")
		val mirroredUserContents = mutableSetOf<String>()
		for ((_, payload) in rows) {
			try {
				val o = json.parseToJsonElement(payload).jsonObject
				if (o["session_id"]?.jsonPrimitive?.content != sid) continue
				val content = o["content"]?.jsonPrimitive?.content ?: ""
				val role = o["role"]?.jsonPrimitive?.content ?: "user"
				if (role == "user") mirroredUserContents += content
				out +=
					ChatMsg(
						id = o["id"]?.jsonPrimitive?.content ?: "",
						role = role,
						content = content,
						createdAt = o["created_at"]?.jsonPrimitive?.content?.toLongOrNull() ?: 0L,
					)
			} catch (_: Exception) {
			}
		}
		out.sortBy { it.createdAt }
		// Optimistic sends still absent from the mirror.
		val kept = ArrayList<ChatMsg>()
		synchronized(pending) {
			for (p in pending) {
				if (p.content in mirroredUserContents) continue
				kept += p
			}
			pending.clear()
			pending += kept
		}
		out += kept
		out.sortBy { it.createdAt }
		// Live stream bubble.
		val live = sid?.let { sb -> streaming[sb] }
		if (live != null && live.isNotEmpty()) {
			out += ChatMsg(id = "__stream__", role = "assistant", content = live.toString(), createdAt = Long.MAX_VALUE)
		}
		return out
	}

	fun send(text: String) {
		val trimmed = text.trim()
		if (trimmed.isEmpty()) return
		val service = DataSyncService.INSTANCE ?: return
		if (!service.sendChat(trimmed, activeSessionId)) return
		pending += ChatMsg(id = "p-${System.currentTimeMillis()}", role = "user", content = trimmed, createdAt = System.currentTimeMillis())
		notifyChanged()
	}

	/** Wire-up: register with the service's chat events (idempotent). */
	fun attach() {
		val service = DataSyncService.INSTANCE ?: return
		service.onChatAck { sid ->
			activeSessionId = sid
			prefs.edit().putString(KEY_SESSION, sid).apply()
			notifyChanged()
		}
		service.onStreamChunk { sessionId, event ->
			if (sessionId != activeSessionId) return@onStreamChunk
			val type = event["type"]?.jsonPrimitive?.content
			if (type != "text") return@onStreamChunk
			val text = event["text"]?.jsonPrimitive?.content ?: return@onStreamChunk
			synchronized(streaming) {
				streaming.getOrPut(sessionId) { StringBuilder() }.append(text)
			}
			notifyChanged()
		}
		service.onStreamEnd { sessionId ->
			synchronized(streaming) {
				streaming.remove(sessionId)
			}
			// The final assistant message lands via the engine's nudge; the
			// next messages() read will show it.
			notifyChanged()
		}
	}

	companion object {
		private const val KEY_SESSION = "active_session"
	}
}
