package clara.app.ui.components

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.UriHandler
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.mikepenz.markdown.m3.Markdown
import com.mikepenz.markdown.m3.markdownTypography
import com.mikepenz.markdown.model.NoOpImageTransformerImpl
import com.mikepenz.markdown.model.State
import com.mikepenz.markdown.model.markdownDimens
import com.mikepenz.markdown.model.markdownPadding
import com.mikepenz.markdown.model.parseMarkdownFlow
import org.intellij.markdown.flavours.gfm.GFMFlavourDescriptor
import org.intellij.markdown.parser.MarkdownParser
import java.net.URI
import java.util.Locale

internal data class ChatWebLink(
	val uri: String,
	val host: String,
	val encrypted: Boolean,
)

/** Chat Markdown is untrusted content; only explicit web URLs may leave Clara. */
internal fun parseChatWebLink(value: String): ChatWebLink? {
	if (value.isBlank() || value.length > MAX_CHAT_LINK_CHARS || value != value.trim() || value.any(Char::isISOControl)) return null
	val parsed = runCatching { URI(value) }.getOrNull() ?: return null
	val scheme = parsed.scheme?.lowercase(Locale.ROOT) ?: return null
	if (scheme != "https" && scheme != "http") return null
	if (!parsed.isAbsolute || parsed.isOpaque || parsed.rawUserInfo != null) return null
	val host = parsed.host?.trimEnd('.')?.takeIf(String::isNotBlank) ?: return null
	if (host.length > MAX_CHAT_LINK_HOST_CHARS || host.any { it.isWhitespace() || it.isISOControl() }) return null
	if (parsed.port !in -1..65_535) return null
	return ChatWebLink(parsed.toASCIIString(), host, scheme == "https")
}

/**
 * Clara's shared chat prose renderer. Parsing and rendering are provided by the
 * maintained multiplatform Markdown renderer; this wrapper only applies Clara's
 * compact message typography and retains the previous parsed frame while a
 * streaming reply is reparsed.
 */
@Composable
fun ChatMarkdown(
	content: String,
	modifier: Modifier = Modifier,
) {
	val flavour = remember { GFMFlavourDescriptor() }
	val parser = remember(flavour) { MarkdownParser(flavour) }
	// Never let untrusted Markdown cause an implicit network fetch. Chat images
	// enter Clara through the reviewed attachment pipeline instead.
	val imageTransformer = remember { NoOpImageTransformerImpl() }
	val platformUriHandler = LocalUriHandler.current
	var rendered by remember { mutableStateOf<State.Success?>(null) }
	var failedContent by remember { mutableStateOf<String?>(null) }
	var pendingLink by remember { mutableStateOf<ChatWebLink?>(null) }
	var blockedLink by remember { mutableStateOf(false) }
	var openFailed by remember { mutableStateOf(false) }
	val guardedUriHandler =
		remember(platformUriHandler) {
			object : UriHandler {
				override fun openUri(uri: String) {
					val link = parseChatWebLink(uri)
					if (link == null) blockedLink = true else pendingLink = link
				}
			}
		}

	LaunchedEffect(content, parser) {
		parseMarkdownFlow(content = content, flavour = flavour, parser = parser).collect { state ->
			when (state) {
				is State.Success -> {
					rendered = state
					failedContent = null
				}
				is State.Error -> failedContent = content
				is State.Loading -> Unit
			}
		}
	}

	val body = MaterialTheme.typography.bodyLarge.copy(
		color = MaterialTheme.colorScheme.onSurface,
		lineHeight = 23.sp,
	)
	val parsed = rendered
	if (parsed == null || failedContent == content) {
		Text(content, modifier = modifier, style = body)
		return
	}

	CompositionLocalProvider(LocalUriHandler provides guardedUriHandler) {
		Markdown(
			state = parsed,
			modifier = modifier.fillMaxWidth(),
			imageTransformer = imageTransformer,
			typography =
				markdownTypography(
					h1 = headingStyle(MaterialTheme.typography.headlineMedium),
					h2 = headingStyle(MaterialTheme.typography.headlineSmall),
					h3 = headingStyle(MaterialTheme.typography.titleLarge),
					h4 = headingStyle(MaterialTheme.typography.titleMedium),
					h5 = headingStyle(MaterialTheme.typography.titleSmall),
					h6 = headingStyle(MaterialTheme.typography.labelLarge),
					text = body,
					paragraph = body,
					ordered = body,
					bullet = body,
					list = body,
					code = MaterialTheme.typography.bodyMedium.copy(
						color = MaterialTheme.colorScheme.onSurface,
						fontFamily = FontFamily.Monospace,
					),
					inlineCode = body.copy(fontFamily = FontFamily.Monospace),
					quote = body.copy(
						color = MaterialTheme.colorScheme.onSurfaceVariant,
						fontStyle = FontStyle.Italic,
					),
					link = body.copy(
						color = MaterialTheme.colorScheme.primary,
						fontWeight = FontWeight.Medium,
						textDecoration = TextDecoration.Underline,
					),
					table = MaterialTheme.typography.bodyMedium.copy(color = MaterialTheme.colorScheme.onSurface),
				),
			padding =
				markdownPadding(
					block = 3.dp,
					list = 2.dp,
					listItemTop = 2.dp,
					listItemBottom = 2.dp,
					listIndent = 10.dp,
					codeBlock = PaddingValues(10.dp),
					blockQuote = PaddingValues(horizontal = 10.dp),
					blockQuoteText = PaddingValues(vertical = 3.dp),
				),
			dimens =
				markdownDimens(
					codeBackgroundCornerSize = 8.dp,
					blockQuoteThickness = 2.dp,
					tableCellPadding = 10.dp,
					tableCornerSize = 8.dp,
				),
		)
	}

	pendingLink?.let { link ->
		AlertDialog(
			onDismissRequest = { pendingLink = null },
			title = { Text("Open ${link.host}?") },
			text = {
				Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
					Text("This link came from chat content. Check the address before opening it in another app.")
					if (!link.encrypted) {
						Text("This website does not use an encrypted HTTPS connection.", color = MaterialTheme.colorScheme.error)
					}
					SelectionContainer { Text(link.uri, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace) }
				}
			},
			confirmButton = {
				TextButton(onClick = {
					pendingLink = null
					if (runCatching { platformUriHandler.openUri(link.uri) }.isFailure) openFailed = true
				}) { Text("Open link") }
			},
			dismissButton = { TextButton(onClick = { pendingLink = null }) { Text("Cancel") } },
		)
	}
	if (blockedLink || openFailed) {
		AlertDialog(
			onDismissRequest = { blockedLink = false; openFailed = false },
			title = { Text(if (blockedLink) "Link blocked" else "Couldn’t open link") },
			text = {
				Text(
					if (blockedLink) "Clara opens only explicit HTTP or HTTPS links from untrusted chat content."
					else "Android could not find an app that can safely open this web link.",
				)
			},
			confirmButton = {
				TextButton(onClick = { blockedLink = false; openFailed = false }) { Text("OK") }
			},
		)
	}
}

@Composable
private fun headingStyle(base: TextStyle): TextStyle =
	base.copy(
		color = MaterialTheme.colorScheme.onSurface,
		fontWeight = FontWeight.SemiBold,
	)

private const val MAX_CHAT_LINK_CHARS = 4_096
private const val MAX_CHAT_LINK_HOST_CHARS = 253
