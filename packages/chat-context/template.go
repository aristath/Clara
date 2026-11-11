package chatcontext

import (
	"crypto/sha256"
	_ "embed"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"path/filepath"
	"regexp"
	"strings"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"golang.org/x/text/encoding/unicode"
)

//go:embed context-templates.json
var contextTemplateConfig []byte

var templateRegistry = func() *Object {
	value, err := j.Decode(contextTemplateConfig)
	if err != nil {
		panic(err)
	}
	return object(value)
}()
var templateTokens = regexp.MustCompile(`\{\{([\s\S]*?)\}\}`)
var templateName = regexp.MustCompile(`^[A-Z][A-Z0-9_]*$`)

type templateToken struct {
	start, end int
	marker     byte
	name       string
}

// ContextTemplate is a single validated snapshot, reused when re-budgeting.
// Substitutions are data; they never introduce new template instructions.
type ContextTemplate struct {
	Text   string
	Source *Object
	tokens []templateToken
}

func CompileContextTemplate(content string, source *Object) (*ContextTemplate, error) {
	known := map[string]bool{}
	for _, name := range array(templateRegistry.Get("placeholders")) {
		known[text(name)] = true
	}
	result := &ContextTemplate{Text: content, Source: source}
	stack, boundary := []string{}, -1
	invalid := func(message string, at int) error {
		return fmt.Errorf("Invalid context template %s:%d: %s", text(source.Get("path")), strings.Count(content[:at], "\n")+1, message)
	}
	for _, at := range templateTokens.FindAllStringSubmatchIndex(content, -1) {
		raw := content[at[2]:at[3]]
		token := templateToken{start: at[0], end: at[1], name: raw}
		if raw != "" && strings.ContainsRune("!#^/", rune(raw[0])) {
			token.marker, token.name = raw[0], raw[1:]
		}
		if !templateName.MatchString(token.name) {
			return nil, invalid("Invalid placeholder "+content[token.start:token.end], token.start)
		}
		result.tokens = append(result.tokens, token)
		if token.marker == '!' {
			continue
		}
		if !known[token.name] {
			return nil, invalid("Unknown placeholder "+content[token.start:token.end]+"; read docs/context.md", token.start)
		}
		switch {
		case token.name == "CHAT_MESSAGES":
			if token.marker != 0 || len(stack) != 0 || boundary >= 0 {
				return nil, invalid("CHAT_MESSAGES must appear exactly once, outside sections", token.start)
			}
			boundary = token.start
		case token.marker == '#' || token.marker == '^':
			stack = append(stack, token.name)
		case token.marker == '/':
			if len(stack) == 0 || stack[len(stack)-1] != token.name {
				return nil, invalid("Unmatched section "+content[token.start:token.end], token.start)
			}
			stack = stack[:len(stack)-1]
		}
	}
	if len(stack) > 0 {
		return nil, invalid("Unclosed section "+stack[len(stack)-1], len(content))
	}
	remainder := templateTokens.ReplaceAllString(content, "")
	if strings.Contains(remainder, "{{") || strings.Contains(remainder, "}}") {
		return nil, invalid("Unclosed placeholder delimiters", 0)
	}
	return result, nil
}

// UsesPrefix reports referenced data and section names, excluding comments.
func (t *ContextTemplate) UsesPrefix(prefix string) bool {
	for _, token := range t.tokens {
		if token.marker != '!' && strings.HasPrefix(token.name, prefix) {
			return true
		}
	}
	return false
}

// Layout follows the file in order. Message blocks declare message boundaries;
// scalar sections are ordinary conditions and never move their contents.
func (t *ContextTemplate) Layout(values *Object) []any {
	result := []any{}
	enabled := []bool{true}
	definition := 0
	kind := "header"
	jsonParents := []string{}
	var output strings.Builder
	flush := func() {
		if content := trim(output.String()); content != "" {
			result = append(result, New("kind", kind, "content", content))
		}
		output.Reset()
	}
	cursor := 0
	for _, token := range t.tokens {
		active := enabled[len(enabled)-1] && definition == 0
		if active {
			output.WriteString(t.Text[cursor:token.start])
		}
		cursor = token.end
		if token.marker == '#' || token.marker == '^' {
			if strings.HasPrefix(token.name, "FORMAT_") {
				definition++
			}
			structural := strings.HasPrefix(token.name, "MESSAGE_")
			if active && structural {
				flush()
				kind = token.name
			}
			if active && token.name == "JSON" {
				jsonParents = append(jsonParents, output.String())
				output.Reset()
			}
			present := truth(values.Get(token.name))
			if structural || token.name == "JSON" {
				present = true
			}
			if token.marker == '^' {
				present = !present
			}
			enabled = append(enabled, enabled[len(enabled)-1] && present)
		} else if token.marker == '/' {
			enabled = enabled[:len(enabled)-1]
			if token.name == "JSON" && enabled[len(enabled)-1] && definition == 0 {
				encoded := runtimeJSON(output.String())
				output.Reset()
				output.WriteString(jsonParents[len(jsonParents)-1])
				jsonParents = jsonParents[:len(jsonParents)-1]
				output.WriteString(encoded)
			}
			if strings.HasPrefix(token.name, "FORMAT_") {
				definition--
			}
			if strings.HasPrefix(token.name, "MESSAGE_") && enabled[len(enabled)-1] && definition == 0 {
				flush()
				kind = "system"
			}
		} else if active {
			if token.marker == '!' {
				output.WriteString("{{" + token.name + "}}")
			} else if token.name == "CHAT_MESSAGES" || token.name == "RECALLED_MEMORIES" || token.name == "INNER_REFLECTIONS" || token.name == "RECOVERY_OBSERVATIONS" {
				flush()
				result = append(result, New("kind", token.name))
				kind = "system"
			} else if value := values.Get(token.name); value != nil {
				output.WriteString(j.String(value))
			}
		}
	}
	if enabled[len(enabled)-1] && definition == 0 {
		output.WriteString(t.Text[cursor:])
	}
	flush()
	return result
}

func (t *ContextTemplate) Render(values *Object, part string) string {
	kind := part
	switch part {
	case "", "header":
		kind = "header"
	case "runtime":
		kind = "MESSAGE_RUNTIME"
	case "conversationNote":
		kind = "MESSAGE_NOTE"
	case "newThought":
		kind = "MESSAGE_CONTINUATION"
	}
	pieces := []string{}
	for _, value := range t.Layout(values) {
		item := object(value)
		if part == "text" || item.Get("kind") == kind {
			if content := text(item.Get("content")); content != "" {
				pieces = append(pieces, content)
			}
		}
	}
	return strings.Join(pieces, "\n\n")
}

// Formats are definitions in the same file, not an additional instruction source.
func (t *ContextTemplate) Formats() *Object {
	result := New()
	for i, token := range t.tokens {
		if token.marker != '#' || !strings.HasPrefix(token.name, "FORMAT_") {
			continue
		}
		depth := 1
		for _, end := range t.tokens[i+1:] {
			if end.marker == '#' || end.marker == '^' {
				depth++
			} else if end.marker == '/' {
				depth--
			}
			if depth == 0 {
				result.Set(token.name, t.Text[token.end:end.start])
				break
			}
		}
	}
	return result
}

func FormatContext(formats *Object, name string, data *Object) string {
	source := text(formats.Get(name))
	if source == "" {
		return ""
	}
	compiled, err := CompileContextTemplate(source, New("path", name))
	if err != nil {
		return ""
	}
	return compiled.Render(data, "text")
}

func LoadContextTemplate(dataRoot, appRoot, mode string) (*ContextTemplate, error) {
	if mode == "" {
		mode = "chat"
	}
	filename := text(object(templateRegistry.Get("files")).Get(mode))
	if filename == "" {
		return nil, fmt.Errorf("Unknown context mode %s", mode)
	}
	read := func(path string) ([]byte, error) {
		file, _, err := storage.OpenReadFile(path)
		if err != nil {
			return nil, err
		}
		defer file.Close()
		return io.ReadAll(file)
	}
	path, kind := filepath.Join(dataRoot, filename), "override"
	content, err := read(path)
	if errors.Is(err, fs.ErrNotExist) {
		path, kind = filepath.Join(appRoot, "data", filename), "default"
		content, err = read(path)
		if err != nil {
			return nil, fmt.Errorf("Cannot read default context template %s: %w", path, err)
		}
	} else if err != nil {
		return nil, fmt.Errorf("Cannot read context template %s: %w", path, err)
	}
	decoded, _ := unicode.UTF8.NewDecoder().Bytes(content)
	return CompileContextTemplate(string(decoded), New("kind", kind, "path", path, "sha256", fmt.Sprintf("%x", sha256.Sum256(decoded))))
}
