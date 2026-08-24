package clara.app.ui.screens

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.ChevronLeft
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import clara.app.system.data.ClaraRepository
import clara.app.ui.components.QuietCard
import kotlinx.coroutines.delay
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.text.DateFormat
import java.util.Date

private const val MEMORY_PAGE_SIZE = 25

@Composable
fun MemoryScreen(repository: ClaraRepository) {
	val revision by repository.revision.collectAsState()
	var page by rememberSaveable { mutableIntStateOf(0) }
	var query by rememberSaveable { mutableStateOf("") }
	var tags by rememberSaveable { mutableStateOf("") }
	var result by remember { mutableStateOf<MemoryPage?>(null) }
	var stats by remember { mutableStateOf<MemoryStats?>(null) }
	var loading by remember { mutableStateOf(true) }
	var refresh by remember { mutableIntStateOf(0) }
	var error by remember { mutableStateOf<String?>(null) }
	var notice by remember { mutableStateOf<String?>(null) }
	var editing by remember { mutableStateOf<MemoryItem?>(null) }
	var creating by rememberSaveable { mutableStateOf(false) }

	LaunchedEffect(query, tags) { page = 0 }
	LaunchedEffect(query, tags, page, refresh, revision) {
		delay(250)
		loading = true
		error = null
		val params = buildJsonObject {
			put("limit", MEMORY_PAGE_SIZE)
			put("offset", page * MEMORY_PAGE_SIZE)
			if (query.isNotBlank()) put("query", query.trim())
			val tagValues = tags.split(',').map(String::trim).filter(String::isNotEmpty).distinct()
			if (tagValues.isNotEmpty()) put("tags", buildJsonArray { tagValues.forEach { add(JsonPrimitive(it)) } })
		}
		val pageResult = repository.read("memory.list", params)
		val statsResult = repository.read("memory.stats")
		val parsedPage = parseMemoryPage(pageResult.getOrNull() as? JsonObject)
		if (parsedPage != null) result = parsedPage else error = pageResult.exceptionOrNull()?.message ?: "Clara returned invalid memory data"
		stats = parseMemoryStats(statsResult.getOrNull() as? JsonObject) ?: stats
		if (error == null && statsResult.isFailure) error = statsResult.exceptionOrNull()?.message
		loading = false
	}

	BackHandler(enabled = editing != null || creating) { editing = null; creating = false }
	if (editing != null || creating) {
		MemoryEditor(
			repository = repository,
			item = editing,
			onBack = { editing = null; creating = false },
			onQueued = { message ->
				notice = message
				error = null
				editing = null
				creating = false
				refresh += 1
			},
			onError = { error = it },
		)
		return
	}

	LazyColumn(
		modifier = Modifier.fillMaxSize().padding(horizontal = 16.dp),
		verticalArrangement = Arrangement.spacedBy(10.dp),
	) {
		item {
			Row(Modifier.fillMaxWidth().padding(top = 12.dp), verticalAlignment = Alignment.CenterVertically) {
				Column(Modifier.weight(1f)) {
					Text("Memory", style = MaterialTheme.typography.headlineSmall)
					Text("What Clara keeps for the long term", color = MaterialTheme.colorScheme.onSurfaceVariant)
				}
				IconButton(onClick = { refresh += 1 }, enabled = !loading) { Icon(Icons.Outlined.Refresh, contentDescription = "Refresh memory") }
			}
		}
		stats?.let { snapshot ->
			item {
				QuietCard {
					Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
						MemoryFact("All memories", snapshot.total.toString())
						MemoryFact("Recent", snapshot.recent.toString())
						MemoryFact("Avg. salience", snapshot.averageSalience)
					}
				}
			}
		}
		item {
			OutlinedTextField(
				query,
				{ query = it },
				modifier = Modifier.fillMaxWidth(),
				label = { Text("Search memory") },
				leadingIcon = { Icon(Icons.Outlined.Search, contentDescription = null) },
				singleLine = true,
			)
		}
		item {
			OutlinedTextField(
				tags,
				{ tags = it },
				modifier = Modifier.fillMaxWidth(),
				label = { Text("Filter tags (comma separated)") },
				singleLine = true,
			)
		}
		item {
			Button(onClick = { creating = true }, modifier = Modifier.fillMaxWidth()) {
				Icon(Icons.Outlined.Add, contentDescription = null)
				Text("New memory")
			}
		}
		error?.let { item { Text(it, color = MaterialTheme.colorScheme.error) } }
		notice?.let { item { Text(it, color = MaterialTheme.colorScheme.primary) } }
		if (loading && result == null) {
			item { Box(Modifier.fillMaxWidth().padding(32.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator() } }
		} else if (result?.items.isNullOrEmpty()) {
			item { Text("No matching memories.", color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(vertical = 24.dp)) }
		} else {
			items(result!!.items, key = { it.id }) { memory ->
				QuietCard(onClick = { editing = memory }) {
					Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
						Text(memory.content, style = MaterialTheme.typography.bodyLarge, maxLines = 5, overflow = TextOverflow.Ellipsis)
						if (memory.tags.isNotEmpty()) Text(memory.tags.joinToString(" · "), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary)
						Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
							Text(memory.salience?.let { "Salience %.2f".format(it) } ?: "No salience", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
							Text(formatMemoryDate(memory.updatedAt ?: memory.createdAt), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
						}
					}
				}
			}
		}
		item {
			val pages = memoryPageCount(result?.total ?: 0, MEMORY_PAGE_SIZE)
			Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.Center, verticalAlignment = Alignment.CenterVertically) {
				IconButton(onClick = { page -= 1 }, enabled = page > 0 && !loading) { Icon(Icons.Outlined.ChevronLeft, contentDescription = "Previous memory page") }
				Text("Page ${page + 1} of $pages")
				IconButton(onClick = { page += 1 }, enabled = page + 1 < pages && !loading) { Icon(Icons.Outlined.ChevronRight, contentDescription = "Next memory page") }
			}
		}
		item { Spacer(Modifier.height(12.dp)) }
	}
}

@Composable
private fun MemoryFact(label: String, value: String) {
	Column(horizontalAlignment = Alignment.CenterHorizontally) {
		Text(value, style = MaterialTheme.typography.titleLarge)
		Text(label, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
	}
}

@Composable
private fun MemoryEditor(
	repository: ClaraRepository,
	item: MemoryItem?,
	onBack: () -> Unit,
	onQueued: (String) -> Unit,
	onError: (String) -> Unit,
) {
	val draftKey = "memory:${item?.id ?: "new"}"
	val restored = remember(draftKey) { parseStoredMemoryDraft(repository.loadDraft(draftKey)) }
	var content by rememberSaveable(draftKey) { mutableStateOf(restored?.content ?: item?.content.orEmpty()) }
	var tags by rememberSaveable(draftKey) { mutableStateOf(restored?.tags ?: item?.tags?.joinToString(", ").orEmpty()) }
	var metadata by rememberSaveable(draftKey) { mutableStateOf(restored?.metadata ?: item?.metadata?.toString().orEmpty().ifBlank { "{}" }) }
	var validation by remember { mutableStateOf<String?>(null) }
	var confirmDelete by remember { mutableStateOf(false) }

	LaunchedEffect(content, tags, metadata, draftKey) {
		delay(250)
		repository.saveDraft(draftKey, storedMemoryDraft(MemoryDraft(content, tags, metadata)))
	}

	Column(Modifier.fillMaxSize().padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
		Row(verticalAlignment = Alignment.CenterVertically) {
			IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Outlined.ArrowBack, contentDescription = "Back to memory") }
			Text(if (item == null) "New memory" else "Edit memory", style = MaterialTheme.typography.headlineSmall)
		}
		OutlinedTextField(content, { content = it }, modifier = Modifier.fillMaxWidth().weight(1f), label = { Text("Memory content") })
		OutlinedTextField(tags, { tags = it }, modifier = Modifier.fillMaxWidth(), label = { Text("Tags (comma separated)") }, singleLine = true)
		OutlinedTextField(
			metadata,
			{ metadata = it },
			modifier = Modifier.fillMaxWidth(),
			label = { Text("Metadata JSON") },
			textStyle = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace),
			minLines = 3,
		)
		validation?.let { Text(it, color = MaterialTheme.colorScheme.error) }
		Button(
			onClick = {
				val draft = MemoryDraft(content, tags, metadata)
				validation = draft.validationError()
				if (validation == null) {
					val op = if (item == null) "memory.create" else "memory.update"
					val queued = repository.mutate(op, draft.payload(item?.id))
					if (queued.isSuccess) {
						repository.saveDraft(draftKey, null)
						onQueued(if (item == null) "Memory creation queued" else "Memory update queued")
					} else onError(queued.exceptionOrNull()?.message ?: "Could not queue memory change")
				}
			},
			modifier = Modifier.fillMaxWidth(),
		) { Text("Save memory") }
		if (item != null) {
			Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
				OutlinedButton(
					onClick = {
						val queued = repository.mutate("memory.reinforce", buildJsonObject { put("id", item.id); put("boost", 0.05) })
						if (queued.isSuccess) onQueued("Memory reinforced") else onError("Could not reinforce memory")
					},
					modifier = Modifier.weight(1f),
				) { Icon(Icons.Outlined.AutoAwesome, contentDescription = null); Text("Reinforce") }
				TextButton(onClick = { confirmDelete = true }, modifier = Modifier.weight(1f)) { Text("Delete", color = MaterialTheme.colorScheme.error) }
			}
		}
	}

	if (confirmDelete && item != null) {
		AlertDialog(
			onDismissRequest = { confirmDelete = false },
			title = { Text("Delete this memory?") },
			text = { Text("Clara will no longer use this memory in future context.") },
			confirmButton = {
				TextButton(onClick = {
					val queued = repository.mutate("memory.delete", buildJsonObject { put("id", item.id) })
					if (queued.isSuccess) { repository.saveDraft(draftKey, null); onQueued("Memory deletion queued") } else onError("Could not delete memory")
				}) { Text("Delete", color = MaterialTheme.colorScheme.error) }
			},
			dismissButton = { TextButton(onClick = { confirmDelete = false }) { Text("Cancel") } },
		)
	}
}

private fun storedMemoryDraft(draft: MemoryDraft): String =
	buildJsonObject { put("content", draft.content); put("tags", draft.tags); put("metadata", draft.metadata) }.toString()

private fun parseStoredMemoryDraft(value: String?): MemoryDraft? =
	runCatching {
		val objectValue = Json.parseToJsonElement(value ?: return null) as JsonObject
		MemoryDraft(
			content = (objectValue["content"] as? JsonPrimitive)?.content.orEmpty(),
			tags = (objectValue["tags"] as? JsonPrimitive)?.content.orEmpty(),
			metadata = (objectValue["metadata"] as? JsonPrimitive)?.content ?: "{}",
		)
	}.getOrNull()

private fun formatMemoryDate(value: Long?): String =
	value?.takeIf { it > 0 }?.let { DateFormat.getDateInstance(DateFormat.MEDIUM).format(Date(it)) } ?: "Date unavailable"
