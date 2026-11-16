package chatcontext

import (
	"errors"
	"strings"
)

func imageObservation(m *Object) bool {
	if m.Get("name") == "clara_image" {
		return true
	}
	if m.Get("role") != "user" {
		return false
	}
	for _, v := range array(m.Get("content")) {
		p := object(v)
		if p.Get("type") == "text" && strings.HasPrefix(text(p.Get("text")), "Tool image observation (not a new user instruction):") {
			return true
		}
	}
	return false
}

type contextGroup struct {
	messages, originals []any
	indices             []int
	projectedIndices    []int
	protected, retained bool
	cost                float64
	messageID           any
}
type projected struct {
	message         *Object
	index           int
	changed         bool
	memoryReference *Object
	afterToolCallID string
}

// A canonical assistant row can contain several tool cycles. Keep evidence
// after the tool result that introduced it even as that row gains later cycles.
func appendRecollection(out []projected, block projected, toolID string) []projected {
	block.afterToolCallID = toolID
	if toolID != "" {
		for i, p := range out {
			if p.message.Get("role") != "tool" || p.message.Get("tool_call_id") != toolID {
				continue
			}
			at := i + 1
			for at < len(out) && (imageObservation(out[at].message) || out[at].memoryReference != nil && out[at].afterToolCallID == toolID) {
				at++
			}
			out = append(out, projected{})
			copy(out[at+1:], out[at:])
			out[at] = block
			return out
		}
	}
	return append(out, block)
}

// Rolling selects whole source/tool groups. It never changes the supplied messages.
func Rolling(messages []any, options *Object) (*Object, error) {
	return rolling(messages, options, nil)
}

// TokenCounter measures the complete chat prompt, including its tools/template.
type TokenCounter func(messages, tools []any) (float64, error)

func RollingCounted(messages []any, options *Object, count TokenCounter) (*Object, error) {
	if count == nil {
		return nil, errors.New("A model tokenizer is required for context selection")
	}
	return rolling(messages, options, count)
}

func rolling(messages []any, options *Object, count TokenCounter) (*Object, error) {
	limit := number(options.Get("tokenLimit"))
	if !finite(limit) || limit <= 0 {
		return nil, errors.New("Invalid rolling context budget")
	}
	refs := array(options.Get("references"))
	identities := array(options.Get("identities"))
	identity := func(index int) any {
		if index < len(identities) {
			return identities[index]
		}
		return index
	}
	recollections := map[int]bool{}
	for _, v := range array(options.Get("recollectionIndices")) {
		recollections[int(number(v))] = true
	}
	reference := func(index int) *Object {
		if index < len(refs) {
			return object(refs[index])
		}
		return nil
	}
	protected := map[int]bool{}
	for _, v := range array(options.Get("protectedIndices")) {
		protected[int(number(v))] = true
	}
	memories := map[any][]any{}
	for _, v := range array(options.Get("recollections")) {
		pair := array(v)
		if len(pair) == 2 {
			memories[pair[0]] = array(pair[1])
		}
	}
	indices := []int{}
	latest := -1
	for i, v := range messages {
		m := object(v)
		if recollection(m) || recollections[i] {
			continue
		}
		indices = append(indices, i)
		if m.Get("role") == "user" && !imageObservation(m) && !RuntimeObservation(m) {
			latest = i
		}
	}
	groups := []*contextGroup{}
	for at := 0; at < len(indices); at++ {
		index := indices[at]
		g := &contextGroup{retained: true, messages: []any{}, originals: []any{messages[index]}, indices: []int{index}, messageID: reference(index).Get("messageId")}
		toolGroup := len(array(object(messages[index]).Get("tool_calls"))) > 0 && object(messages[index]).Get("role") == "assistant"
		for at+1 < len(indices) {
			nextIndex := indices[at+1]
			next := object(messages[nextIndex])
			a, b := reference(index), reference(nextIndex)
			same := a != nil && b != nil && a.Get("sessionId") == b.Get("sessionId") && a.Get("messageId") == b.Get("messageId")
			if !same && !(toolGroup && (next.Get("role") == "tool" || imageObservation(next))) {
				break
			}
			at++
			g.indices = append(g.indices, nextIndex)
			g.originals = append(g.originals, next)
			toolGroup = toolGroup || next.Get("role") == "assistant" && len(array(next.Get("tool_calls"))) > 0
		}
		for i, v := range g.originals {
			original := object(v)
			m := archived(original)
			s, isText := m.Get("content").(string)
			if !(m.Get("role") == "assistant" && len(array(m.Get("tool_calls"))) == 0 && reasoning(m) == "" && isText && trim(s) == "") {
				g.messages = append(g.messages, m)
				g.projectedIndices = append(g.projectedIndices, g.indices[i])
			}
			role := original.Get("role")
			if ((role == "system" || role == "developer") && !RuntimeObservation(original)) || latest >= 0 && identity(g.indices[i]) == identity(latest) || protected[g.indices[i]] {
				g.protected = true
			}
		}
		if count == nil {
			g.cost = Estimate(g.messages, nil, "safety")
		}
		groups = append(groups, g)
	}
	tools := array(options.Get("tools"))
	if count != nil {
		return selectCounted(messages, groups, memories, tools, limit, count, options)
	}
	toolsCost := Estimate(nil, tools, "safety")
	essential := toolsCost
	for _, g := range groups {
		if g.protected {
			essential += g.cost
		}
	}
	tooLarge := errors.New("System instructions, tools and the current request exceed the rolling context budget")
	if essential >= limit {
		return nil, tooLarge
	}
	render := func() ([]projected, []any, float64) {
		out := []projected{}
		omissions := []any{}
		seen := map[string]string{}
		cost := toolsCost
		for _, g := range groups {
			if !g.retained {
				continue
			}
			for i, v := range g.messages {
				index := g.projectedIndices[i]
				out = append(out, projected{message: object(v), index: index, changed: object(v) != object(messages[index])})
			}
			cost += g.cost
			if len(g.messages) == 0 || g.messageID == nil {
				continue
			}
			if options.Get("stableRecollections") == true {
				continue
			}
			for _, v := range memories[g.messageID] {
				m := object(v)
				id, version := text(m.Get("id")), RecollectionKey(m)
				if seen[id] == version {
					continue
				}
				block := Recollection(g.messageID, m)
				blockCost := Estimate([]any{block}, nil, "safety")
				own := g.cost
				if g.protected {
					own = 0
				}
				if essential+own+blockCost >= limit {
					omissions = append(omissions, New("messageId", g.messageID, "memoryId", m.Get("id"), "reason", "context_window"))
					continue
				}
				out = appendRecollection(out, projected{message: block, index: -1, memoryReference: New("messageId", g.messageID, "memoryId", m.Get("id"))}, text(m.Get("afterToolCallId")))
				cost += blockCost
				seen[id] = version
			}
		}
		out, prefixOmissions := stableContextPrefix(out, options, -1)
		for _, p := range out {
			if p.message.Get("name") == "conversation_note" || options.Get("stableRecollections") == true && p.memoryReference != nil {
				cost += Estimate([]any{p.message}, nil, "safety")
			}
		}
		return out, append(omissions, prefixOmissions...), cost
	}
	current, omissions, cost := render()
	omitted := 0
	for _, g := range groups {
		if cost < limit {
			break
		}
		if g.protected {
			continue
		}
		g.retained = false
		omitted += len(g.messages)
		if len(memories[g.messageID]) > 0 {
			current, omissions, cost = render()
		} else {
			cost -= g.cost
		}
	}
	current, omissions, cost = render()
	if cost >= limit {
		cost = toolsCost
		for _, g := range groups {
			if g.retained {
				cost += g.cost
			}
		}
		selected := []projected{}
		for _, p := range current {
			if recollection(p.message) {
				blockCost := Estimate([]any{p.message}, nil, "safety")
				if cost+blockCost >= limit {
					omissions = append(omissions, p.memoryReference.Copy().Merge(New("reason", "context_window")))
					continue
				}
				cost += blockCost
			}
			selected = append(selected, p)
		}
		current = selected
	}
	output, responses, sourceIndices, outputIndices, memoryRefs := []any{}, []any{}, []any{}, []any{}, []any{}
	for _, p := range current {
		output = append(output, p.message)
		if p.index < 0 || p.changed {
			responses = append(responses, p.message)
		} else {
			responses = append(responses, nil)
		}
		outputIndices = append(outputIndices, p.index)
		memoryRefs = append(memoryRefs, p.memoryReference)
	}
	for _, g := range groups {
		if g.retained {
			for _, index := range g.indices {
				sourceIndices = append(sourceIndices, index)
			}
		}
	}
	cost = Estimate(output, tools, "safety")
	if cost >= limit {
		return nil, tooLarge
	}
	return New("messages", responses, "omittedMessages", omitted, "safetyTokens", cost, "memoryOmissions", omissions, "sourceIndices", sourceIndices, "indices", outputIndices, "recollectionReferences", memoryRefs), nil
}
