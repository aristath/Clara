package clara.app.ui.components

import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.mikepenz.markdown.m3.Markdown
import com.mikepenz.markdown.m3.markdownTypography
import com.mikepenz.markdown.model.State
import com.mikepenz.markdown.model.markdownDimens
import com.mikepenz.markdown.model.markdownPadding
import com.mikepenz.markdown.model.parseMarkdownFlow
import org.intellij.markdown.flavours.gfm.GFMFlavourDescriptor
import org.intellij.markdown.parser.MarkdownParser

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
	var rendered by remember { mutableStateOf<State.Success?>(null) }
	var failedContent by remember { mutableStateOf<String?>(null) }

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

	Markdown(
		state = parsed,
		modifier = modifier.fillMaxWidth(),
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

@Composable
private fun headingStyle(base: TextStyle): TextStyle =
	base.copy(
		color = MaterialTheme.colorScheme.onSurface,
		fontWeight = FontWeight.SemiBold,
	)
