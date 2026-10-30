// Package store owns calendar records and their durable mutation outbox.
package store

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	storage "github.com/aristath/go-storage"
	"io"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"unicode/utf16"
)

type Object = map[string]any

func object(v any) Object  { r, _ := v.(map[string]any); return r }
func array(v any) []any    { r, _ := v.([]any); return r }
func text(v any) string    { r, _ := v.(string); return r }
func number(v any) float64 { r, _ := v.(float64); return r }
func finite(v any) bool    { n, ok := v.(float64); return ok && !math.IsNaN(n) && !math.IsInf(n, 0) }
func integer(v any) bool {
	return finite(v) && math.Trunc(number(v)) == number(v) && math.Abs(number(v)) <= 9007199254740991
}
func positive(v any) bool     { return integer(v) && number(v) > 0 }
func nullableTime(v any) bool { return v == nil || finite(v) }
func isString(v any) bool     { _, ok := v.(string); return ok }
func isBool(v any) bool       { _, ok := v.(bool); return ok }
func trim(s string) string {
	return strings.TrimFunc(s, func(r rune) bool {
		return strings.ContainsRune("\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff", r)
	})
}
func jsonBytes(v any, pretty bool) ([]byte, error) {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	if pretty {
		e.SetIndent("", "  ")
	}
	err := e.Encode(v)
	return bytes.TrimSuffix(b.Bytes(), []byte{'\n'}), err
}
func jsonText(v any) string {
	b, _ := jsonBytes(v, false)
	// encoding/json escapes these two separators; JSON.stringify keeps them literal.
	// Walk escape pairs so a literal "\\u2028" in user text stays escaped text.
	var result strings.Builder
	for i := 0; i < len(b); i++ {
		if b[i] == '\\' && i+1 < len(b) {
			if i+6 <= len(b) && (string(b[i:i+6]) == "\\u2028" || string(b[i:i+6]) == "\\u2029") {
				if b[i+5] == '8' {
					result.WriteRune('\u2028')
				} else {
					result.WriteRune('\u2029')
				}
				i += 5
				continue
			}
			result.WriteByte(b[i])
			i++
		}
		result.WriteByte(b[i])
	}
	return result.String()
}
func decode(b []byte, v any) error {
	d := json.NewDecoder(bytes.NewReader(b))
	if err := d.Decode(v); err != nil {
		return err
	}
	if d.Decode(new(any)) != io.EOF {
		return errors.New("expected one JSON value")
	}
	return nil
}
func clone(v any) any {
	b, _ := jsonBytes(v, false)
	var out any
	_ = decode(b, &out)
	return out
}
func copyObject(v Object) Object { return object(clone(v)) }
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
		r["allDay"] = storage.Bool(value)
	}
	for _, key := range []string{"id", "revision", "createdAt", "updatedAt"} {
		if value, ok := r[key]; ok {
			r[key] = storage.Number(value)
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
			r[key] = storage.Number(value)
		}
	}
	if r == nil || !positive(r["nextId"]) || !integer(r["revision"]) || number(r["revision"]) < 0 {
		return errors.New("Invalid event allocation state; restore it before creating events")
	}
	return nil
}
func validateOutbox(r Object) error {
	for _, key := range []string{"revision", "createdAt", "attempts", "nextAttemptAt", "deliveredAt"} {
		if value, ok := r[key]; ok {
			r[key] = storage.Number(value)
		}
	}
	if event := object(r["event"]); event != nil {
		if value, ok := event["occurredAt"]; ok {
			event["occurredAt"] = storage.Number(value)
		}
	}
	event := object(r["event"])
	valid := r != nil && integer(r["revision"]) && number(r["revision"]) >= 0 && event != nil && isString(event["id"]) && text(event["id"]) != "" && isString(event["kind"]) && finite(event["occurredAt"]) && object(event["payload"]) != nil && finite(r["createdAt"]) && integer(r["attempts"]) && number(r["attempts"]) >= 0 && finite(r["nextAttemptAt"])
	v, ok := r["lastError"]
	valid = valid && ok && (v == nil || isString(v))
	v, ok = r["deliveredAt"]
	valid = valid && ok && nullableTime(v)
	if !valid {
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
	if err := realDirectory(filepath.Dir(path)); err != nil {
		return nil, err
	}
	fd, err := syscall.Open(path, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: path, Err: err}
	}
	f := os.NewFile(uintptr(fd), path)
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New("Event records must be regular files")
	}
	b, err := io.ReadAll(f)
	if err != nil {
		return nil, err
	}
	var value any
	if err = decode(b, &value); err != nil {
		return nil, errors.New("Unreadable event JSON")
	}
	r := object(value)
	if err := validate(r); err != nil {
		return nil, err
	}
	return r, nil
}

// These filesystem seams exercise the same pre/post-publication failures as the predecessor.
var renameFile = os.Rename
var syncFile = (*os.File).Sync
var removeFile = os.Remove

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
