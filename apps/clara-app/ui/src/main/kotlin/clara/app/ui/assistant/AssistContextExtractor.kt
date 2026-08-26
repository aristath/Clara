package clara.app.ui.assistant

import android.app.assist.AssistContent
import android.app.assist.AssistStructure
import android.content.Context
import android.text.InputType
import android.view.View
import clara.app.system.chat.ChatPart

internal object AssistContextExtractor {
	private const val MAX_NODES = 1_000
	private const val MAX_TEXT_CHARS = 24_000
	private const val MAX_WINDOWS = 32
	private const val MAX_CHILDREN_PER_NODE = 1_000
	private const val MAX_LABEL_CHARS = 160
	private const val MAX_PACKAGE_CHARS = 255
	private const val MAX_URI_CHARS = 2_048

	fun extract(
		context: Context,
		structure: AssistStructure?,
		content: AssistContent?,
		capturedAt: Long = System.currentTimeMillis(),
	): ChatPart.ExternalContext? {
		val component = structure?.activityComponent ?: content?.intent?.component
		val packageName = cleanMetadata(component?.packageName, MAX_PACKAGE_CHARS)
		val label =
			packageName
				?.let { name ->
					runCatching {
						val info = context.packageManager.getApplicationInfo(name, 0)
						context.packageManager.getApplicationLabel(info).toString()
					}.getOrNull()
				}
				?.let { cleanMetadata(it, MAX_LABEL_CHARS) }
				?: cleanMetadata(component?.shortClassName?.substringAfterLast('.'), MAX_LABEL_CHARS)
				?: "Current screen"
		val uri =
			cleanMetadata(
				content?.webUri?.toString() ?: content?.sessionTransferUri?.toString() ?: content?.intent?.dataString,
				MAX_URI_CHARS,
			)
		val roots =
			if (structure == null) {
				emptyList()
			} else {
				(0 until minOf(structure.windowNodeCount, MAX_WINDOWS)).map { index ->
					AndroidAssistNode(structure.getWindowNodeAt(index).rootViewNode, MAX_CHILDREN_PER_NODE)
				}
			}
		val text =
			mergeContextText(
				collectVisibleText(roots),
				content?.structuredData,
				content?.clipData?.let { clip ->
					(0 until clip.itemCount).mapNotNull { index -> clip.getItemAt(index).text?.toString() }
				}.orEmpty(),
			)
		if (packageName == null && uri == null && text.isEmpty()) return null
		return ChatPart.ExternalContext(
			source = "android_assist",
			label = label,
			packageName = packageName,
			uri = uri,
			text = text,
			capturedAt = capturedAt,
		)
	}

	internal fun collectVisibleText(roots: List<AssistNode>): String {
		val values = LinkedHashSet<String>()
		val stack = ArrayDeque<AssistNode>()
		roots.asReversed().forEach(stack::addLast)
		var visited = 0
		var length = 0
		while (stack.isNotEmpty() && visited < MAX_NODES && length < MAX_TEXT_CHARS) {
			val node = stack.removeLast()
			visited += 1
			if (node.assistBlocked || node.visibility != View.VISIBLE || node.alpha <= 0f || node.passwordLike) continue

			val candidate = sequenceOf(node.text, node.contentDescription, node.hint).mapNotNull(::cleanText).firstOrNull()
			if (candidate != null && candidate !in values) {
				val remaining = MAX_TEXT_CHARS - length
				if (remaining > 0) {
					val accepted = candidate.take(remaining)
					values += accepted
					length += accepted.length + 1
				}
			}
			val room = (MAX_NODES - visited - stack.size).coerceAtLeast(0)
			if (room > 0) {
				val children = node.children
				for (index in minOf(children.size, room) - 1 downTo 0) stack.addLast(children[index])
			}
		}
		return values.joinToString("\n")
	}

	internal fun mergeContextText(
		visibleText: String,
		structuredData: String?,
		clipText: List<String>,
	): String {
		val values = LinkedHashSet<String>()
		sequenceOf(visibleText, structuredData).plus(clipText.asSequence()).mapNotNull(::cleanText).forEach(values::add)
		return values.joinToString("\n").take(MAX_TEXT_CHARS)
	}

	private fun cleanText(value: CharSequence?): String? =
		value
			?.toString()
			?.replace(Regex("[\\t\\x0B\\f\\r ]+"), " ")
			?.replace(Regex("\\n{3,}"), "\n\n")
			?.trim()
			?.takeIf(String::isNotEmpty)
}

internal fun cleanMetadata(
	value: String?,
	maxChars: Int,
): String? =
	value
		?.replace(Regex("[\\u0000-\\u001F\\u007F]"), "")
		?.trim()
		?.take(maxChars)
		?.takeIf(String::isNotEmpty)

internal interface AssistNode {
	val text: CharSequence?
	val contentDescription: CharSequence?
	val hint: CharSequence?
	val visibility: Int
	val alpha: Float
	val assistBlocked: Boolean
	val passwordLike: Boolean
	val children: List<AssistNode>
}

private class AndroidAssistNode(
	private val node: AssistStructure.ViewNode,
	private val maxChildren: Int,
) : AssistNode {
	override val text: CharSequence? get() = node.text
	override val contentDescription: CharSequence? get() = node.contentDescription
	override val hint: CharSequence? get() = node.hint
	override val visibility: Int get() = node.visibility
	override val alpha: Float get() = node.alpha
	override val assistBlocked: Boolean get() = node.isAssistBlocked
	override val passwordLike: Boolean
		get() = isPasswordInput(node.inputType) || node.autofillHints.orEmpty().any { it.contains("password", ignoreCase = true) }
	override val children: List<AssistNode>
		get() = (0 until minOf(node.childCount, maxChildren)).map { index -> AndroidAssistNode(node.getChildAt(index), maxChildren) }
}

internal fun isPasswordInput(inputType: Int): Boolean {
	val inputClass = inputType and InputType.TYPE_MASK_CLASS
	val variation = inputType and InputType.TYPE_MASK_VARIATION
	return (inputClass == InputType.TYPE_CLASS_TEXT &&
		variation in
			setOf(
				InputType.TYPE_TEXT_VARIATION_PASSWORD,
				InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD,
				InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD,
			)) ||
		(inputClass == InputType.TYPE_CLASS_NUMBER && variation == InputType.TYPE_NUMBER_VARIATION_PASSWORD)
}
