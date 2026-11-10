package chatcontext

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Placement and retrieval provenance stay in recall state, outside the model text.
func Recollection(_ any, memory *Object) *Object {
	return New("role", "system", "name", "recalled_memory", "content", "<clara_recollection>\n"+runtimeJSON(recollectionEvidence(memory))+"\n</clara_recollection>")
}

func recollectionEvidence(memory *Object) *Object {
	evidence := New("id", memory.Get("id"), "text", memory.Get("content"))
	if content, ok := memory.Get("content").(string); ok {
		decoder := json.NewDecoder(strings.NewReader(content))
		var header json.RawMessage
		if decoder.Decode(&header) == nil {
			parsed, err := j.Decode(header)
			record := object(parsed)
			id, validID := memory.Get("id").(string)
			if err == nil && record != nil && validID && id != "" && record.Get("id") == id {
				record.Del("id")
				name, hasName := record.Get("name").(string)
				title, hasTitle := record.Get("title").(string)
				if hasName && hasTitle && name == title {
					record.Del("title")
				}
				compactRecollectionRelations(record)
				evidence = New("id", id, "record", record)
				if end := decoder.InputOffset(); end < int64(len(content)) {
					evidence.Set("text", content[end:])
				}
			}
		}
	}
	if memory.Get("retracted") == true {
		evidence = New("id", memory.Get("id"), "retracted", true, "notice", "Songya confirms this record is no longer available in the current scope. Do not use earlier recalled versions of this record as current evidence.")
	} else if memory.Get("update") == true {
		evidence.Set("update", true)
		evidence.Set("notice", "This is the current version of this record and supersedes earlier recalled versions with the same id.")
	}
	return evidence
}

func compactRecollectionRelations(record *Object) {
	relations := array(record.Get("relations"))
	if len(relations) == 0 {
		return
	}
	grouped := New()
	for _, value := range relations {
		relation := object(value)
		if relation == nil || len(relation.Keys()) != 2 {
			return
		}
		kind, hasKind := relation.Get("type").(string)
		target, hasTarget := relation.Get("target").(string)
		if !hasKind || !hasTarget || kind == "" || target == "" {
			return
		}
		grouped.Set(kind, append(array(grouped.Get(kind)), target))
	}
	record.Set("relations", grouped)
}

// The provider sees canonical IDs. Internal deduplication distinguishes immutable
// versions so a correction can be appended without dropping its earlier block.
func RecollectionKey(memory *Object) string {
	evidence := recollectionEvidence(memory.Without("update"))
	if record := object(evidence.Get("record")); record != nil && record.Has("diagnostics") && record.Get("diagnostics") == nil {
		record.Set("diagnostics", []any{})
	}
	sum := sha256.Sum256([]byte(runtimeJSON(evidence)))
	return fmt.Sprintf("%s:%x", text(memory.Get("id")), sum)
}
