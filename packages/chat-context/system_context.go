package chatcontext

import (
	"errors"
)

// SystemContextFrame retains the template and provider snapshot across all
// omission-budget passes. Callers never render participant text as instructions.
type SystemContextFrame struct {
	Template     *ContextTemplate
	Values       *Object
	Omitted      float64
	RecallStatus string
	NewThought   bool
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
	return &SystemContextFrame{Template: compiled, Values: object(snapshot.Get("values")), Omitted: omitted, RecallStatus: text(snapshot.Get("recallStatus")), NewThought: truth(snapshot.Get("newThought"))}, nil
}

func (f *SystemContextFrame) renderValues(omitted float64) *Object {
	return f.Values.Copy().Merge(New("OMITTED_MESSAGES", f.Omitted+omitted, "NEW_THOUGHT", f.NewThought, "RECALL_STATUS", f.RecallStatus))
}
func (f *SystemContextFrame) Render(part string, omitted float64) string {
	return f.Template.Render(f.renderValues(omitted), part)
}

// Project renders and selects together, including runtime and new-thought
// controls, so every omission notice and compact catalogue fits the same budget.
// Returned indices still identify the original source messages.
func (f *SystemContextFrame) Project(input []any, options *Object) (*Object, error) {
	return f.project(input, options, nil)
}

func (f *SystemContextFrame) ProjectCounted(input []any, options *Object, count TokenCounter) (*Object, error) {
	if count == nil {
		return nil, errors.New("A model tokenizer is required for context selection")
	}
	return f.project(input, options, count)
}

func (f *SystemContextFrame) project(input []any, options *Object, count TokenCounter) (*Object, error) {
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
	omitted := float64(0)
	for step := 0; step <= len(messages)+2; step++ {
		header.Set("content", f.Render("header", omitted))
		layout := f.Template.Layout(f.renderValues(omitted))
		selected, err := rolling(messages, options.Copy().Merge(New("layout", layout, "formats", f.Template.Formats(), "stableRecollections", true)), count)
		if err != nil {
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

			}
		}
		return selected.Merge(New("headerIndex", float64(headerIndex), "header", header.Copy())), nil
	}
	return nil, errors.New("Context template omission notice did not stabilize")
}
