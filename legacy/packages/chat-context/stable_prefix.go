package chatcontext

import "strings"

// Stable recalled evidence is independent of the rolling dialogue carriers.
// Keep its canonical order and append the conversation note after that evidence.
func stableContextPrefix(out []projected, options *Object, limit int) ([]projected, []any) {
	prefix, omissions := []projected{}, []any{}
	if options.Get("stableRecollections") == true {
		latest := map[string]int{}
		versions := map[string]string{}
		next := 0
		for _, value := range array(options.Get("recollections")) {
			pair := array(value)
			if len(pair) != 2 {
				continue
			}
			for _, value := range array(pair[1]) {
				m := object(value)
				id, version := text(m.Get("id")), RecollectionKey(m)
				if versions[id] == version {
					continue
				}
				versions[id], latest[id] = version, next
				next++
			}
		}
		seen := map[string]string{}
		for _, value := range array(options.Get("recollections")) {
			pair := array(value)
			if len(pair) != 2 {
				continue
			}
			for _, value := range array(pair[1]) {
				memory := object(value)
				id, version := text(memory.Get("id")), RecollectionKey(memory)
				if seen[id] == version {
					continue
				}
				seen[id] = version
				ref := New("messageId", pair[0], "memoryId", memory.Get("id"))
				// Never keep an obsolete version while omitting its correction or
				// withdrawal. A capacity rebuild retains a complete record history.
				if limit >= 0 && latest[id] >= limit {
					omissions = append(omissions, ref.Copy().Merge(New("reason", "context_window")))
				} else {
					prefix = append(prefix, projected{message: Recollection(pair[0], memory), index: -1, memoryReference: ref})
				}
			}
		}
	}
	if options.Has("layout") {
		history, reflections, recovery := []projected{}, []projected{}, []projected{}
		headerIndex := -1
		for _, p := range out {
			if headerIndex < 0 && p.message.Get("role") == "system" {
				headerIndex = p.index
				continue
			}
			switch p.message.Get("name") {
			case "clara_inner_reflection":
				reflections = append(reflections, p)
			case "clara_recovery":
				recovery = append(recovery, p)
			default:
				history = append(history, p)
			}
		}
		result := []projected{}
		formats := object(options.Get("formats"))
		format := func(p projected, name string) projected {
			data := text(p.message.Get("content"))
			if strings.HasPrefix(data, "<clara_") {
				if a := strings.Index(data, "\n"); a >= 0 {
					data = data[a+1:]
					if b := strings.LastIndex(data, "\n</"); b >= 0 {
						data = data[:b]
					}
				}
			}
			if name == "FORMAT_RECOVERY" {
				data = runtimeJSON(New("content", data))
			}
			content := FormatContext(formats, name, New("DATA", data))
			p.message = p.message.Copy().Merge(New("content", content))
			p.changed = true
			return p
		}
		for _, value := range array(options.Get("layout")) {
			item := object(value)
			switch item.Get("kind") {
			case "CHAT_MESSAGES":
				for _, p := range history {
					if p.message.Get("name") == "clara_runtime" {
						name := "FORMAT_RUNTIME_OBSERVATION"
						if strings.Contains(text(p.message.Get("content")), `"kind":"message_source"`) {
							name = "FORMAT_MESSAGE_SOURCE"
						}
						p = format(p, name)
						if p.message.Get("content") == "" {
							continue
						}
					}
					if p.message.Get("name") == "clara_image" {
						parts := append([]any{}, array(p.message.Get("content"))...)
						for i, part := range parts {
							block := object(part)
							if block.Get("type") == "text" {
								parts[i] = block.Copy().Merge(New("text", FormatContext(formats, "FORMAT_IMAGE_OBSERVATION", New("DATA", block.Get("text")))))
							}
						}
						p.message = p.message.Copy().Merge(New("content", parts))
						p.changed = true
					}
					result = append(result, p)
				}
			case "RECALLED_MEMORIES":
				for _, p := range prefix {
					p = format(p, "FORMAT_RECOLLECTION")
					if p.message.Get("content") != "" {
						result = append(result, p)
					}
				}
			case "INNER_REFLECTIONS":
				for _, p := range reflections {
					p = format(p, "FORMAT_INNER_REFLECTION")
					if p.message.Get("content") != "" {
						result = append(result, p)
					}
				}
			case "RECOVERY_OBSERVATIONS":
				for _, p := range recovery {
					p = format(p, "FORMAT_RECOVERY")
					if p.message.Get("content") != "" {
						result = append(result, p)
					}
				}
			default:
				name := ""
				switch item.Get("kind") {
				case "MESSAGE_NOTE":
					name = "conversation_note"
				case "MESSAGE_RUNTIME":
					name = "clara_runtime"
				case "MESSAGE_CONTINUATION":
					name = "clara_control"
				}
				index := -1
				if item.Get("kind") == "header" {
					index = headerIndex
				}
				message := New("role", "system", "content", item.Get("content"))
				if name != "" {
					message.Set("name", name)
				}
				result = append(result, projected{message: message, index: index, changed: true})
			}
		}
		return result, omissions
	}
	return out, omissions
}
