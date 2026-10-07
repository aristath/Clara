package clara.app.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.Button
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.TextButton
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import clara.app.ui.model.bool
import clara.app.ui.model.string
import clara.app.system.data.ClaraRepository
import clara.app.ui.assistant.PhoneAccessPanel
import clara.app.ui.components.QuietCard
import clara.app.ui.components.QuietTab
import clara.app.ui.design.ClaraPalette
import kotlinx.serialization.json.JsonObject
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private const val BASIC_SETTINGS_DRAFT_KEY = "settings:basic"
private const val RUNTIME_SECRET_DRAFT_KEY = "settings:runtime-secret"
private const val MEMORY_SETTINGS_DRAFT_KEY = "settings:memory"

private data class SettingsDraftPersistence(
	val basic: BasicSettingsDrafts?,
	val updates: Map<String, String?>,
)

enum class SettingsSection(val label: String) {
	PHONE("Phone"),
	APPEARANCE("Appearance"),
	RUNTIME("Runtime"),
	CONTEXT("Context"),
	AUTOMATION("Automation"),
	MEMORY("Memory"),
	TOOLS("Tools"),
	MCP("Servers"),
}

@Composable
fun SettingsScreen(
	repository: ClaraRepository,
	palette: ClaraPalette = ClaraPalette.Default,
	initialSection: SettingsSection? = null,
	onOpenPhoneFolders: () -> Unit = {},
	onPaletteChanged: (ClaraPalette) -> Boolean = { true },
) {
	val actionScope = rememberCoroutineScope()
	var restoredBasic by remember(repository) { mutableStateOf<BasicSettingsDrafts?>(null) }
	var restoredMemoryStore by remember(repository) { mutableStateOf<MemoryStoreDraft?>(null) }
	var draftsLoaded by remember(repository) { mutableStateOf(false) }
	var refresh by remember { mutableIntStateOf(0) }
	var loading by remember { mutableStateOf(true) }
	var error by remember { mutableStateOf<String?>(null) }
	var notice by remember { mutableStateOf<String?>(null) }
	var section by rememberSaveable { mutableStateOf(initialSection ?: SettingsSection.RUNTIME) }
	var runtime by remember { mutableStateOf<RuntimeSettingsDraft?>(null) }
	var user by remember { mutableStateOf<UserSettingsDraft?>(null) }
	var savedRuntime by remember { mutableStateOf<RuntimeSettingsDraft?>(null) }
	var savedUser by remember { mutableStateOf<UserSettingsDraft?>(null) }
	var automation by remember { mutableStateOf<AutomationDraft?>(null) }
	var savedAutomation by remember { mutableStateOf<AutomationDraft?>(null) }
	var memoryStore by remember { mutableStateOf<MemoryStoreDraft?>(null) }
	var savedMemoryStore by remember { mutableStateOf<MemoryStoreDraft?>(null) }
	var toolPermissions by remember { mutableStateOf<ToolPermissionsDraft?>(null) }
	var savedToolPermissions by remember { mutableStateOf<ToolPermissionsDraft?>(null) }
	var toolCatalog by remember { mutableStateOf<List<ToolCatalogEntry>>(emptyList()) }
	var mcpServers by remember { mutableStateOf<List<McpServerSettings>>(emptyList()) }
	var apiKeyConfigured by remember { mutableStateOf(false) }
	var voiceChats by remember { mutableStateOf<List<JsonObject>>(emptyList()) }
	LaunchedEffect(repository) { repository.observeRows("sessions").collect { voiceChats = it.filter { chat -> chat.bool("locked") != true && chat["archived_at"]?.toString().let { value -> value == null || value == "null" || value == "0" } } } }
	var audioInputs by remember { mutableStateOf<List<AudioOutputChoice>>(emptyList()) }
	var audioInputError by remember { mutableStateOf<String?>(null) }
	var audioOutputs by remember { mutableStateOf<List<AudioOutputChoice>>(emptyList()) }
	var audioOutputError by remember { mutableStateOf<String?>(null) }
	val listState = rememberLazyListState()

	LaunchedEffect(initialSection) {
		if (initialSection != null) section = initialSection
	}

	fun settingsDraftPersistence(
		currentRuntime: RuntimeSettingsDraft? = runtime,
		currentUser: UserSettingsDraft? = user,
		currentAutomation: AutomationDraft? = automation,
		currentMemoryStore: MemoryStoreDraft? = memoryStore,
		currentToolPermissions: ToolPermissionsDraft? = toolPermissions,
		baselineRuntime: RuntimeSettingsDraft? = savedRuntime,
		baselineUser: UserSettingsDraft? = savedUser,
		baselineAutomation: AutomationDraft? = savedAutomation,
		baselineMemoryStore: MemoryStoreDraft? = savedMemoryStore,
		baselineToolPermissions: ToolPermissionsDraft? = savedToolPermissions,
	): SettingsDraftPersistence {
		val runtimeDraft = currentRuntime?.copy(llmApiKey = "")?.takeIf { it != baselineRuntime }
		val userDraft = currentUser?.takeIf { it != baselineUser }
		val automationDraft = currentAutomation?.takeIf { it != baselineAutomation }
		val permissionsDraft = currentToolPermissions?.takeIf { it != baselineToolPermissions }
		val drafts =
			BasicSettingsDrafts(runtimeDraft, userDraft, automationDraft, permissionsDraft)
				.takeUnless {
					it.runtime == null && it.user == null && it.automation == null && it.toolPermissions == null
				}
		val memoryDraft = currentMemoryStore?.takeIf { it != baselineMemoryStore }
		return SettingsDraftPersistence(
			basic = drafts,
			updates =
				mapOf(
					BASIC_SETTINGS_DRAFT_KEY to drafts?.let(::storedBasicSettingsDrafts),
					RUNTIME_SECRET_DRAFT_KEY to currentRuntime?.llmApiKey?.takeIf(String::isNotEmpty),
					MEMORY_SETTINGS_DRAFT_KEY to memoryDraft?.let(::storedMemoryStoreDraft),
				),
		)
	}

	suspend fun acceptDraftPersistence(persistence: SettingsDraftPersistence) {
		restoredBasic = persistence.basic
		// The encrypted row is authoritative; this only retires a pre-migration plaintext draft.
		runCatching { repository.saveDraft(BASIC_SETTINGS_DRAFT_KEY, null) }
	}

	suspend fun persistSettingsDrafts(
		currentRuntime: RuntimeSettingsDraft? = runtime,
		currentUser: UserSettingsDraft? = user,
		currentAutomation: AutomationDraft? = automation,
		currentMemoryStore: MemoryStoreDraft? = memoryStore,
		currentToolPermissions: ToolPermissionsDraft? = toolPermissions,
		baselineRuntime: RuntimeSettingsDraft? = savedRuntime,
		baselineUser: UserSettingsDraft? = savedUser,
		baselineAutomation: AutomationDraft? = savedAutomation,
		baselineMemoryStore: MemoryStoreDraft? = savedMemoryStore,
		baselineToolPermissions: ToolPermissionsDraft? = savedToolPermissions,
	): Boolean {
		val persistence =
			settingsDraftPersistence(
				currentRuntime,
				currentUser,
				currentAutomation,
				currentMemoryStore,
				currentToolPermissions,
				baselineRuntime,
				baselineUser,
				baselineAutomation,
				baselineMemoryStore,
				baselineToolPermissions,
			)
		return repository.replaceSensitiveDrafts(persistence.updates).fold(
			onSuccess = {
				acceptDraftPersistence(persistence)
				error = null
				true
			},
			onFailure = {
				error = "Couldn’t save these settings securely on the phone. Free storage and try again."
				notice = null
				false
			},
		)
	}

	suspend fun queueSettingsUpdate(
		payload: JsonObject,
		persistence: SettingsDraftPersistence,
	): Result<Unit> {
		val result = repository.mutateWithSensitiveDraftUpdates("settings.update", payload, persistence.updates)
		if (result.isSuccess) acceptDraftPersistence(persistence)
		return result
	}

	LaunchedEffect(repository) {
		restoredBasic =
			parseStoredBasicSettingsDrafts(
				repository.loadSensitiveDraft(BASIC_SETTINGS_DRAFT_KEY) ?: repository.loadDraft(BASIC_SETTINGS_DRAFT_KEY),
			)
		restoredMemoryStore = parseStoredMemoryStoreDraft(repository.loadSensitiveDraft(MEMORY_SETTINGS_DRAFT_KEY))
		draftsLoaded = true
	}

	LaunchedEffect(refresh, draftsLoaded) {
		if (!draftsLoaded) return@LaunchedEffect
		loading = true
		error = null
		val result = repository.read("settings.get")
		val catalogResult = repository.read("tools.list")
		val inputResult = repository.read("audio.inputs")
		audioInputs = parseAudioInputs(inputResult.getOrNull() as? JsonObject)
		audioInputError = inputResult.exceptionOrNull()?.message
		val audioResult = repository.read("audio.outputs")
		audioOutputs = parseAudioOutputs(audioResult.getOrNull() as? JsonObject)
		audioOutputError = audioResult.exceptionOrNull()?.message
		val parsed = parseClaraSettings(result.getOrNull() as? JsonObject)
		if (parsed == null) {
			error = result.exceptionOrNull()?.message ?: "Clara returned settings in an unexpected format"
		} else {
			savedRuntime = parsed.device.toRuntimeDraft()
			savedUser = parsed.user.toDraft()
			runtime =
				(restoredBasic?.runtime ?: savedRuntime)?.copy(
					llmApiKey = repository.loadSensitiveDraft(RUNTIME_SECRET_DRAFT_KEY).orEmpty(),
				)
			user = restoredBasic?.user ?: savedUser
			savedAutomation = parsed.device.toAutomationDraft()
			automation = restoredBasic?.automation ?: savedAutomation
			savedMemoryStore = parsed.device.toMemoryStoreDraft()
			memoryStore = restoredMemoryStore ?: savedMemoryStore
			savedToolPermissions = parsed.device.toToolPermissionsDraft()
			toolPermissions = restoredBasic?.toolPermissions ?: savedToolPermissions
			mcpServers = parsed.device.mcpServers
			apiKeyConfigured = parsed.device.llmApiKeyConfigured
		}
		toolCatalog = parseToolCatalog(catalogResult.getOrNull() as? JsonObject)
		loading = false
	}

	fun requestSettingsDraftPersistence(
		currentRuntime: RuntimeSettingsDraft? = runtime,
		currentUser: UserSettingsDraft? = user,
		currentAutomation: AutomationDraft? = automation,
		currentMemoryStore: MemoryStoreDraft? = memoryStore,
		currentToolPermissions: ToolPermissionsDraft? = toolPermissions,
	) {
		if (!draftsLoaded || loading) return
		clara.app.ui.DurableUiWrites.launch {
			persistSettingsDrafts(currentRuntime, currentUser, currentAutomation, currentMemoryStore, currentToolPermissions)
		}
	}

	LaunchedEffect(notice, error) {
		if (notice != null || error != null) listState.animateScrollToItem(0)
	}

	LazyColumn(
		state = listState,
		modifier = Modifier.fillMaxSize().padding(horizontal = 12.dp).testTag("settings-list"),
		verticalArrangement = Arrangement.spacedBy(4.dp),
	) {
		item {
			Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
				LazyRow(
					modifier = Modifier.weight(1f).testTag("settings-sections"),
					horizontalArrangement = Arrangement.spacedBy(4.dp),
				) {
					items(SettingsSection.entries, key = { it.name }) { choice ->
						QuietTab(selected = section == choice, label = choice.label) { section = choice }
					}
				}
				IconButton(onClick = { refresh += 1 }, enabled = !loading) {
					Icon(Icons.Outlined.Refresh, contentDescription = "Refresh settings")
				}
			}
		}
		error?.let { message -> item { Text(message, color = MaterialTheme.colorScheme.error) } }
		notice?.let { message -> item { Text(message, color = MaterialTheme.colorScheme.primary) } }
		if (section == SettingsSection.PHONE) {
			item { PhoneAccessPanel(onManagePhoneFolders = onOpenPhoneFolders) }
		} else if (section == SettingsSection.APPEARANCE) {
			item {
				PaletteSettings(palette) { selected ->
					if (onPaletteChanged(selected)) {
						error = null
					} else {
						error = "Couldn’t save the palette locally. Free storage and try again."
					}
				}
			}
		} else if (loading && runtime == null) {
			item {
				Column(Modifier.fillMaxWidth().padding(32.dp), horizontalAlignment = Alignment.CenterHorizontally) {
					CircularProgressIndicator()
					Text("Reading settings…", modifier = Modifier.padding(top = 12.dp))
				}
			}
		} else {
			when (section) {
				SettingsSection.PHONE -> Unit
				SettingsSection.APPEARANCE -> Unit
				SettingsSection.RUNTIME -> runtime?.let { draft ->
					item {
						RuntimeSettingsCard(
							draft = draft,
							voiceChats = voiceChats,
							audioInputs = audioInputs,
						audioInputError = audioInputError,
						audioOutputs = audioOutputs,
							audioOutputError = audioOutputError,
							apiKeyConfigured = apiKeyConfigured,
							onChange = { runtime = it; notice = null; requestSettingsDraftPersistence(currentRuntime = it) },
							onSave = { actionScope.launch {
								val validation = runtime?.validationError()
								if (validation != null) {
									error = validation
								} else {
									val current = runtime!!
									val saved = current.copy(llmApiKey = "")
									val persistence = settingsDraftPersistence(currentRuntime = saved, baselineRuntime = saved)
									val queued = queueSettingsUpdate(current.mutationPayload(), persistence)
									if (queued.isSuccess) {
										notice = "Runtime settings queued for Clara"
										error = null
										if (current.llmApiKey.isNotEmpty()) {
											apiKeyConfigured = true
										}
										runtime = saved
										savedRuntime = saved
									} else error = queued.exceptionOrNull()?.message ?: "Could not queue settings"
								}
							} },
						)
					}
				}
				SettingsSection.CONTEXT -> user?.let { draft ->
					item {
						ContextSettingsCard(
							draft = draft,
							onChange = { user = it; notice = null; requestSettingsDraftPersistence(currentUser = it) },
							onSave = { actionScope.launch {
								val validation = user?.validationError()
								if (validation != null) {
									error = validation
								} else {
									val current = user!!
									val persistence = settingsDraftPersistence(currentUser = current, baselineUser = current)
									val queued = queueSettingsUpdate(current.mutationPayload(), persistence)
									if (queued.isSuccess) {
										notice = "Context settings queued for Clara"
										error = null
										savedUser = current
									} else error = queued.exceptionOrNull()?.message ?: "Could not queue settings"
								}
							} },
						)
					}
				}
				SettingsSection.AUTOMATION -> automation?.let { draft ->
					item {
						AutomationSettingsCard(
							draft = draft,
							onChange = { automation = it; notice = null; requestSettingsDraftPersistence(currentAutomation = it) },
							onSave = { actionScope.launch {
								val validation = automation?.validationError()
								if (validation != null) {
									error = validation
								} else {
									val current = automation!!
									val persistence = settingsDraftPersistence(currentAutomation = current, baselineAutomation = current)
									val queued = queueSettingsUpdate(current.mutationPayload(), persistence)
									if (queued.isSuccess) {
										notice = "Automation settings queued for Clara"
										error = null
										savedAutomation = current
									} else error = queued.exceptionOrNull()?.message ?: "Could not queue settings"
								}
							} },
						)
					}
				}
				SettingsSection.MEMORY -> memoryStore?.let { draft ->
					item {
						MemoryStoreSettingsCard(
							draft = draft,
							onChange = { memoryStore = it; notice = null; requestSettingsDraftPersistence(currentMemoryStore = it) },
							onSave = { actionScope.launch {
								val validation = memoryStore?.validationError()
								if (validation != null) {
									error = validation
								} else {
									val current = memoryStore!!
									val saved = current.copy(embeddingApiKey = "", llmApiKey = "")
									val persistence = settingsDraftPersistence(currentMemoryStore = saved, baselineMemoryStore = saved)
									val queued = queueSettingsUpdate(current.mutationPayload(), persistence)
									if (queued.isSuccess) {
										notice = "Memory backend settings queued for Clara"
										error = null
										memoryStore = saved
										savedMemoryStore = saved
									} else error = queued.exceptionOrNull()?.message ?: "Could not queue settings"
								}
							} },
						)
					}
				}
				SettingsSection.TOOLS -> toolPermissions?.let { draft ->
					item {
						ToolPermissionsSettingsCard(
							draft = draft,
							tools = toolCatalog,
							onChange = { toolPermissions = it; notice = null; requestSettingsDraftPersistence(currentToolPermissions = it) },
							onSave = { actionScope.launch {
								val current = toolPermissions!!
								val persistence = settingsDraftPersistence(currentToolPermissions = current, baselineToolPermissions = current)
								val queued = queueSettingsUpdate(current.mutationPayload(), persistence)
								if (queued.isSuccess) {
									notice = "Tool permissions queued for Clara"
									error = null
									savedToolPermissions = current
								} else error = queued.exceptionOrNull()?.message ?: "Could not queue settings"
							} },
						)
					}
				}
				SettingsSection.MCP -> item {
					McpSettingsPanel(
						repository = repository,
						servers = mcpServers,
						onServersChanged = { mcpServers = it },
						onNotice = { notice = it; error = null },
					)
				}
			}
		}
		item { Spacer(Modifier.height(12.dp)) }
	}
}

@Composable
private fun PaletteSettings(
	selected: ClaraPalette,
	onSelected: (ClaraPalette) -> Unit,
) {
	Column(Modifier.fillMaxWidth()) {
		Text("Palette", style = MaterialTheme.typography.titleMedium, modifier = Modifier.padding(horizontal = 4.dp, vertical = 8.dp))
		ClaraPalette.entries.forEach { palette ->
			Row(
				modifier =
					Modifier
						.fillMaxWidth()
						.selectable(
							selected = selected == palette,
							role = Role.RadioButton,
							onClick = { onSelected(palette) },
						)
						.testTag("palette:${palette.name.lowercase()}")
						.padding(horizontal = 4.dp, vertical = 10.dp),
				verticalAlignment = Alignment.CenterVertically,
			) {
				RadioButton(selected = selected == palette, onClick = null)
				Text(palette.displayName, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.weight(1f).padding(start = 8.dp))
				Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
					listOf(palette.colors.mauve, palette.colors.blue, palette.colors.peach, palette.colors.green).forEach { colour ->
						Box(Modifier.size(10.dp).clip(androidx.compose.foundation.shape.CircleShape).background(colour))
					}
				}
			}
		}
	}
}

@Composable
private fun ToolPermissionsSettingsCard(
	draft: ToolPermissionsDraft,
	tools: List<ToolCatalogEntry>,
	onChange: (ToolPermissionsDraft) -> Unit,
	onSave: () -> Unit,
) {
	var profile by rememberSaveable { mutableStateOf("chat") }
	var query by rememberSaveable { mutableStateOf("") }
	val visible = tools.filter { tool ->
		query.isBlank() || tool.name.contains(query.trim(), ignoreCase = true) ||
			tool.description.contains(query.trim(), ignoreCase = true) || tool.category.contains(query.trim(), ignoreCase = true)
	}
	QuietCard {
		Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
			Text("Tool permissions", style = MaterialTheme.typography.titleMedium)
			Text(
				"Choose what Clara may use in conversation and during self-directed work.",
				style = MaterialTheme.typography.bodySmall,
				color = MaterialTheme.colorScheme.onSurfaceVariant,
			)
			Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
				FilterChip(selected = profile == "chat", onClick = { profile = "chat" }, label = { Text("Chat") })
				FilterChip(selected = profile == "autonomy", onClick = { profile = "autonomy" }, label = { Text("Autonomy") })
			}
			Text(
				if (profile == "chat") "Foreground conversations and user-requested actions" else "Idle reflection and proactive follow-up",
				style = MaterialTheme.typography.bodySmall,
				color = MaterialTheme.colorScheme.onSurfaceVariant,
			)
			Text("Default", style = MaterialTheme.typography.titleMedium)
			Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
				PermissionChip("Allow", draft.defaults[profile] == "allow", "permission:$profile:default:allow") {
					onChange(draft.withDefault(profile, "allow"))
				}
				PermissionChip("Deny", draft.defaults[profile] == "deny", "permission:$profile:default:deny") {
					onChange(draft.withDefault(profile, "deny"))
				}
			}
			OutlinedTextField(
				query,
				{ query = it },
				modifier = Modifier.fillMaxWidth(),
				label = { Text("Find a tool") },
				singleLine = true,
			)
			if (visible.isEmpty()) {
				Text(
					if (tools.isEmpty()) "Tool catalog is unavailable. Refresh when Clara is connected." else "No matching tools.",
					color = MaterialTheme.colorScheme.onSurfaceVariant,
				)
			} else {
				visible.forEach { tool ->
					Column(Modifier.fillMaxWidth().testTag("tool:${tool.name}"), verticalArrangement = Arrangement.spacedBy(4.dp)) {
						Text(tool.name, style = MaterialTheme.typography.titleMedium)
						Text(
							listOf(tool.category, tool.source).joinToString(" · "),
							style = MaterialTheme.typography.labelSmall,
							color = MaterialTheme.colorScheme.onSurfaceVariant,
						)
						if (tool.description.isNotBlank()) Text(tool.description, style = MaterialTheme.typography.bodySmall)
						val explicit = draft.overrides[profile]?.get(tool.name)
						Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
							PermissionChip("Inherit", explicit == null, "permission:$profile:${tool.name}:inherit") { onChange(draft.withPermission(profile, tool.name, null)) }
							PermissionChip("Allow", explicit == "allow", "permission:$profile:${tool.name}:allow") { onChange(draft.withPermission(profile, tool.name, "allow")) }
							PermissionChip("Deny", explicit == "deny", "permission:$profile:${tool.name}:deny") { onChange(draft.withPermission(profile, tool.name, "deny")) }
						}
					}
				}
			}
			SettingsSaveButton("Save tool permissions", onSave)
		}
	}
}

@Composable
private fun PermissionChip(label: String, selected: Boolean, tag: String? = null, onClick: () -> Unit) {
	FilterChip(
		selected = selected,
		onClick = onClick,
		label = { Text(label) },
		modifier = if (tag == null) Modifier else Modifier.testTag(tag),
	)
}

@Composable
private fun MemoryStoreSettingsCard(
	draft: MemoryStoreDraft,
	onChange: (MemoryStoreDraft) -> Unit,
	onSave: () -> Unit,
) {
	QuietCard {
		Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
			Text("Long-term memory backend", style = MaterialTheme.typography.titleMedium)
			Text(
				"Where Clara stores embeddings and how confidently similar memories are merged.",
				style = MaterialTheme.typography.bodySmall,
				color = MaterialTheme.colorScheme.onSurfaceVariant,
			)
			SettingTextField("Memory user ID", draft.userId) { onChange(draft.copy(userId = it)) }
			SettingTextField("Memory collection", draft.collectionName) { onChange(draft.copy(collectionName = it)) }
			SettingTextField("Vector store provider", draft.vectorStoreProvider) {
				onChange(draft.copy(vectorStoreProvider = it))
			}
			OutlinedTextField(
				draft.vectorStoreConfig,
				{ onChange(draft.copy(vectorStoreConfig = it)) },
				modifier = Modifier.fillMaxWidth().testTag("Vector store config"),
				label = { Text("Vector store config") },
				supportingText = { Text("JSON object; secrets may be entered here only when replacing them") },
				textStyle = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace),
				minLines = 5,
			)

			Text("Embeddings", style = MaterialTheme.typography.titleMedium)
			SettingTextField("Embedder provider", draft.embedderProvider) { onChange(draft.copy(embedderProvider = it)) }
			SettingTextField("Embedding model", draft.embeddingModel) { onChange(draft.copy(embeddingModel = it)) }
			SettingTextField("Embedding base URL", draft.embeddingBaseUrl) { onChange(draft.copy(embeddingBaseUrl = it)) }
			SecretSettingField(
				label = "Embedding API key",
				value = draft.embeddingApiKey,
				configured = draft.embeddingApiKeyConfigured,
				onChange = { onChange(draft.copy(embeddingApiKey = it)) },
			)
			NumberField("Embedding dimensions", draft.embeddingDims) { onChange(draft.copy(embeddingDims = it)) }

			Text("Memory reasoning", style = MaterialTheme.typography.titleMedium)
			SettingTextField("Memory LLM provider", draft.llmProvider) { onChange(draft.copy(llmProvider = it)) }
			SettingTextField("Memory LLM model", draft.llmModel) { onChange(draft.copy(llmModel = it)) }
			SettingTextField("Memory LLM base URL", draft.llmBaseUrl) { onChange(draft.copy(llmBaseUrl = it)) }
			SecretSettingField(
				label = "Memory LLM API key",
				value = draft.llmApiKey,
				configured = draft.llmApiKeyConfigured,
				onChange = { onChange(draft.copy(llmApiKey = it)) },
			)
			SettingSwitch("Disable history", "Do not retain Mem0's internal change history", draft.disableHistory) {
				onChange(draft.copy(disableHistory = it))
			}
			SettingSwitch("Infer memories", "Let the memory service infer facts before storing", draft.infer) {
				onChange(draft.copy(infer = it))
			}
			DecimalField("Duplicate threshold", draft.duplicateThreshold) {
				onChange(draft.copy(duplicateThreshold = it))
			}
			SettingsSaveButton("Save memory backend", onSave)
		}
	}
}

@Composable
private fun AutomationSettingsCard(
	draft: AutomationDraft,
	onChange: (AutomationDraft) -> Unit,
	onSave: () -> Unit,
) {
	QuietCard {
		Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
			Text("Clara's own reflection", style = MaterialTheme.typography.titleMedium)
			Text(
				"Quiet background turns where Clara can connect ideas without interrupting you.",
				style = MaterialTheme.typography.bodySmall,
				color = MaterialTheme.colorScheme.onSurfaceVariant,
			)
			SettingSwitch("Enable reflection", "Run only after Clara has been idle", draft.genericEnabled) {
				onChange(draft.copy(genericEnabled = it))
			}
			NumberField("Reflection interval (ms)", draft.genericIntervalMs) {
				onChange(draft.copy(genericIntervalMs = it))
			}
			NumberField("Reflection idle time (ms)", draft.genericMinIdleMs) {
				onChange(draft.copy(genericMinIdleMs = it))
			}

			Text("Follow-up for you", style = MaterialTheme.typography.titleMedium)
			Text(
				"User-relevant follow-up turns after a shorter idle period.",
				style = MaterialTheme.typography.bodySmall,
				color = MaterialTheme.colorScheme.onSurfaceVariant,
			)
			SettingSwitch("Enable follow-up", "Let Clara surface useful next steps", draft.userEnabled) {
				onChange(draft.copy(userEnabled = it))
			}
			NumberField("Follow-up interval (ms)", draft.userIntervalMs) {
				onChange(draft.copy(userIntervalMs = it))
			}
			NumberField("Follow-up idle time (ms)", draft.userMinIdleMs) {
				onChange(draft.copy(userMinIdleMs = it))
			}

			Text("Tool intent", style = MaterialTheme.typography.titleMedium)
			SettingSwitch(
				"Intent guard",
				"Keep promised tool actions aligned with what Clara actually runs",
				draft.intentGuardEnabled,
			) { onChange(draft.copy(intentGuardEnabled = it)) }
			OutlinedTextField(
				draft.preTurnPhrases,
				{ onChange(draft.copy(preTurnPhrases = it)) },
				modifier = Modifier.fillMaxWidth().testTag("automation-pre-turn-phrases"),
				label = { Text("Phrases that imply tool use") },
				supportingText = { Text("One phrase per line") },
				minLines = 4,
			)
			OutlinedTextField(
				draft.postTurnPhrases,
				{ onChange(draft.copy(postTurnPhrases = it)) },
				modifier = Modifier.fillMaxWidth().testTag("automation-post-turn-phrases"),
				label = { Text("Promises that require a completed tool action") },
				supportingText = { Text("One phrase per line") },
				minLines = 4,
			)
			SettingsSaveButton("Save automation settings", onSave)
		}
	}
}

@Composable
private fun RuntimeSettingsCard(
	draft: RuntimeSettingsDraft,
	voiceChats: List<JsonObject>,
	audioInputs: List<AudioOutputChoice>,
	audioInputError: String?,
	audioOutputs: List<AudioOutputChoice>,
	audioOutputError: String?,
	apiKeyConfigured: Boolean,
	onChange: (RuntimeSettingsDraft) -> Unit,
	onSave: () -> Unit,
) {
	var choosingChat by remember { mutableStateOf(false) }
	if (choosingChat) AlertDialog(
		onDismissRequest = { choosingChat = false }, title = { Text("Voice chat") },
		text = { LazyColumn { items(voiceChats) { chat ->
			TextButton(onClick = { onChange(draft.copy(wakeSessionId = chat.string("id").orEmpty())); choosingChat = false }) {
				Text(chat.string("name") ?: "Untitled chat")
			}
		} } },
		confirmButton = { TextButton(onClick = { choosingChat = false }) { Text("Close") } },
	)
	var choosingInput by remember { mutableStateOf(false) }
	if (choosingInput) AlertDialog(
		onDismissRequest = { choosingInput = false },
		title = { Text("Clara's microphone") },
		text = { Column {
			TextButton(onClick = { onChange(draft.copy(audioInputDevice = "")); choosingInput = false }) { Text("System default") }
			audioInputs.forEach { input ->
				TextButton(enabled = input.available, onClick = { onChange(draft.copy(audioInputDevice = input.id)); choosingInput = false }) {
					Text(input.label + if (input.available) "" else " (unavailable)")
				}
			}
		} },
		confirmButton = { TextButton(onClick = { choosingInput = false }) { Text("Close") } },
	)
	var choosingOutput by remember { mutableStateOf(false) }
	if (choosingOutput) AlertDialog(
		onDismissRequest = { choosingOutput = false },
		title = { Text("Clara's audio output") },
		text = { Column {
			TextButton(onClick = { onChange(draft.copy(audioOutputDevice = "")); choosingOutput = false }) { Text("System default") }
			audioOutputs.forEach { output ->
				TextButton(enabled = output.available, onClick = { onChange(draft.copy(audioOutputDevice = output.id)); choosingOutput = false }) {
					Text(output.label + if (output.available) "" else " (unavailable)")
				}
			}
		} },
		confirmButton = { TextButton(onClick = { choosingOutput = false }) { Text("Close") } },
	)
	QuietCard {
		Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
			Text("Clara's voice", style = MaterialTheme.typography.titleMedium)
			Text("Playback uses the selected output connected to Clara's computer. Phone chat players use this phone.", style = MaterialTheme.typography.bodySmall)
			Button(onClick = { choosingOutput = true }) {
				Text(if (draft.audioOutputDevice.isEmpty()) "System default" else audioOutputs.find { it.id == draft.audioOutputDevice }?.label ?: "Selected output disconnected")
			}
			Text("Microphone on Clara", style = MaterialTheme.typography.titleSmall)
			Text("Listening tools use this microphone with Qwen3-ASR. Phone recordings use this phone. Enable wake listening below for hands-free commands.", style = MaterialTheme.typography.bodySmall)
			Button(onClick = { choosingInput = true }) {
				Text(if (draft.audioInputDevice.isEmpty()) "System default microphone" else audioInputs.find { it.id == draft.audioInputDevice }?.label ?: "Selected microphone disconnected")
			}
			audioInputError?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
			SettingSwitch("Listen for wake word", "Uses Clara's selected microphone and a CPU detector. After a wake, saves your command with up to two seconds of audio lead-in and sends it to the chosen chat. Save to apply.", draft.wakeEnabled) {
				onChange(draft.copy(wakeEnabled = it))
			}
			OutlinedTextField(draft.wakePhrase, { onChange(draft.copy(wakePhrase = it)) }, label = { Text("Wake phrase") }, singleLine = true, modifier = Modifier.fillMaxWidth())
			Button(onClick = { choosingChat = true }) {
				Text(voiceChats.find { it.string("id") == draft.wakeSessionId }?.string("name") ?: "Select voice chat")
			}
			OutlinedTextField(draft.wakeThreshold, { onChange(draft.copy(wakeThreshold = it)) }, label = { Text("Wake threshold (0.1-0.9)") }, supportingText = { Text("Lower detects more readily; raise if Clara wakes by mistake.") }, singleLine = true, modifier = Modifier.fillMaxWidth(), keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal))
			SettingSwitch("Automatically play generated speech", "Play each new clip once on Clara's selected output", draft.audioAutoPlay) {
				onChange(draft.copy(audioAutoPlay = it))
			}
			audioOutputError?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
			Text("Model and services", style = MaterialTheme.typography.titleMedium)
			Text(
				"These addresses are resolved by Clara on the box, not by this phone.",
				style = MaterialTheme.typography.bodySmall,
				color = MaterialTheme.colorScheme.onSurfaceVariant,
			)
			OutlinedTextField(
				draft.llmBaseUrl,
				{ onChange(draft.copy(llmBaseUrl = it)) },
				modifier = Modifier.fillMaxWidth(),
				label = { Text("LLM base URL") },
				singleLine = true,
			)
			OutlinedTextField(
				draft.llmApiKey,
				{ onChange(draft.copy(llmApiKey = it)) },
				modifier = Modifier.fillMaxWidth(),
				label = { Text("LLM API key") },
				placeholder = { Text(if (apiKeyConfigured) "Configured — leave blank to keep" else "Not configured") },
				visualTransformation = PasswordVisualTransformation(),
				singleLine = true,
			)
			OutlinedTextField(
				draft.defaultModel,
				{ onChange(draft.copy(defaultModel = it)) },
				modifier = Modifier.fillMaxWidth(),
				label = { Text("Default model") },
				singleLine = true,
			)
			OutlinedTextField(
				draft.urlSummarizerBaseUrl,
				{ onChange(draft.copy(urlSummarizerBaseUrl = it)) },
				modifier = Modifier.fillMaxWidth(),
				label = { Text("URL summarizer") },
				singleLine = true,
			)
			OutlinedTextField(
				draft.browserSearchBaseUrl,
				{ onChange(draft.copy(browserSearchBaseUrl = it)) },
				modifier = Modifier.fillMaxWidth(),
				label = { Text("Browser search") },
				singleLine = true,
			)
			NumberField("Activity heartbeat (ms)", draft.activityHeartbeatMs) {
				onChange(draft.copy(activityHeartbeatMs = it))
			}
			SettingSwitch("Daily soul update", "Let Clara maintain her identity each day", draft.soulUpdateEnabled) {
				onChange(draft.copy(soulUpdateEnabled = it))
			}
			SettingSwitch("Private phone connection", "Keep Clara's encrypted Pipe listener available", draft.pipeEnabled) {
				onChange(draft.copy(pipeEnabled = it))
			}
			NumberField("Pipe port", draft.pipePort) { onChange(draft.copy(pipePort = it)) }
			SettingsSaveButton("Save runtime settings", onSave)
		}
	}
}

@Composable
private fun ContextSettingsCard(
	draft: UserSettingsDraft,
	onChange: (UserSettingsDraft) -> Unit,
	onSave: () -> Unit,
) {
	QuietCard {
		Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
			Text("Working context", style = MaterialTheme.typography.titleMedium)
			Text(
				"Control how much conversation and long-term memory Clara brings into each turn. A non-zero context limit is trusted as model capacity when router metadata is temporarily unavailable.",
				style = MaterialTheme.typography.bodySmall,
				color = MaterialTheme.colorScheme.onSurfaceVariant,
			)
			NumberField("Trusted context limit override (0 = router)", draft.contextSize) {
				onChange(draft.copy(contextSize = it))
			}
			SettingSwitch(
				"Automatic compaction",
				"Compact on Core before the model runs out of context",
				draft.contextCompactionEnabled,
			) { onChange(draft.copy(contextCompactionEnabled = it)) }
			SettingTextField("Compaction model (blank = active model)", draft.contextCompactionModel) {
				onChange(draft.copy(contextCompactionModel = it))
			}
			NumberField("Context reserve (%)", draft.contextCompactionReservePercent) {
				onChange(draft.copy(contextCompactionReservePercent = it))
			}
			NumberField("Keep recent context (tokens)", draft.contextCompactionKeepRecentTokens) {
				onChange(draft.copy(contextCompactionKeepRecentTokens = it))
			}
			NumberField("Maximum summary tokens", draft.contextCompactionSummaryMaxTokens) {
				onChange(draft.copy(contextCompactionSummaryMaxTokens = it))
			}
			OutlinedTextField(
				draft.workspace,
				{ onChange(draft.copy(workspace = it)) },
				modifier = Modifier.fillMaxWidth(),
				label = { Text("Workspace") },
				singleLine = true,
			)
			SettingSwitch("Long-term memory", "Retrieve relevant memories for new turns", draft.memoryContextEnabled) {
				onChange(draft.copy(memoryContextEnabled = it))
			}
			NumberField("Memory results", draft.memoryLimit) { onChange(draft.copy(memoryLimit = it)) }
			DecimalField("Minimum relevance", draft.memoryMinScore) { onChange(draft.copy(memoryMinScore = it)) }
			NumberField("Maximum memory characters", draft.memoryMaxChars) { onChange(draft.copy(memoryMaxChars = it)) }
			NumberField("Memory timeout (ms)", draft.memoryTimeoutMs) { onChange(draft.copy(memoryTimeoutMs = it)) }
			SettingsSaveButton("Save context settings", onSave)
		}
	}
}

@Composable
private fun SettingsSaveButton(label: String, onClick: () -> Unit) {
	Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
		Button(onClick = onClick) { Text(label) }
	}
}

@Composable
private fun SettingSwitch(
	title: String,
	description: String,
	checked: Boolean,
	onChecked: (Boolean) -> Unit,
) {
	Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
		Column(Modifier.weight(1f)) {
			Text(title, style = MaterialTheme.typography.titleMedium)
			Text(description, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
		}
		Switch(checked = checked, onCheckedChange = onChecked)
	}
}

@Composable
internal fun SettingTextField(label: String, value: String, enabled: Boolean = true, onChange: (String) -> Unit) {
	OutlinedTextField(
		value,
		onChange,
		modifier = Modifier.fillMaxWidth().testTag(label),
		label = { Text(label) },
		enabled = enabled,
		singleLine = true,
	)
}

@Composable
private fun SecretSettingField(
	label: String,
	value: String,
	configured: Boolean,
	onChange: (String) -> Unit,
) {
	OutlinedTextField(
		value,
		onChange,
		modifier = Modifier.fillMaxWidth().testTag(label),
		label = { Text(label) },
		placeholder = { Text(if (configured) "Configured — leave blank to keep" else "Not configured") },
		visualTransformation = PasswordVisualTransformation(),
		singleLine = true,
	)
}

@Composable
private fun NumberField(label: String, value: String, onChange: (String) -> Unit) {
	OutlinedTextField(
		value,
		onChange,
		modifier = Modifier.fillMaxWidth().testTag(label),
		label = { Text(label) },
		keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
		singleLine = true,
	)
}

@Composable
private fun DecimalField(label: String, value: String, onChange: (String) -> Unit) {
	OutlinedTextField(
		value,
		onChange,
		modifier = Modifier.fillMaxWidth().testTag(label),
		label = { Text(label) },
		keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal),
		singleLine = true,
	)
}
