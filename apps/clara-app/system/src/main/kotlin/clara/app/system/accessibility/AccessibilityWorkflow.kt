package clara.app.system.accessibility

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull

enum class AccessibilityRisk { ORDINARY, SENSITIVE }

enum class AccessibilityAction { LAUNCH, CLICK, LONG_CLICK, SET_TEXT, SCROLL, GESTURE, GLOBAL_ACTION, WAIT }

enum class AccessibilityScrollDirection { UP, DOWN, LEFT, RIGHT, FORWARD, BACKWARD }

enum class AccessibilityGlobalAction { BACK, HOME, RECENTS, NOTIFICATIONS, QUICK_SETTINGS }

enum class AccessibilityGesture { TAP, SWIPE_UP, SWIPE_DOWN, SWIPE_LEFT, SWIPE_RIGHT }

data class AccessibilitySelector(
	val viewId: String? = null,
	val text: String? = null,
	val contentDescription: String? = null,
	val className: String? = null,
)

data class AccessibilityStep(
	val id: String,
	val action: AccessibilityAction,
	val packageName: String,
	val selector: AccessibilitySelector? = null,
	val text: String? = null,
	val risk: AccessibilityRisk = AccessibilityRisk.ORDINARY,
	val direction: AccessibilityScrollDirection? = null,
	val gesture: AccessibilityGesture? = null,
	val durationMs: Long? = null,
	val globalAction: AccessibilityGlobalAction? = null,
	val timeoutMs: Long? = null,
)

data class AccessibilityWorkflow(
	val userRequest: String,
	val allowedPackages: List<String>,
	val steps: List<AccessibilityStep>,
	val risk: AccessibilityRisk,
)

internal fun parseAccessibilityWorkflow(row: JsonObject): AccessibilityWorkflow? =
	runCatching {
		val userRequest = row.boundedString("user_request", MAX_REQUEST, multiline = true) ?: error("request")
		val packageElements = row["allowed_packages"] as? JsonArray ?: error("packages")
		if (packageElements.size !in 1..MAX_PACKAGES) error("packages")
		val allowedPackages = packageElements.map { element ->
			(element as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.content?.trim()?.takeIf(::validPackage)
				?: error("package")
		}
		if (allowedPackages.distinct().size != allowedPackages.size || "clara.app" in allowedPackages) error("packages")
		val allowed = allowedPackages.toSet()
		val stepElements = row["steps"] as? JsonArray ?: error("steps")
		if (stepElements.size !in 1..MAX_STEPS) error("steps")
		val ids = mutableSetOf<String>()
		var effectiveRisk = row.risk("risk") ?: AccessibilityRisk.ORDINARY
		val steps = stepElements.map { element ->
			val step = element as? JsonObject ?: error("step")
			val id = step.boundedString("id", MAX_STEP_ID)?.takeIf(STEP_ID::matches) ?: error("step id")
			if (!ids.add(id)) error("duplicate step id")
			val packageName = step.boundedString("package_name", MAX_PACKAGE)?.takeIf(::validPackage) ?: error("package")
			if (packageName !in allowed || packageName == "clara.app") error("package authority")
			val action =
				when (step.boundedString("action", 32)) {
					"launch" -> AccessibilityAction.LAUNCH
					"click" -> AccessibilityAction.CLICK
					"long_click" -> AccessibilityAction.LONG_CLICK
					"set_text" -> AccessibilityAction.SET_TEXT
					"scroll" -> AccessibilityAction.SCROLL
					"gesture" -> AccessibilityAction.GESTURE
					"global_action" -> AccessibilityAction.GLOBAL_ACTION
					"wait" -> AccessibilityAction.WAIT
					else -> error("action")
				}
			val risk = step.risk("risk") ?: AccessibilityRisk.ORDINARY
			if (risk == AccessibilityRisk.SENSITIVE) effectiveRisk = AccessibilityRisk.SENSITIVE
			val selector = step.selector(packageName)
			when (action) {
				AccessibilityAction.LAUNCH -> AccessibilityStep(id, action, packageName)
				AccessibilityAction.CLICK,
				AccessibilityAction.LONG_CLICK,
				-> AccessibilityStep(id, action, packageName, selector = selector ?: error("selector"), risk = risk)
				AccessibilityAction.SET_TEXT ->
					AccessibilityStep(
						id,
						action,
						packageName,
						selector = selector ?: error("selector"),
						text = step.boundedString("text", MAX_TEXT, multiline = true) ?: error("text"),
						risk = risk,
					)
				AccessibilityAction.SCROLL ->
					AccessibilityStep(
						id,
						action,
						packageName,
						selector = selector,
						direction = step.scrollDirection(),
					)
				AccessibilityAction.GESTURE -> {
					val duration = step["duration_ms"]?.jsonPrimitive?.longOrNull ?: DEFAULT_GESTURE_MS
					if (duration !in MIN_GESTURE_MS..MAX_GESTURE_MS) error("gesture duration")
					AccessibilityStep(
						id,
						action,
						packageName,
						selector = selector ?: error("selector"),
						risk = risk,
						gesture = step.gesture(),
						durationMs = duration,
					)
				}
				AccessibilityAction.GLOBAL_ACTION ->
					AccessibilityStep(id, action, packageName, globalAction = step.globalAction())
				AccessibilityAction.WAIT -> {
					val timeout = step["timeout_ms"]?.jsonPrimitive?.longOrNull ?: DEFAULT_WAIT_MS
					if (timeout !in MIN_WAIT_MS..MAX_WAIT_MS) error("timeout")
					AccessibilityStep(id, action, packageName, selector = selector ?: error("selector"), timeoutMs = timeout)
				}
			}
		}
		AccessibilityWorkflow(userRequest, allowedPackages, steps, effectiveRisk)
	}.getOrNull()

private fun JsonObject.selector(packageName: String): AccessibilitySelector? {
	if ("selector" !in this) return null
	val value = this["selector"] as? JsonObject ?: error("selector")
	val viewId = value.boundedString("view_id", MAX_SELECTOR)
	val text = value.boundedString("text", MAX_SELECTOR, multiline = true)
	val contentDescription = value.boundedString("content_description", MAX_SELECTOR, multiline = true)
	val className = value.boundedString("class_name", MAX_SELECTOR)
	if (viewId == null && text == null && contentDescription == null) error("selector identity")
	if (viewId != null && VIEW_ID.matchEntire(viewId)?.groupValues?.get(1) != packageName) error("view id")
	return AccessibilitySelector(viewId, text, contentDescription, className)
}

private fun JsonObject.risk(key: String): AccessibilityRisk? =
	when (boundedString(key, 16)) {
		null -> null
		"ordinary" -> AccessibilityRisk.ORDINARY
		"sensitive" -> AccessibilityRisk.SENSITIVE
		else -> error("risk")
	}

private fun JsonObject.scrollDirection(): AccessibilityScrollDirection =
	when (boundedString("direction", 16)) {
		"up" -> AccessibilityScrollDirection.UP
		"down" -> AccessibilityScrollDirection.DOWN
		"left" -> AccessibilityScrollDirection.LEFT
		"right" -> AccessibilityScrollDirection.RIGHT
		"forward" -> AccessibilityScrollDirection.FORWARD
		"backward" -> AccessibilityScrollDirection.BACKWARD
		else -> error("direction")
	}

private fun JsonObject.globalAction(): AccessibilityGlobalAction =
	when (boundedString("global_action", 24)) {
		"back" -> AccessibilityGlobalAction.BACK
		"home" -> AccessibilityGlobalAction.HOME
		"recents" -> AccessibilityGlobalAction.RECENTS
		"notifications" -> AccessibilityGlobalAction.NOTIFICATIONS
		"quick_settings" -> AccessibilityGlobalAction.QUICK_SETTINGS
		else -> error("global action")
	}

private fun JsonObject.gesture(): AccessibilityGesture =
	when (boundedString("gesture", 24)) {
		"tap" -> AccessibilityGesture.TAP
		"swipe_up" -> AccessibilityGesture.SWIPE_UP
		"swipe_down" -> AccessibilityGesture.SWIPE_DOWN
		"swipe_left" -> AccessibilityGesture.SWIPE_LEFT
		"swipe_right" -> AccessibilityGesture.SWIPE_RIGHT
		else -> error("gesture")
	}

private fun JsonObject.boundedString(
	key: String,
	max: Int,
	multiline: Boolean = false,
): String? {
	if (key !in this) return null
	val primitive = this[key] as? JsonPrimitive ?: error("$key")
	if (!primitive.isString) error("$key")
	val value = primitive.content.trim()
	if (value.isEmpty() || value.length > max) error("$key")
	if (value.any { it.code == 127 || it.code < 32 && (!multiline || it !in "\n\r\t") }) error("$key")
	return value
}

private fun validPackage(value: String): Boolean = value.length <= MAX_PACKAGE && ANDROID_PACKAGE.matches(value)

private val ANDROID_PACKAGE = Regex("^[A-Za-z][A-Za-z0-9_]*(?:\\.[A-Za-z0-9_]+)+$")
private val STEP_ID = Regex("^[A-Za-z0-9_-]+$")
private val VIEW_ID = Regex("^([A-Za-z][A-Za-z0-9_]*(?:\\.[A-Za-z0-9_]+)+):id/[A-Za-z0-9_]+$")
private const val MAX_REQUEST = 1_000
private const val MAX_PACKAGES = 8
private const val MAX_STEPS = 32
private const val MAX_STEP_ID = 64
private const val MAX_PACKAGE = 255
private const val MAX_SELECTOR = 500
private const val MAX_TEXT = 4_000
private const val DEFAULT_WAIT_MS = 5_000L
private const val MIN_WAIT_MS = 250L
private const val MAX_WAIT_MS = 10_000L
private const val DEFAULT_GESTURE_MS = 300L
private const val MIN_GESTURE_MS = 100L
private const val MAX_GESTURE_MS = 1_000L
