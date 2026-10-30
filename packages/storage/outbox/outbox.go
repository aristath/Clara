package outbox

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	storage "github.com/aristath/go-storage"
	"math"
	"reflect"
	"sort"
	"strings"
	"unicode/utf16"

	"golang.org/x/text/collate"
	"golang.org/x/text/language"
)

func New(input Object, createdAt any, boundedText func(any, int, string) (string, error)) (Object, error) {
	if input == nil {
		return nil, errors.New("automation_event_invalid")
	}
	input = storage.NumberFields(input, "occurredAt")
	createdAt = storage.Number(createdAt)
	id, err := boundedText(input["id"], 200, "automation_event_id_invalid")
	if err != nil {
		return nil, err
	}
	if !contains([]any{"time", "calendar", "todo", "clara"}, input["kind"]) {
		return nil, errors.New("automation_event_kind_invalid")
	}
	if !integer(input["occurredAt"]) || number(input["occurredAt"]) < 0 {
		return nil, errors.New("automation_event_time_invalid")
	}
	if object(input["payload"]) == nil {
		return nil, errors.New("automation_event_payload_invalid")
	}
	event := Object{"id": id, "kind": input["kind"], "occurredAt": input["occurredAt"], "payload": clone(input["payload"])}
	if v, exists := input["targetRuleId"]; exists {
		target, err := boundedText(v, 200, "automation_event_target_invalid")
		if err != nil {
			return nil, err
		}
		event["targetRuleId"] = target
	}
	if v, exists := input["lineageRuleIds"]; exists && v != nil {
		lineage, ok := v.([]any)
		if !ok {
			return nil, errors.New("automation_event_lineage_invalid")
		}
		out := []any{}
		for _, v := range lineage {
			id, err := boundedText(v, 200, "automation_event_lineage_invalid")
			if err != nil {
				return nil, err
			}
			if contains(out, id) {
				return nil, errors.New("automation_event_lineage_invalid")
			}
			out = append(out, id)
		}
		if len(out) > 8 {
			return nil, errors.New("automation_event_lineage_invalid")
		}
		if len(out) > 0 {
			event["lineageRuleIds"] = out
		}
	}
	if len([]byte(jsonText(event))) > 256*1024 {
		return nil, errors.New("automation_event_too_large")
	}
	if !integer(createdAt) || number(createdAt) < 0 {
		return nil, errors.New("automation_event_created_at_invalid")
	}
	return Object{"revision": float64(0), "event": event, "createdAt": createdAt, "attempts": float64(0), "nextAttemptAt": createdAt, "lastError": nil, "deliveredAt": nil}, nil
}
func Run(op string, q Object, f Backend, newEvent func(Object, any) (Object, error)) (any, error) {
	at, exists := q["at"]
	if !exists {
		at = f.Now()
	}
	switch op {
	case "enqueue":
		created, exists := q["createdAt"]
		if !exists {
			created = f.Now()
		}
		entry, err := newEvent(object(q["event"]), created)
		if err != nil {
			return nil, err
		}
		path := Path(text(object(q["event"])["id"]))
		if err = f.Prepare(); err != nil {
			return nil, err
		}
		exists, err = f.Has(path)
		if err != nil {
			return nil, err
		}
		if exists {
			old, err := f.Read(path)
			if err != nil {
				return nil, err
			}
			if !reflect.DeepEqual(old["event"], entry["event"]) {
				return nil, errors.New("automation_event_id_conflict")
			}
			return false, nil
		}
		err = f.Commit(entry)
		return err == nil, err
	case "has":
		if err := f.Prepare(); err != nil {
			return nil, err
		}
		return f.Has(Path(text(q["id"])))
	case "pending", "nextAttemptAt", "prune":
		limit := float64(100)
		if v, ok := q["limit"]; ok {
			limit = number(v)
			if !integer(v) {
				return nil, errors.New("automation_event_limit_invalid")
			}
		}
		if op == "pending" && (limit < 1 || limit > 500) {
			return nil, errors.New("automation_event_limit_invalid")
		}
		result := []any{}
		var next any
		count := float64(0)
		collator := collate.New(language.English)
		err := f.Visit(func(r Object) error {
			switch op {
			case "pending":
				if r["deliveredAt"] == nil && number(r["nextAttemptAt"]) <= number(at) {
					result = insertBounded(result, r, int(limit), func(a, b Object) int {
						if a["createdAt"] != b["createdAt"] {
							if number(a["createdAt"]) < number(b["createdAt"]) {
								return -1
							}
							return 1
						}
						return collator.CompareString(text(object(a["event"])["id"]), text(object(b["event"])["id"]))
					})
				}
			case "nextAttemptAt":
				if r["deliveredAt"] == nil && (next == nil || number(r["nextAttemptAt"]) < number(next)) {
					next = r["nextAttemptAt"]
				}
			case "prune":
				if r["deliveredAt"] != nil && number(r["deliveredAt"]) < number(at) {
					if err := f.Remove(Path(text(object(r["event"])["id"]))); err != nil {
						return err
					}
					count++
				}
			}
			return nil
		})
		if err != nil {
			return nil, err
		}
		if op == "nextAttemptAt" {
			return next, nil
		}
		if op == "prune" {
			return count, nil
		}
		return result, nil
	case "delivered", "failed":
		if err := f.Prepare(); err != nil {
			return nil, err
		}
		path := Path(text(q["id"]))
		if op == "delivered" {
			exists, err := f.Has(path)
			if err != nil {
				return nil, err
			}
			if !exists {
				return false, nil
			}
		}
		r, err := f.Read(path)
		if err != nil {
			return nil, err
		}
		if op == "delivered" {
			if r["deliveredAt"] != nil {
				return false, nil
			}
			r["revision"] = number(r["revision"]) + 1
			r["deliveredAt"] = at
			r["lastError"] = nil
			_, err = f.Write(path, r)
			return true, err
		}
		if r["deliveredAt"] != nil {
			return nil, errors.New("automation_event_not_pending")
		}
		attempts := min(number(r["attempts"])+1, 1000000)
		next := number(at) + min(float64(3600000), 1000*math.Pow(2, min(attempts-1, 12)))
		r["revision"] = number(r["revision"]) + 1
		r["attempts"] = attempts
		r["nextAttemptAt"] = next
		message := trim(text(q["error"]))
		if message == "" {
			message = "Unknown dispatch failure"
		}
		r["lastError"] = truncateUTF16(message, 1000)
		_, err = f.Write(path, r)
		return next, err
	}
	return nil, fmt.Errorf("Unknown %s outbox operation", f.Kind)
}

type Object = map[string]any

// Backend keeps publication and recovery decisions in the owning domain.
type Backend struct {
	Kind    string
	Now     func() float64
	Prepare func() error
	Has     func(string) (bool, error)
	Read    func(string) (Object, error)
	Write   func(string, Object) (bool, error)
	Commit  func(Object) error
	Visit   func(func(Object) error) error
	Remove  func(string) error
}

func Path(id string) string { return fmt.Sprintf("outbox/%x.json", sha256.Sum256([]byte(id))) }
func object(v any) Object   { r, _ := v.(map[string]any); return r }
func number(v any) float64  { r, _ := v.(float64); return r }
func text(v any) string     { r, _ := v.(string); return r }
func integer(v any) bool {
	n, ok := v.(float64)
	return ok && !math.IsNaN(n) && !math.IsInf(n, 0) && math.Trunc(n) == n && math.Abs(n) <= 9007199254740991
}
func contains(a []any, x any) bool {
	for _, v := range a {
		if reflect.DeepEqual(v, x) {
			return true
		}
	}
	return false
}
func trim(s string) string {
	return strings.TrimFunc(s, func(r rune) bool {
		return strings.ContainsRune("\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff", r)
	})
}
func truncateUTF16(s string, n int) string {
	u := utf16.Encode([]rune(s))
	if len(u) <= n {
		return s
	}
	return string(utf16.Decode(u[:n]))
}
func clone(v any) any {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	_ = e.Encode(v)
	var out any
	_ = json.Unmarshal(b.Bytes(), &out)
	return out
}
func jsonText(v any) string {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	_ = e.Encode(v)
	raw := bytes.TrimSuffix(b.Bytes(), []byte{'\n'})
	var result strings.Builder
	for i := 0; i < len(raw); i++ {
		if raw[i] == '\\' && i+1 < len(raw) {
			if i+6 <= len(raw) && (string(raw[i:i+6]) == "\\u2028" || string(raw[i:i+6]) == "\\u2029") {
				if raw[i+5] == '8' {
					result.WriteRune('\u2028')
				} else {
					result.WriteRune('\u2029')
				}
				i += 5
				continue
			}
			result.WriteByte(raw[i])
			i++
		}
		result.WriteByte(raw[i])
	}
	return result.String()
}
func insertBounded(items []any, item Object, limit int, compare func(Object, Object) int) []any {
	i := sort.Search(len(items), func(i int) bool { return compare(object(items[i]), item) > 0 })
	if i >= limit {
		return items
	}
	if len(items) < limit {
		items = append(items, nil)
	}
	copy(items[i+1:], items[i:len(items)-1])
	items[i] = item
	return items
}
