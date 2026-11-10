package chatcontext

import "errors"

// Selection always measures complete candidate prompts. Costs are not additive:
// templates and token boundaries can change when a source or memory is removed.
func selectCounted(messages []any, groups []*contextGroup, memories map[any][]any, tools []any, limit float64, count TokenCounter, options *Object) (*Object, error) {
	optional := []*contextGroup{}
	for _, g := range groups {
		if !g.protected {
			optional = append(optional, g)
		}
	}
	memoryLimit := -1
	render := func() ([]projected, []any) {
		out, omissions := []projected{}, []any{}
		seen := map[string]string{}
		memoryIndex := 0
		for _, g := range groups {
			if !g.retained {
				continue
			}
			for at, v := range g.messages {
				index := g.projectedIndices[at]
				out = append(out, projected{message: object(v), index: index, changed: object(v) != object(messages[index])})
			}
			if len(g.messages) == 0 || g.messageID == nil {
				continue
			}
			if options.Get("stableRecollections") == true {
				continue
			}
			for _, value := range memories[g.messageID] {
				m := object(value)
				id, version := text(m.Get("id")), RecollectionKey(m)
				if seen[id] == version {
					continue
				}
				seen[id] = version
				ref := New("messageId", g.messageID, "memoryId", m.Get("id"))
				if memoryLimit >= 0 && memoryIndex >= memoryLimit {
					omissions = append(omissions, ref.Copy().Merge(New("reason", "context_window")))
				} else {
					out = appendRecollection(out, projected{message: Recollection(g.messageID, m), index: -1, memoryReference: ref}, text(m.Get("afterToolCallId")))
				}
				memoryIndex++
			}
		}
		out, prefixOmissions := stableContextPrefix(out, options, memoryLimit)
		return out, append(omissions, prefixOmissions...)
	}
	measure := func() (float64, error) {
		out, _ := render()
		wire := make([]any, 0, len(out))
		for _, p := range out {
			wire = append(wire, p.message)
		}
		return count(wire, tools)
	}
	historyDropped := 0
	setDropped := func(n int) {
		if n < historyDropped {
			n = historyDropped
		}
		for at, g := range optional {
			g.retained = at >= n
		}
	}
	// The history allowance excludes instructions, memory, notes and tool schemas.
	// Count complete source/tool groups with the provider's real chat template.
	if budget := number(options.Get("historyTokenLimit")); options.Has("historyTokenLimit") && finite(budget) && budget >= 0 {
		measureHistory := func() (float64, error) {
			wire := []any{}
			for _, g := range groups {
				if !g.retained {
					continue
				}
				for _, m := range g.messages {
					if role := object(m).Get("role"); role != "system" && role != "developer" || g.messageID != nil {
						wire = append(wire, m)
					}
				}
			}
			if len(wire) == 0 {
				return 0, nil
			}
			return count(wire, nil)
		}
		n, err := measureHistory()
		if err != nil {
			return nil, err
		}
		if n > budget {
			low, high := 0, len(optional)
			for low < high {
				mid := (low + high) / 2
				setDropped(mid)
				n, err := measureHistory()
				if err != nil {
					return nil, err
				}
				if n <= budget {
					high = mid
				} else {
					low = mid + 1
				}
			}
			historyDropped = low
			setDropped(low)
			// Check the selected boundary too. Templates need not have perfectly
			// additive costs; only protected current work may exceed this target.
			for historyDropped < len(optional) {
				n, err := measureHistory()
				if err != nil {
					return nil, err
				}
				if n <= budget {
					break
				}
				historyDropped++
				setDropped(historyDropped)
			}
		}
	}
	tokens, err := measure()
	if err != nil {
		return nil, err
	}
	if tokens >= limit {
		// First establish that the protected sources themselves can fit.
		setDropped(len(optional))
		memoryLimit = 0
		essential, err := measure()
		if err != nil {
			return nil, err
		}
		if essential >= limit {
			return nil, errors.New("System instructions, tools and the current request exceed the rolling context budget")
		}
		memoryLimit = -1
		tokens, err = measure()
		if err != nil {
			return nil, err
		}
		if tokens < limit {
			// Find a suffix of whole optional groups that fits. Each candidate is
			// independently tokenized; the selected candidate is checked again below.
			low, high := 0, len(optional)
			for low < high {
				mid := (low + high) / 2
				setDropped(mid)
				n, err := measure()
				if err != nil {
					return nil, err
				}
				if n < limit {
					high = mid
				} else {
					low = mid + 1
				}
			}
			setDropped(low)
		} else {
			// Protected sources fit, but their recalled memories do not all fit.
			// Retain a stable prefix of memories and record every omitted memory.
			out, _ := render()
			total := 0
			for _, p := range out {
				if p.memoryReference != nil {
					total++
				}
			}
			low, high := 0, total
			for low < high {
				mid := (low + high + 1) / 2
				memoryLimit = mid
				n, err := measure()
				if err != nil {
					return nil, err
				}
				if n < limit {
					low = mid
				} else {
					high = mid - 1
				}
			}
			memoryLimit = low
		}
		tokens, err = measure()
		if err != nil {
			return nil, err
		}
		if tokens >= limit {
			return nil, errors.New("The tokenized context does not fit its rolling budget")
		}
	}
	out, omissions := render()
	patches, indices, refs, sources := []any{}, []any{}, []any{}, []any{}
	omitted := 0
	for _, g := range groups {
		if g.retained {
			for _, index := range g.indices {
				sources = append(sources, index)
			}
		} else {
			omitted += len(g.messages)
		}
	}
	for _, p := range out {
		if p.index < 0 || p.changed {
			patches = append(patches, p.message)
		} else {
			patches = append(patches, nil)
		}
		indices = append(indices, p.index)
		refs = append(refs, p.memoryReference)
	}
	return New("messages", patches, "omittedMessages", omitted, "inputTokens", tokens, "memoryOmissions", omissions, "sourceIndices", sources, "indices", indices, "recollectionReferences", refs), nil
}
