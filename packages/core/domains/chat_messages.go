package domains

import (
	"slices"
	"strings"

	chatcontext "github.com/aristath/go-chat-context"
	j "github.com/aristath/go-storage/jsonvalue"
)

// References stay alongside messages, never in provider JSON. Object identities
// preserve the active-input and transient protections through context selection.
type chatMessages struct {
	c                          *chatExecutionContext
	current, active, transient []any
	references                 map[*j.Object]any
	omitted                    float64
}

func newChatMessages(c *chatExecutionContext) *chatMessages {
	s := &chatMessages{c: c, references: map[*j.Object]any{}}
	s.current = append(s.current, values(c.assembled.Get("systemMessages"))...)
	clean := values(c.assembled.Get("cleanMessages"))
	refs := values(c.assembled.Get("references"))
	for index, value := range clean {
		if index < len(refs) {
			s.references[objectValue(value)] = refs[index]
		}
	}
	s.current = append(s.current, clean...)
	if c.assembled.Get("autonomous") == true {
		for _, value := range values(c.assembled.Get("autonomyInputIndices")) {
			s.active = append(s.active, clean[int(contextNumber(value))])
		}
	} else {
		for i := len(clean) - 1; i >= 0; i-- {
			message := objectValue(clean[i])
			if message.Get("role") == "user" && !chatcontext.RuntimeObservation(message) {
				image := false
				for _, part := range values(message.Get("content")) {
					image = image || strings.HasPrefix(stringValue(objectValue(part).Get("text")), "Tool image observation (not a new user instruction):")
				}
				if !image {
					s.active = append(s.active, message)
					break
				}
			}
		}
	}
	return s
}

func (s *chatMessages) append(messages []any, reference any, transient bool) {
	for _, value := range messages {
		if reference != nil {
			s.references[objectValue(value)] = reference
		}
	}
	s.current = append(s.current, messages...)
	if transient {
		s.transient = append(s.transient, messages...)
	}
}

func (s *chatMessages) bound(budget float64) error {
	jobs := j.New()
	if s.c.session != "" {
		for _, id := range chatcontext.OversizedCalls(s.current, budget) {
			value, err := s.c.h.jobCall(s.c.user, "latestCall", id, s.c.session)
			if err != nil {
				return err
			}
			if job := objectValue(value); job != nil {
				jobs.Set(stringValue(id), job.Get("id"))
			}
		}
	}
	bounded := chatcontext.BoundTools(s.current, jobs, budget)
	for index, changed := range values(bounded.Get("changed")) {
		if changed == true {
			message := objectValue(values(bounded.Get("messages"))[index])
			s.references[message] = s.references[objectValue(s.current[index])]
			s.current[index] = message
		}
	}
	return nil
}

func (s *chatMessages) prepare(window float64, tools []any, newThought bool) (*j.Object, error) {
	c := s.c
	if err := c.refresh(s.omitted, newThought); err != nil {
		return nil, err
	}
	frame, err := chatcontext.NewSystemContextFrame(c.frame)
	if err != nil {
		return nil, err
	}
	for _, value := range values(c.assembled.Get("systemMessages")) {
		message := objectValue(value)
		if message.Get("role") == "system" {
			message.Set("content", frame.Render("header", 0, false))
			break
		}
	}
	if err := s.bound(chatcontext.ResultContextBudget(window)); err != nil {
		return nil, err
	}
	reserved := chatcontext.Reserve(window, c.body.Get("maxTokens"))
	mandatory := append([]any{}, values(c.assembled.Get("systemMessages"))...)
	mandatory = append(mandatory, s.active...)
	mandatory = append(mandatory, s.transient...)
	if err := chatcontext.AssertBudget(mandatory, tools, window, reserved); err != nil {
		return nil, err
	}
	protected, identities, refs := []any{}, []any{}, []any{}
	first := map[*j.Object]int{}
	for index, value := range s.current {
		message := objectValue(value)
		identity, exists := first[message]
		if !exists {
			identity = index
			first[message] = index
		}
		identities = append(identities, float64(identity))
		ref := objectValue(s.references[message])
		refs = append(refs, ref)
		id := ref.Get("messageId")
		if slices.Contains(s.active, value) || slices.Contains(s.transient, value) || id != nil && (slices.Contains(values(c.assembled.Get("requestMessageIds")), id) || newThought && id == c.body.Get("newThoughtMessageId")) {
			protected = append(protected, float64(index))
		}
	}
	selected, err := c.h.selectSystemContext(c.ctx, c.user, j.New("frame", c.frame, "directory", c.directory, "sessionId", c.session, "settings", c.settings, "refreshObservations", true,
		"recallState", c.assembled.Get("recallState"), "messages", s.current, "options", j.New("tools", tools, "tokenLimit", window-chatcontext.Margin(window)-reserved, "protectedIndices", protected, "identities", identities, "references", refs, "recollections", c.assembled.Get("recollections"))))
	if err != nil {
		return nil, err
	}
	c.assembled.Set("recallState", selected.Get("recallState"))
	original := append(append([]any{}, s.current...), values(selected.Get("appended"))...)
	for index, value := range values(selected.Get("appended")) {
		s.references[objectValue(value)] = values(selected.Get("appendedReferences"))[index]
	}
	decode := func(index int, patch any) any {
		if selected.Has("headerIndex") && contextNumber(selected.Get("headerIndex")) == float64(index) && selected.Get("header") != nil {
			return selected.Get("header")
		}
		if index < 0 {
			return patch
		}
		message := objectValue(original[index])
		if patch != nil {
			projected := message.Copy().Merge(objectValue(patch))
			s.references[projected] = s.references[message]
			return projected
		}
		return message
	}
	wire := []any{}
	for at, index := range values(selected.Get("indices")) {
		wire = append(wire, decode(int(contextNumber(index)), values(selected.Get("messages"))[at]))
	}
	s.current = []any{}
	for _, index := range values(selected.Get("sourceIndices")) {
		s.current = append(s.current, decode(int(contextNumber(index)), nil))
	}
	s.omitted += contextNumber(selected.Get("omittedMessages"))
	return selected.Copy().Merge(j.New("messages", wire)), nil
}
