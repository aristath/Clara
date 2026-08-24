package clara.app.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Save
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import clara.app.system.data.ClaraRepository
import clara.app.ui.components.QuietCard
import kotlinx.serialization.json.JsonObject

private enum class SettingsSection(val label: String) {
	RUNTIME("Runtime"),
	CONTEXT("Context"),
	AUTOMATION("Automation"),
}

@Composable
fun SettingsScreen(repository: ClaraRepository) {
	var refresh by remember { mutableIntStateOf(0) }
	var loading by remember { mutableStateOf(true) }
	var error by remember { mutableStateOf<String?>(null) }
	var notice by remember { mutableStateOf<String?>(null) }
	var section by rememberSaveable { mutableStateOf(SettingsSection.RUNTIME) }
	var runtime by remember { mutableStateOf<RuntimeSettingsDraft?>(null) }
	var user by remember { mutableStateOf<UserSettingsDraft?>(null) }
	var automation by remember { mutableStateOf<AutomationDraft?>(null) }
	var apiKeyConfigured by remember { mutableStateOf(false) }

	LaunchedEffect(refresh) {
		loading = true
		error = null
		val result = repository.read("settings.get")
		val parsed = parseClaraSettings(result.getOrNull() as? JsonObject)
		if (parsed == null) {
			error = result.exceptionOrNull()?.message ?: "Clara returned settings in an unexpected format"
		} else {
			runtime = parsed.device.toRuntimeDraft()
			user = parsed.user.toDraft()
			automation = parsed.device.toAutomationDraft()
			apiKeyConfigured = parsed.device.llmApiKeyConfigured
		}
		loading = false
	}

	LazyColumn(
		modifier = Modifier.fillMaxSize().padding(horizontal = 16.dp).testTag("settings-list"),
		verticalArrangement = Arrangement.spacedBy(12.dp),
	) {
		item {
			Row(
				Modifier.fillMaxWidth().padding(top = 12.dp),
				verticalAlignment = Alignment.CenterVertically,
			) {
				Column(Modifier.weight(1f)) {
					Text("Settings", style = MaterialTheme.typography.headlineSmall)
					Text(
						"Clara's runtime and working context",
						color = MaterialTheme.colorScheme.onSurfaceVariant,
					)
				}
				IconButton(onClick = { refresh += 1 }, enabled = !loading) {
					Icon(Icons.Outlined.Refresh, contentDescription = "Refresh settings")
				}
			}
		}
		item {
			LazyRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
				items(SettingsSection.entries, key = { it.name }) { choice ->
					FilterChip(
						selected = section == choice,
						onClick = { section = choice },
						label = { Text(choice.label) },
					)
				}
			}
		}
		error?.let { message -> item { Text(message, color = MaterialTheme.colorScheme.error) } }
		notice?.let { message -> item { Text(message, color = MaterialTheme.colorScheme.primary) } }
		if (loading && runtime == null) {
			item {
				Column(Modifier.fillMaxWidth().padding(32.dp), horizontalAlignment = Alignment.CenterHorizontally) {
					CircularProgressIndicator()
					Text("Reading settings…", modifier = Modifier.padding(top = 12.dp))
				}
			}
		} else {
			when (section) {
				SettingsSection.RUNTIME -> runtime?.let { draft ->
					item {
						RuntimeSettingsCard(
							draft = draft,
							apiKeyConfigured = apiKeyConfigured,
							onChange = { runtime = it; notice = null },
							onSave = {
								val validation = runtime?.validationError()
								if (validation != null) {
									error = validation
								} else {
									val queued = repository.mutate("settings.update", runtime!!.mutationPayload())
									if (queued.isSuccess) {
										notice = "Runtime settings queued for Clara"
										error = null
										if (runtime!!.llmApiKey.isNotEmpty()) {
											apiKeyConfigured = true
											runtime = runtime!!.copy(llmApiKey = "")
										}
									} else error = queued.exceptionOrNull()?.message ?: "Could not queue settings"
								}
							},
						)
					}
				}
				SettingsSection.CONTEXT -> user?.let { draft ->
					item {
						ContextSettingsCard(
							draft = draft,
							onChange = { user = it; notice = null },
							onSave = {
								val validation = user?.validationError()
								if (validation != null) {
									error = validation
								} else {
									val queued = repository.mutate("settings.update", user!!.mutationPayload())
									if (queued.isSuccess) {
										notice = "Context settings queued for Clara"
										error = null
									} else error = queued.exceptionOrNull()?.message ?: "Could not queue settings"
								}
							},
						)
					}
				}
				SettingsSection.AUTOMATION -> automation?.let { draft ->
					item {
						AutomationSettingsCard(
							draft = draft,
							onChange = { automation = it; notice = null },
							onSave = {
								val validation = automation?.validationError()
								if (validation != null) {
									error = validation
								} else {
									val queued = repository.mutate("settings.update", automation!!.mutationPayload())
									if (queued.isSuccess) {
										notice = "Automation settings queued for Clara"
										error = null
									} else error = queued.exceptionOrNull()?.message ?: "Could not queue settings"
								}
							},
						)
					}
				}
			}
		}
		item { Spacer(Modifier.height(12.dp)) }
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
			Text("Clara's own reflection", style = MaterialTheme.typography.titleLarge)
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

			Text("Follow-up for you", style = MaterialTheme.typography.titleLarge)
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

			Text("Tool intent", style = MaterialTheme.typography.titleLarge)
			SettingSwitch(
				"Intent guard",
				"Keep promised tool actions aligned with what Clara actually runs",
				draft.intentGuardEnabled,
			) { onChange(draft.copy(intentGuardEnabled = it)) }
			OutlinedTextField(
				draft.preTurnPhrases,
				{ onChange(draft.copy(preTurnPhrases = it)) },
				modifier = Modifier.fillMaxWidth(),
				label = { Text("Phrases that imply tool use") },
				supportingText = { Text("One phrase per line") },
				minLines = 4,
			)
			OutlinedTextField(
				draft.postTurnPhrases,
				{ onChange(draft.copy(postTurnPhrases = it)) },
				modifier = Modifier.fillMaxWidth(),
				label = { Text("Promises that require a completed tool action") },
				supportingText = { Text("One phrase per line") },
				minLines = 4,
			)
			Button(onClick = onSave, modifier = Modifier.fillMaxWidth()) {
				Icon(Icons.Outlined.Save, contentDescription = null)
				Text("Save automation settings")
			}
		}
	}
}

@Composable
private fun RuntimeSettingsCard(
	draft: RuntimeSettingsDraft,
	apiKeyConfigured: Boolean,
	onChange: (RuntimeSettingsDraft) -> Unit,
	onSave: () -> Unit,
) {
	QuietCard {
		Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
			Text("Model and services", style = MaterialTheme.typography.titleLarge)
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
			Button(onClick = onSave, modifier = Modifier.fillMaxWidth()) {
				Icon(Icons.Outlined.Save, contentDescription = null)
				Text("Save runtime settings")
			}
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
			Text("Working context", style = MaterialTheme.typography.titleLarge)
			Text(
				"Control how much conversation and long-term memory Clara brings into each turn.",
				style = MaterialTheme.typography.bodySmall,
				color = MaterialTheme.colorScheme.onSurfaceVariant,
			)
			NumberField("Context size (tokens)", draft.contextSize) { onChange(draft.copy(contextSize = it)) }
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
			Button(onClick = onSave, modifier = Modifier.fillMaxWidth()) {
				Icon(Icons.Outlined.Save, contentDescription = null)
				Text("Save context settings")
			}
		}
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
