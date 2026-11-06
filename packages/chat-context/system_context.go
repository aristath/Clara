package chatcontext

import (
	"errors"
	"strings"
)

// SystemContextFrame retains the template and provider snapshot across all
// omission-budget passes. Callers never render participant text as instructions.
type SystemContextFrame struct {
	Template                     *ContextTemplate
	Values                       *Object
	Topic, Images, CompactImages string
	Omitted                      float64
	NewThought                   bool
}

func NewSystemContextFrame(snapshot *Object) (*SystemContextFrame, error) {
	template := object(snapshot.Get("template"))
	compiled, err := CompileContextTemplate(text(template.Get("text")), object(template.Get("source")))
	if err != nil {
		return nil, err
	}
	omitted := number(snapshot.Get("omittedMessages"))
	if !finite(omitted) {
		omitted = 0
	}
	return &SystemContextFrame{Template: compiled, Values: object(snapshot.Get("values")), Topic: text(snapshot.Get("topic")), Images: text(snapshot.Get("images")), CompactImages: text(snapshot.Get("compactImages")), Omitted: omitted, NewThought: truth(snapshot.Get("newThought"))}, nil
}

func (f *SystemContextFrame) Render(part string, omitted float64, compact bool) string {
	values := f.Values.Copy().Merge(New("OMITTED_MESSAGES", f.Omitted+omitted))
	if part == "newThought" {
		// The editable new-thought section does not receive omission counters.
		return f.Template.Render(f.Values, part)
	}
	rendered := f.Template.Render(values, part)
	if part != "" && part != "header" {
		return rendered
	}
	images := f.Images
	if compact {
		images = f.CompactImages
	}
	pieces := []string{}
	for _, piece := range []string{rendered, f.Topic, images} {
		if piece != "" {
			pieces = append(pieces, piece)
		}
	}
	return strings.Join(pieces, "\n\n")
}

// Project renders and selects together, including runtime and new-thought
// controls, so every omission notice and compact catalogue fits the same budget.
// Returned indices still identify the original source messages.
func (f *SystemContextFrame) Project(input []any, options *Object) (*Object, error) {
	messages := append([]any{}, input...)
	headerIndex := -1
	for i, message := range messages {
		if object(message).Get("role") == "system" {
			headerIndex = i
			messages[i] = object(message).Copy()
			break
		}
	}
	if headerIndex < 0 {
		return nil, errors.New("Context template requires a leading system message")
	}
	header := object(messages[headerIndex])
	var control *Object
	if f.NewThought {
		if content := f.Render("newThought", 0, false); content != "" {
			control = New("role", "system", "name", "clara_control", "content", content)
		}
	}
	omitted, compact := float64(0), false
	for step := 0; step <= len(messages)+2; step++ {
		header.Set("content", f.Render("header", omitted, compact))
		all := append([]any{}, messages...)
		protected := append([]any{}, array(options.Get("protectedIndices"))...)
		if current := f.Render("runtime", omitted, false); current != "" {
			protected = append(protected, float64(len(all)))
			all = append(all, wireObservation(New("kind", "context_state", "content", current)))
		}
		if control != nil {
			all = append(all, control)
		}
		selected, err := Rolling(all, options.Copy().Merge(New("protectedIndices", protected)))
		if err != nil {
			if !compact && f.CompactImages != "" && err.Error() == "System instructions, tools and the current request exceed the rolling context budget" {
				compact = true
				continue
			}
			return nil, err
		}
		if number(selected.Get("omittedMessages")) != omitted {
			omitted = number(selected.Get("omittedMessages"))
			continue
		}
		projected, indices := array(selected.Get("messages")), array(selected.Get("indices"))
		for at, value := range indices {
			index := int(number(value))
			if index == headerIndex {
				// The assembled header is a new snapshot even when Rolling reuses it.
				if projected[at] == nil {
					projected[at] = header.Copy()
				}
			} else if index >= len(messages) {
				if projected[at] == nil {
					projected[at] = all[index]
				}
				indices[at] = float64(-1)
			}
		}
		sources := []any{}
		for _, value := range array(selected.Get("sourceIndices")) {
			if number(value) < float64(len(messages)) {
				sources = append(sources, value)
			}
		}
		return selected.Merge(New("sourceIndices", sources, "headerIndex", float64(headerIndex), "header", header.Copy())), nil
	}
	return nil, errors.New("Context template omission notice did not stabilize")
}
