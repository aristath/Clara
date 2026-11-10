package chatcontext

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
	if note := text(options.Get("conversationNote")); note != "" {
		prefix = append(prefix, projected{message: New("role", "system", "name", "conversation_note", "content", note), index: -1})
	}
	if len(prefix) == 0 {
		return out, omissions
	}
	at := 0
	if len(out) > 0 && out[0].message.Get("role") == "system" {
		at = 1
	}
	result := append([]projected{}, out[:at]...)
	result = append(result, prefix...)
	return append(result, out[at:]...), omissions
}
