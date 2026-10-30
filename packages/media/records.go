package media

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

// Record preserves provider provenance and unknown metadata through edits.
// The stored JSON remains the sole authority; no durable index is created.
type Record map[string]any

func decode(data []byte, target any) error {
	d := json.NewDecoder(bytes.NewReader(data))
	d.UseNumber()
	if e := d.Decode(target); e != nil {
		return e
	}
	var extra any
	if e := d.Decode(&extra); e != io.EOF {
		return errors.New("Invalid JSON")
	}
	return nil
}
func encode(v any) ([]byte, error) {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	err := e.Encode(v)
	return bytes.TrimSuffix(b.Bytes(), []byte("\n")), err
}
func text(v any) string { s, _ := v.(string); return s }
func object(v any) Record {
	switch x := v.(type) {
	case Record:
		return x
	case map[string]any:
		return Record(x)
	}
	return nil
}
func number(v any) float64 {
	switch x := v.(type) {
	case float64:
		return x
	case int:
		return float64(x)
	case int64:
		return float64(x)
	case json.Number:
		f, _ := x.Float64()
		return f
	}
	return 0
}
func boolean(v any) bool { b, _ := v.(bool); return b }
func list(v any) []any   { s, _ := v.([]any); return s }
func stringsIn(v any) []string {
	out := []string{}
	for _, x := range list(v) {
		out = append(out, text(x))
	}
	return out
}
func isNumber(v any) bool {
	switch v.(type) {
	case json.Number, float64, int, int64:
		n := number(v)
		return !math.IsNaN(n) && !math.IsInf(n, 0)
	}
	return false
}
func isStrings(v any) bool {
	a, ok := v.([]any)
	if !ok {
		return false
	}
	for _, x := range a {
		if _, ok := x.(string); !ok {
			return false
		}
	}
	return true
}
func SafeName(s string) bool {
	return s != "" && s != "." && s != ".." && filepath.Base(s) == s && !strings.Contains(s, "\\") && !strings.ContainsFunc(s, func(r rune) bool { return r < 32 || r == 127 })
}
func Validate(r Record, id string) error {
	valid := r != nil && text(r["id"]) == id && SafeName(id) && SafeName(text(r["storageKey"]))
	for _, k := range []string{"filename", "mimeType", "sha256", "description"} {
		_, ok := r[k].(string)
		valid = valid && ok
	}
	for _, k := range []string{"sizeBytes", "createdAt"} {
		valid = valid && isNumber(r[k])
	}
	for _, k := range []string{"width", "height"} {
		v, ok := r[k]
		valid = valid && ok && (v == nil || isNumber(v))
	}
	source, ok := r["source"]
	_, isString := source.(string)
	valid = valid && ok && (source == nil || isString)
	for _, k := range []string{"people", "tags"} {
		valid = valid && isStrings(r[k])
	}
	p, ok := r["provenance"]
	valid = valid && ok && (p == nil || object(p) != nil)
	if owned, ok := r["ownedAssetIds"]; ok {
		valid = valid && isStrings(owned)
		for _, s := range stringsIn(owned) {
			valid = valid && SafeName(s)
		}
	}
	for _, k := range []string{"deleted", "nsfw"} {
		if v, ok := r[k]; ok {
			_, yes := v.(bool)
			valid = valid && yes
		}
	}
	if !valid {
		return fmt.Errorf("Invalid media metadata for %s", id)
	}
	return nil
}
func ParseRecord(data []byte, id string) (Record, error) {
	var r Record
	if e := decode(data, &r); e != nil {
		return nil, e
	}
	return r, Validate(r, id)
}
func RealDirectory(path string) error {
	p, e := filepath.Abs(path)
	if e != nil {
		return e
	}
	for {
		info, e := os.Lstat(p)
		if e == nil {
			if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
				return errors.New("Each runtime directory must be a real directory, not a symlink")
			}
		} else if !os.IsNotExist(e) {
			return e
		}
		parent := filepath.Dir(p)
		if parent == p {
			return nil
		}
		p = parent
	}
}
func ReadRecord(path, id string) (Record, error) {
	fd, e := syscall.Open(path, syscall.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if e != nil {
		return nil, &os.PathError{Op: "open", Path: path, Err: e}
	}
	f := os.NewFile(uintptr(fd), path)
	defer f.Close()
	info, e := f.Stat()
	if e != nil {
		return nil, e
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New("Media metadata must be a regular file")
	}
	data, e := io.ReadAll(f)
	if e != nil {
		return nil, e
	}
	return ParseRecord(data, id)
}
func flushDirectory(directory string) error {
	f, e := os.Open(directory)
	if e != nil {
		return e
	}
	defer f.Close()
	return syncFile(f)
}

// Narrow filesystem calls allow fault tests to exercise publication boundaries.
var replaceFile = os.Rename
var syncFile = (*os.File).Sync
var removeFile = os.Remove
var readRecord = ReadRecord

// published distinguishes failure before publication from a failed final flush.
func atomicWrite(path string, data []byte, exclusive bool) (published bool, err error) {
	directory := filepath.Dir(path)
	if err = RealDirectory(directory); err != nil {
		return
	}
	if err = os.MkdirAll(directory, 0700); err != nil {
		return
	}
	if info, e := os.Lstat(path); e == nil {
		if !info.Mode().IsRegular() {
			return false, errors.New("Runtime records must be regular files")
		}
	} else if !os.IsNotExist(e) {
		return false, e
	}
	f, e := os.CreateTemp(directory, "."+filepath.Base(path)+"-*.tmp")
	if e != nil {
		return false, e
	}
	tmp := f.Name()
	defer os.Remove(tmp)
	if e = f.Chmod(0600); e == nil {
		_, e = f.Write(data)
	}
	if e == nil {
		e = syncFile(f)
	}
	closeErr := f.Close()
	if e == nil {
		e = closeErr
	}
	if e != nil {
		return false, e
	}
	if exclusive {
		e = os.Link(tmp, path)
	} else {
		e = replaceFile(tmp, path)
	}
	if e != nil {
		return false, e
	}
	return true, flushDirectory(directory)
}

type PublishedError struct{ Cause error }

func (e *PublishedError) Error() string {
	return "Media metadata was applied, but saving did not finish. Please retry."
}

func (e *PublishedError) Unwrap() error { return e.Cause }
