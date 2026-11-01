package events

import (
	"crypto/sha256"
	"errors"
	"fmt"

	j "github.com/aristath/go-storage/jsonvalue"
	"reflect"
	"sort"
	"unicode/utf16"

	"golang.org/x/text/collate"
	"golang.org/x/text/language"
)

func New(input Object, createdAt any, bounded func(any, int, string) (string, error)) (Object, error) {
	if input == nil {
		return nil, errors.New("automation_event_invalid")
	}
	data, err := j.Marshal(input, false)
	if err != nil {
		return nil, err
	}
	value, err := j.Decode(data)
	if err != nil {
		return nil, err
	}
	event, err := Normalize(value.(*j.Object), bounded)
	if err != nil {
		return nil, err
	}
	var mapped Object
	if err = j.Unmarshal(j.Encode(event), &mapped); err != nil {
		return nil, err
	}
	if len(jsonText(mapped)) > 256*1024 {
		return nil, errors.New("automation_event_too_large")
	}
	receipt, err := Receipt(event, createdAt)
	if err != nil {
		return nil, err
	}
	result := Object{"revision": float64(0)}
	for _, key := range receipt.Keys() {
		value := receipt.Get(key)
		// The former ordered-JSON conversion canonicalized negative zero.
		if n, ok := value.(float64); ok && n == 0 {
			value = float64(0)
		}
		result[key] = value
	}
	result["event"] = mapped
	return result, nil
}
func Run(op string, q Object, f Backend, newEvent func(Object, any) (Object, error)) (any, error) {
	q = j.NumberFields(q, "at", "createdAt", "limit")
	at, exists := q["at"]
	if !exists {
		at = f.Now()
	}
	limit := float64(100)
	if op == "pending" || op == "nextAttemptAt" || op == "prune" {
		if v, ok := q["limit"]; ok {
			limit = number(v)
			if !integer(v) {
				return nil, errors.New("automation_event_limit_invalid")
			}
		}
		if op == "pending" && (limit < 1 || limit > 500) {
			return nil, errors.New("automation_event_limit_invalid")
		}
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
		path := Path(text(object(entry["event"])["id"]))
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
	case "pending":
		result := []any{}
		collator := collate.New(language.English)
		compare := func(a, b Object) int {
			if a["createdAt"] != b["createdAt"] {
				if number(a["createdAt"]) < number(b["createdAt"]) {
					return -1
				}
				return 1
			}
			return collator.CompareString(text(object(a["event"])["id"]), text(object(b["event"])["id"]))
		}
		err := f.Visit(func(r Object) error {
			if r["deliveredAt"] == nil && number(r["nextAttemptAt"]) <= number(at) {
				result = insertBounded(result, r, int(limit), compare)
			}
			return nil
		})
		if err != nil {
			return nil, err
		}
		return result, nil
	case "nextAttemptAt":
		var next any
		err := f.Visit(func(r Object) error {
			if r["deliveredAt"] == nil && (next == nil || number(r["nextAttemptAt"]) < number(next)) {
				next = r["nextAttemptAt"]
			}
			return nil
		})
		if err != nil {
			return nil, err
		}
		return next, nil
	case "prune":
		count := float64(0)
		err := f.Visit(func(r Object) error {
			if r["deliveredAt"] != nil && number(r["deliveredAt"]) < number(at) {
				if err := f.Remove(Path(text(object(r["event"])["id"]))); err != nil {
					return err
				}
				count++
			}
			return nil
		})
		if err != nil {
			return nil, err
		}
		return count, nil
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
		attempts, next := Failure(number(at), number(r["attempts"]))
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
func integer(v any) bool    { return j.SafeInteger(v) }

func trim(s string) string { return j.Trim(s) }
func truncateUTF16(s string, n int) string {
	u := utf16.Encode([]rune(s))
	if len(u) <= n {
		return s
	}
	return string(utf16.Decode(u[:n]))
}
func jsonText(v any) string { return j.MapText(v) }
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
