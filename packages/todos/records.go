// Package todos owns Clara's shared task records, relationships and durable events.
package todos

import (
	"crypto/rand"
	"errors"
	"fmt"
	events "github.com/aristath/go-automation-events"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"time"
	"unicode/utf16"
)

type Object = map[string]any

func object(v any) Object     { r, _ := v.(map[string]any); return r }
func array(v any) []any       { r, _ := v.([]any); return r }
func text(v any) string       { r, _ := v.(string); return r }
func number(v any) float64    { r, _ := v.(float64); return r }
func finite(v any) bool       { n, ok := v.(float64); return ok && !math.IsNaN(n) && !math.IsInf(n, 0) }
func integer(v any) bool      { return j.SafeInteger(v) }
func positive(v any) bool     { return integer(v) && number(v) > 0 }
func nullableID(v any) bool   { return v == nil || positive(v) }
func nullableTime(v any) bool { return v == nil || finite(v) }
func isString(v any) bool     { _, ok := v.(string); return ok }
func isBool(v any) bool       { _, ok := v.(bool); return ok }
func truthy(v any) bool {
	if v == nil {
		return false
	}
	switch x := v.(type) {
	case bool:
		return x
	case string:
		return x != ""
	case float64:
		return x != 0 && !math.IsNaN(x)
	}
	return true
}
func trim(s string) string                         { return j.Trim(s) }
func jsonBytes(v any, pretty bool) ([]byte, error) { return j.Marshal(v, pretty) }
func jsonText(v any) string                        { return j.MapText(v) }
func decode(b []byte, v any) error                 { return j.Unmarshal(b, v) }
func clone(v any) any                              { return j.CloneMap(v) }
func copyObject(v Object) Object                   { return object(clone(v)) }
func contains(v []any, x any) bool {
	for _, a := range v {
		if reflect.DeepEqual(a, x) {
			return true
		}
	}
	return false
}
func without(v []any, x any) []any {
	out := []any{}
	for _, a := range v {
		if !reflect.DeepEqual(a, x) {
			out = append(out, a)
		}
	}
	return out
}
func uuid() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	b[6] = (b[6] & 15) | 64
	b[8] = (b[8] & 63) | 128
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[:4], b[4:6], b[6:8], b[8:10], b[10:])
}
func validIDs(v any, self any) bool {
	a, ok := v.([]any)
	if !ok {
		return false
	}
	seen := map[float64]bool{}
	for _, id := range a {
		if !positive(id) || reflect.DeepEqual(id, self) || seen[number(id)] {
			return false
		}
		seen[number(id)] = true
	}
	return true
}
func validateTodo(r Object) error {
	for _, key := range []string{"dependencyIds", "dependentIds"} {
		if ids, ok := r[key].([]any); ok {
			r[key] = j.Numbers(ids)
		}
	}
	if value, ok := r["done"]; ok {
		r["done"] = j.Bool(value)
	}
	for _, key := range []string{"id", "revision", "createdAt", "updatedAt", "sortOrder", "recurrenceIndex", "completedAt", "archivedAt", "successorId", "recurrenceParentId"} {
		if value, ok := r[key]; ok {
			r[key] = j.Number(value)
		}
	}

	valid := r != nil && positive(r["id"]) && integer(r["revision"]) && number(r["revision"]) >= 0 && isString(r["title"]) && trim(text(r["title"])) != "" && isString(r["description"]) && isBool(r["done"]) && contains([]any{"low", "normal", "high", "urgent"}, r["priority"]) && validIDs(r["dependencyIds"], r["id"]) && validIDs(r["dependentIds"], r["id"]) && object(r["metadata"]) != nil && finite(r["sortOrder"]) && finite(r["createdAt"]) && finite(r["updatedAt"]) && integer(r["recurrenceIndex"]) && number(r["recurrenceIndex"]) >= 0
	for _, k := range []string{"dueAt", "recurrence"} {
		v, exists := r[k]
		valid = valid && exists && (v == nil || object(v) != nil)
	}
	for _, k := range []string{"completedAt", "archivedAt"} {
		v, exists := r[k]
		valid = valid && exists && nullableTime(v)
	}
	for _, k := range []string{"successorId", "recurrenceParentId"} {
		v, exists := r[k]
		valid = valid && exists && nullableID(v)
	}
	v, exists := r["recurrenceSeriesId"]
	valid = valid && exists && (v == nil || isString(v))
	tags, ok := r["tags"].([]any)
	valid = valid && ok
	for _, v := range tags {
		valid = valid && isString(v)
	}
	if !valid {
		return errors.New("Invalid todo record")
	}
	if r["archivedAt"] != nil {
		n := number(r["archivedAt"])
		year := time.UnixMilli(int64(n)).UTC().Year()
		if math.Abs(n) > 8640000000000000 || year < 1 || year > 9999 {
			return errors.New("Invalid todo archive timestamp")
		}
	}
	if rule := object(r["recurrence"]); rule != nil {
		if rule["@type"] != "RecurrenceRule" || !contains([]any{"yearly", "monthly", "weekly", "daily", "hourly", "minutely", "secondly"}, rule["frequency"]) {
			return errors.New("Invalid todo recurrence")
		}
	}
	return nil
}
func validateState(r Object) error {
	if value, exists := r["createReceiptsInitialized"]; exists {
		r["createReceiptsInitialized"] = j.Bool(value)
		if !isBool(r["createReceiptsInitialized"]) {
			return errors.New("Invalid todo create receipt initialization state")
		}
	}
	for _, key := range []string{"revision", "nextId", "sortHighWater"} {
		if value, ok := r[key]; ok {
			r[key] = j.Number(value)
		}
	}
	if r == nil || !positive(r["nextId"]) || !finite(r["sortHighWater"]) || !integer(r["revision"]) || number(r["revision"]) < 0 {
		return errors.New("Invalid todo allocation state; restore it before creating tasks")
	}
	return nil
}
func validateOutbox(r Object) error {
	if err := events.ValidateReceipt(r); err != nil {
		return errors.New("Invalid todo automation outbox record")
	}
	return nil
}
func taskPath(r Object) string {
	if r["archivedAt"] == nil {
		return fmt.Sprintf("active/%.0f.json", number(r["id"]))
	}
	return fmt.Sprintf("archived/%04d/%.0f.json", time.UnixMilli(int64(number(r["archivedAt"]))).UTC().Year(), number(r["id"]))
}
func realDirectory(path string) error { return storage.RealDirectory(path) }

func readJSON(path string, validate func(Object) error) (Object, error) {
	b, err := storage.ReadRegularFile(path)
	if errors.Is(err, storage.ErrNotRegular) {
		return nil, errors.New("Todo records must be regular files")
	}
	if err != nil {
		return nil, err
	}
	var value any
	if err = decode(b, &value); err != nil {
		return nil, errors.New("Unreadable todo JSON")
	}
	r := object(value)
	if validate != nil {
		err = validate(r)
	}
	return r, err
}

// These filesystem seams exercise the same pre/post-publication failures as the predecessor.
var renameFile = storage.Rename
var syncFile = (*os.File).Sync
var removeFile = storage.Remove
var readRecord = readJSON

func flushDirectory(path string) error { return storage.FlushDirectory(path, syncFile) }

func atomicWrite(path string, data []byte) (bool, error) {
	return storage.AtomicWrite(path, data, renameFile, syncFile)
}

func writeRecord(path string, r Object, validate func(Object) error) (bool, error) {
	if err := validate(r); err != nil {
		return false, err
	}
	b, err := jsonBytes(r, true)
	if err != nil {
		return false, err
	}
	published, err := atomicWrite(path, append(b, '\n'))
	if err != nil && published {
		fmt.Fprintln(os.Stderr, "Todo record", filepath.Base(path), "was applied; its final directory flush will retry.")
		return false, nil
	}
	return err == nil, err
}
func boundedText(v any, max int, message string) (string, error) {
	s := trim(text(v))
	if !isString(v) || s == "" || len(utf16.Encode([]rune(s))) > max {
		return "", errors.New(message)
	}
	return s, nil
}
