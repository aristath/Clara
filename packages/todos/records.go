// Package todos owns Clara's shared task records, relationships and durable events.
package todos

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"time"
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
	if r == nil || !positive(r["nextId"]) || !finite(r["sortHighWater"]) || !integer(r["revision"]) || number(r["revision"]) < 0 {
		return errors.New("Invalid todo allocation state; restore it before creating tasks")
	}
	return nil
}
func validateOutbox(r Object) error {
	event := object(r["event"])
	valid := r != nil && integer(r["revision"]) && number(r["revision"]) >= 0 && event != nil && isString(event["id"]) && text(event["id"]) != "" && isString(event["kind"]) && finite(event["occurredAt"]) && object(event["payload"]) != nil && finite(r["createdAt"]) && integer(r["attempts"]) && number(r["attempts"]) >= 0 && finite(r["nextAttemptAt"])
	v, ok := r["lastError"]
	valid = valid && ok && (v == nil || isString(v))
	v, ok = r["deliveredAt"]
	valid = valid && ok && nullableTime(v)
	if !valid {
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
func realDirectory(path string) error {
	p, err := filepath.Abs(path)
	if err != nil {
		return err
	}
	for {
		info, err := os.Lstat(p)
		if err == nil {
			if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
				return errors.New("Each runtime directory must be a real directory, not a symlink")
			}
		} else if !os.IsNotExist(err) {
			return err
		}
		parent := filepath.Dir(p)
		if parent == p {
			return nil
		}
		p = parent
	}
}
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
		return nil, errors.New("Todo records must be regular files")
	}
	b, err := io.ReadAll(f)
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
var renameFile = os.Rename
var syncFile = (*os.File).Sync
var removeFile = os.Remove
var readRecord = readJSON

func flushDirectory(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	return syncFile(f)
}
func atomicWrite(path string, b []byte) (published bool, err error) {
	dir := filepath.Dir(path)
	if err = realDirectory(dir); err != nil {
		return
	}
	if err = os.MkdirAll(dir, 0700); err != nil {
		return
	}
	if info, e := os.Lstat(path); e == nil {
		if !info.Mode().IsRegular() {
			return false, errors.New("Runtime records must be regular files")
		}
	} else if !os.IsNotExist(e) {
		return false, e
	}
	tmp := path + "." + uuid() + ".tmp"
	f, e := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if e != nil {
		return false, e
	}
	defer os.Remove(tmp)
	if _, e = f.Write(b); e == nil {
		e = syncFile(f)
	}
	closeErr := f.Close()
	if e == nil {
		e = closeErr
	}
	if e != nil {
		return false, e
	}
	if e = renameFile(tmp, path); e != nil {
		return false, e
	}
	return true, flushDirectory(dir)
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
