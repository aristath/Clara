// Package store owns calendar records and their durable mutation outbox.
package store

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
	"unicode/utf16"
)

type Object = map[string]any

func object(v any) Object                          { r, _ := v.(map[string]any); return r }
func array(v any) []any                            { r, _ := v.([]any); return r }
func text(v any) string                            { r, _ := v.(string); return r }
func number(v any) float64                         { r, _ := v.(float64); return r }
func finite(v any) bool                            { n, ok := v.(float64); return ok && !math.IsNaN(n) && !math.IsInf(n, 0) }
func integer(v any) bool                           { return j.SafeInteger(v) }
func positive(v any) bool                          { return integer(v) && number(v) > 0 }
func isString(v any) bool                          { _, ok := v.(string); return ok }
func isBool(v any) bool                            { _, ok := v.(bool); return ok }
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
func uuid() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	b[6] = (b[6] & 15) | 64
	b[8] = (b[8] & 63) | 128
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[:4], b[4:6], b[6:8], b[8:10], b[10:])
}
func validateEvent(r Object) error {
	if value, ok := r["allDay"]; ok {
		r["allDay"] = j.Bool(value)
	}
	for _, key := range []string{"id", "revision", "createdAt", "updatedAt"} {
		if value, ok := r[key]; ok {
			r[key] = j.Number(value)
		}
	}

	_, recurrence := r["recurrence"]
	if r == nil || !positive(r["id"]) || !integer(r["revision"]) || number(r["revision"]) < 0 || !isString(r["title"]) || trim(text(r["title"])) == "" || !isString(r["description"]) || !isBool(r["allDay"]) || object(r["metadata"]) == nil || object(r["at"]) == nil || !isString(r["duration"]) || !recurrence || (r["recurrence"] != nil && object(r["recurrence"]) == nil) || !finite(r["createdAt"]) || !finite(r["updatedAt"]) {
		return errors.New("Invalid event record")
	}
	return nil
}
func validateState(r Object) error {
	for _, key := range []string{"revision", "nextId"} {
		if value, ok := r[key]; ok {
			r[key] = j.Number(value)
		}
	}
	if r == nil || !positive(r["nextId"]) || !integer(r["revision"]) || number(r["revision"]) < 0 {
		return errors.New("Invalid event allocation state; restore it before creating events")
	}
	return nil
}
func validateOutbox(r Object) error {
	if err := events.ValidateReceipt(r); err != nil {
		return errors.New("Invalid event automation outbox record")
	}
	return nil
}
func eventPath(id any) (string, error) {
	if !positive(id) {
		return "", errors.New("id must be a positive safe integer")
	}
	return fmt.Sprintf("items/%04.0f/%.0f.json", math.Floor(number(id)/1000), number(id)), nil
}
func realDirectory(path string) error { return storage.RealDirectory(path) }

func readJSON(path string, validate func(Object) error) (Object, error) {
	b, err := storage.ReadRegularFile(path)
	if errors.Is(err, storage.ErrNotRegular) {
		return nil, errors.New("Event records must be regular files")
	}
	if err != nil {
		return nil, err
	}
	var value any
	if err = decode(b, &value); err != nil {
		return nil, errors.New("Unreadable event JSON")
	}
	r := object(value)
	if validate != nil {
		err = validate(r)
	}
	if err != nil {
		return nil, err
	}
	return r, err
}

// These filesystem seams exercise the same pre/post-publication failures as the predecessor.
var renameFile = storage.Rename
var syncFile = (*os.File).Sync
var removeFile = storage.Remove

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
		fmt.Fprintln(os.Stderr, "Event record", filepath.Base(path), "was applied; its final directory flush will retry.")
		return false, nil
	}
	return err == nil, err
}
func boundedText(v any, max int, message string) (string, error) {
	s := trim(text(v))
	if !isString(v) || s == "" || len(utf16.Encode([]rune(s))) > max {
		return "", errors.New(message)
	}
	for _, r := range s {
		if r == 0x7f || (r <= 0x1f && r != '\t' && r != '\n' && r != '\r') {
			return "", errors.New(message)
		}
	}
	return s, nil
}
