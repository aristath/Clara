package clara.app.ui.screens

import clara.app.ui.model.bool
import clara.app.ui.model.string
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

data class SkillRecord(
	val id: String,
	val name: String,
	val description: String,
	val content: String,
	val source: String,
	val disabled: Boolean,
	val hasCore: Boolean,
	val hasOverlay: Boolean,
)

data class SkillDraft(
	val id: String = "",
	val name: String = "",
	val description: String = "",
	val content: String = "",
	val disabled: Boolean = false,
) {
	fun validationError(isNew: Boolean): String? {
		if (isNew && normalizedId().isEmpty()) return "A skill ID is required"
		if (name.isBlank()) return "A skill name is required"
		if (content.isBlank() && !disabled) return "Enabled skills need instructions"
		return null
	}

	fun normalizedId(): String =
		id.trim().lowercase().replace(Regex("[^a-z0-9_-]+"), "-").trim('-')

	fun payload(isNew: Boolean): JsonObject {
		require(validationError(isNew) == null)
		return buildJsonObject {
			if (isNew) put("id", normalizedId())
			put("name", name.trim())
			put("description", description.replace(Regex("\\s+"), " ").trim())
			put("content", content.replace("\r\n", "\n").trim())
			put("disabled", disabled)
		}
	}
}

fun parseSkills(value: JsonElement?): List<SkillRecord> =
	(value as? JsonArray)?.mapNotNull { parseSkill(it as? JsonObject) }.orEmpty()

fun parseSkill(value: JsonObject?): SkillRecord? {
	value ?: return null
	return SkillRecord(
		id = value.string("id") ?: return null,
		name = value.string("name") ?: return null,
		description = value.string("description").orEmpty(),
		content = value.string("content").orEmpty(),
		source = value.string("source") ?: "core",
		disabled = value.bool("disabled") ?: false,
		hasCore = value.bool("hasCore") ?: false,
		hasOverlay = value.bool("hasOverlay") ?: false,
	)
}

fun List<SkillRecord>.filteredSkills(query: String): List<SkillRecord> {
	val needle = query.trim()
	return if (needle.isEmpty()) this else filter { skill ->
		skill.name.contains(needle, ignoreCase = true) ||
			skill.id.contains(needle, ignoreCase = true) ||
			skill.description.contains(needle, ignoreCase = true)
	}
}
