package clara.app.ui.screens

import java.util.Locale

internal fun normalizeTodoTags(tags: Iterable<String>): List<String> {
	val seen = mutableSetOf<String>()
	return tags.map(String::trim).filter(String::isNotEmpty).filter { seen.add(it.lowercase(Locale.ROOT)) }
}

internal fun addTodoTag(
	selected: List<String>,
	input: String,
	existing: List<String>,
): List<String> {
	val candidate = input.trim()
	if (candidate.isEmpty()) return normalizeTodoTags(selected)
	val canonical = existing.firstOrNull { it.equals(candidate, ignoreCase = true) } ?: candidate
	return normalizeTodoTags(selected + canonical)
}

internal fun promoteTodoTag(tags: List<String>, tag: String): List<String> {
	val index = tags.indexOfFirst { it.equals(tag, ignoreCase = true) }
	if (index <= 0) return tags
	return buildList {
		add(tags[index])
		tags.forEachIndexed { candidateIndex, candidate -> if (candidateIndex != index) add(candidate) }
	}
}

internal fun todoTagSuggestions(
	existing: List<String>,
	selected: List<String>,
	query: String,
): List<String> {
	val needle = query.trim().lowercase(Locale.ROOT)
	if (needle.isEmpty()) return emptyList()
	val selectedKeys = selected.mapTo(mutableSetOf()) { it.lowercase(Locale.ROOT) }
	return normalizeTodoTags(existing)
		.filter { it.lowercase(Locale.ROOT) !in selectedKeys && needle in it.lowercase(Locale.ROOT) }
		.sortedWith(
			compareBy<String> { !it.lowercase(Locale.ROOT).startsWith(needle) }
				.thenBy(String.CASE_INSENSITIVE_ORDER) { it },
		)
}
