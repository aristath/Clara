package clara.app.ui.invocation

import android.content.ClipData
import android.content.Intent
import android.net.Uri
import clara.app.system.chat.ChatPart
import clara.app.ui.navigation.AppDestination
import java.net.URI
import java.util.UUID

enum class AndroidInvocationKind {
	NEW_CHAT,
	QUICK_PROMPT,
	QUICK_TODO,
	AGENDA,
	STATUS,
	SHARE,
	PROCESS_TEXT,
}

data class AndroidInvocation(
	val id: String = UUID.randomUUID().toString(),
	val kind: AndroidInvocationKind,
	val destination: AppDestination,
	val externalContexts: List<ChatPart.ExternalContext> = emptyList(),
	val streams: List<String> = emptyList(),
	val mimeType: String? = null,
	val createNewChat: Boolean = false,
	val focusComposer: Boolean = false,
	val createTodo: Boolean = false,
	val todoTitle: String? = null,
	val todoDescription: String? = null,
	val rejectedStreamCount: Int = 0,
)

internal data class RawAndroidInvocation(
	val kind: AndroidInvocationKind,
	val text: List<String> = emptyList(),
	val subject: String? = null,
	val streams: List<String> = emptyList(),
	val mimeType: String? = null,
	val sourcePackage: String? = null,
	val capturedAt: Long,
)

object ClaraInvocationActions {
	const val NEW_CHAT = "clara.app.action.NEW_CHAT"
	const val QUICK_PROMPT = "clara.app.action.QUICK_PROMPT"
	const val QUICK_TODO = "clara.app.action.QUICK_TODO"
	const val AGENDA = "clara.app.action.AGENDA"
	const val STATUS = "clara.app.action.STATUS"
}

fun invocationFromIntent(
	intent: Intent?,
	sourcePackage: String? = null,
	capturedAt: Long = System.currentTimeMillis(),
): AndroidInvocation? {
	intent ?: return null
	val kind =
		when (intent.action) {
			ClaraInvocationActions.NEW_CHAT -> AndroidInvocationKind.NEW_CHAT
			ClaraInvocationActions.QUICK_PROMPT -> AndroidInvocationKind.QUICK_PROMPT
			ClaraInvocationActions.QUICK_TODO -> AndroidInvocationKind.QUICK_TODO
			ClaraInvocationActions.AGENDA -> AndroidInvocationKind.AGENDA
			ClaraInvocationActions.STATUS -> AndroidInvocationKind.STATUS
			Intent.ACTION_SEND, Intent.ACTION_SEND_MULTIPLE -> AndroidInvocationKind.SHARE
			Intent.ACTION_PROCESS_TEXT -> AndroidInvocationKind.PROCESS_TEXT
			else -> return null
		}
	val text = buildList {
		intent.getCharSequenceExtra(if (kind == AndroidInvocationKind.PROCESS_TEXT) Intent.EXTRA_PROCESS_TEXT else Intent.EXTRA_TEXT)
			?.toString()
			?.let(::add)
		clipText(intent.clipData, MAX_TEXT_ITEMS_TO_INSPECT).forEach(::add)
	}
	val streams = buildList {
		intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)?.toString()?.let(::add)
		intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
			?.asSequence()
			?.take(MAX_STREAMS_TO_INSPECT)
			?.mapTo(this) { it.toString() }
		clipUris(intent.clipData, MAX_STREAMS_TO_INSPECT).mapTo(this) { it.toString() }
	}
	return normalizeInvocation(
		RawAndroidInvocation(
			kind = kind,
			text = text,
			subject = intent.getStringExtra(Intent.EXTRA_SUBJECT) ?: intent.getStringExtra(Intent.EXTRA_TITLE),
			streams = streams,
			mimeType = intent.type,
			sourcePackage = sourcePackage,
			capturedAt = capturedAt,
		),
	)
}

internal fun normalizeInvocation(raw: RawAndroidInvocation): AndroidInvocation {
	val navigation = invocationNavigation(raw.kind)
	val cleanText =
		raw.text
			.asSequence()
			.take(MAX_TEXT_ITEMS_TO_INSPECT)
			.map(::cleanExternalText)
			.filter(String::isNotEmpty)
			.distinct()
			.joinToString("\n\n")
			.take(MAX_EXTERNAL_TEXT_CHARS)
	val subject = raw.subject?.let(::cleanExternalText)?.takeIf(String::isNotEmpty)?.take(MAX_SUBJECT_CHARS)
	val combined = listOfNotNull(subject, cleanText.takeIf(String::isNotEmpty)).distinct().joinToString("\n\n")
	val inspectedStreams = raw.streams.take(MAX_STREAMS_TO_INSPECT)
	val validStreams =
		inspectedStreams
			.asSequence()
			.map(String::trim)
			.filter { it.startsWith("content://") }
			.distinct()
			.take(MAX_SHARED_STREAMS)
			.toList()
	val uniqueSuppliedStreams = inspectedStreams.map(String::trim).filter(String::isNotEmpty).distinct()
	val rejected =
		(uniqueSuppliedStreams.size - validStreams.size + (raw.streams.size - inspectedStreams.size)).coerceAtLeast(0)
	val context =
		combined.takeIf(String::isNotEmpty)?.let { text ->
			ChatPart.ExternalContext(
				source = if (raw.kind == AndroidInvocationKind.PROCESS_TEXT) "android_process_text" else "android_share",
				label = subject ?: if (raw.kind == AndroidInvocationKind.PROCESS_TEXT) "Selected text" else "Shared text",
				packageName = raw.sourcePackage?.takeIf(SAFE_PACKAGE::matches),
				uri = sharedTextUri(cleanText),
				text = text,
				capturedAt = raw.capturedAt.coerceAtLeast(0),
			)
		}
	val todoContent = if (raw.kind == AndroidInvocationKind.QUICK_TODO) sharedTodoContent(subject, cleanText) else null
	return AndroidInvocation(
		kind = raw.kind,
		destination = navigation.destination,
		externalContexts = listOfNotNull(context),
		streams = validStreams,
		mimeType = raw.mimeType?.take(MAX_MIME_TYPE_CHARS)?.trim()?.lowercase()?.takeIf(MIME_TYPE::matches),
		createNewChat = navigation.createNewChat,
		focusComposer = navigation.focusComposer,
		createTodo = navigation.createTodo,
		todoTitle = todoContent?.first,
		todoDescription = todoContent?.second,
		rejectedStreamCount = rejected,
	)
}

private fun sharedTodoContent(subject: String?, text: String): Pair<String, String>? {
	if (!subject.isNullOrBlank()) return subject.take(MAX_TODO_TITLE_CHARS) to text
	val lines = text.lines().map(String::trim).filter(String::isNotEmpty)
	val title = lines.firstOrNull()?.take(MAX_TODO_TITLE_CHARS) ?: return null
	return title to lines.drop(1).joinToString("\n").take(MAX_EXTERNAL_TEXT_CHARS)
}

private data class InvocationNavigation(
	val destination: AppDestination,
	val createNewChat: Boolean = false,
	val focusComposer: Boolean = false,
	val createTodo: Boolean = false,
)

private fun invocationNavigation(kind: AndroidInvocationKind): InvocationNavigation =
	when (kind) {
		AndroidInvocationKind.NEW_CHAT -> InvocationNavigation(AppDestination.CHAT, createNewChat = true)
		AndroidInvocationKind.QUICK_PROMPT,
		AndroidInvocationKind.SHARE,
		AndroidInvocationKind.PROCESS_TEXT,
		-> InvocationNavigation(AppDestination.CHAT, createNewChat = true, focusComposer = true)
		AndroidInvocationKind.QUICK_TODO -> InvocationNavigation(AppDestination.TODOS, createTodo = true)
		AndroidInvocationKind.AGENDA -> InvocationNavigation(AppDestination.CALENDAR)
		AndroidInvocationKind.STATUS -> InvocationNavigation(AppDestination.CONNECT)
	}

private fun cleanExternalText(value: String): String =
	value
		.take(MAX_EXTERNAL_TEXT_INPUT_CHARS)
		.replace(Regex("[\\u0000-\\u0008\\u000E-\\u001F\\u007F]"), "")
		.replace(Regex("[\\t\\x0B\\f\\r ]+"), " ")
		.replace(Regex("\\n{3,}"), "\n\n")
		.trim()

private fun sharedTextUri(text: String): String? {
	if (text.isEmpty() || text.any(Char::isWhitespace)) return null
	val uri = runCatching { URI(text) }.getOrNull() ?: return null
	return uri.toString().takeIf { uri.scheme in setOf("http", "https", "geo") }
}

private fun clipText(
	clip: ClipData?,
	limit: Int,
): List<String> =
	if (clip == null) emptyList()
	else (0 until minOf(clip.itemCount, limit)).mapNotNull { index -> clip.getItemAt(index).text?.toString() }

private fun clipUris(
	clip: ClipData?,
	limit: Int,
): List<Uri> =
	if (clip == null) emptyList()
	else (0 until minOf(clip.itemCount, limit)).mapNotNull { index -> clip.getItemAt(index).uri }

private const val MAX_EXTERNAL_TEXT_CHARS = 24_000
private const val MAX_EXTERNAL_TEXT_INPUT_CHARS = MAX_EXTERNAL_TEXT_CHARS * 2
private const val MAX_SUBJECT_CHARS = 240
private const val MAX_SHARED_STREAMS = 16
private const val MAX_TEXT_ITEMS_TO_INSPECT = 64
private const val MAX_STREAMS_TO_INSPECT = 64
private const val MAX_MIME_TYPE_CHARS = 256
private const val MAX_TODO_TITLE_CHARS = 240
private val SAFE_PACKAGE = Regex("^[A-Za-z][A-Za-z0-9_]*(?:\\.[A-Za-z0-9_]+)+$")
private val MIME_TYPE = Regex("^[a-z0-9][a-z0-9!#$&^_.+-]*/[a-z0-9][a-z0-9!#$&^_.+-]*(?:;[a-z0-9=._ -]+)?$")
