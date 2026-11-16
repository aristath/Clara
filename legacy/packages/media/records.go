package media

import (
	"encoding/json"
	"errors"
	"fmt"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"math"
	"os"
	"path/filepath"
	"strings"
)

// Record preserves provider provenance and unknown metadata through edits.
// The stored JSON remains the sole authority; no durable index is created.
type Record map[string]any

func decode(data []byte, target any) error {
	err := j.UnmarshalNumbers(data, target)
	if errors.Is(err, j.ErrMultipleValues) {
		return errors.New("Invalid JSON")
	}
	return err
}
func encode(v any) ([]byte, error) { return j.Marshal(v, false) }
func text(v any) string            { s, _ := v.(string); return s }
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
	return numberType(v) && !math.IsNaN(number(v)) && !math.IsInf(number(v), 0)
}
func numberType(v any) bool {
	switch v.(type) {
	case json.Number, float64, int, int64:
		return true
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
	validLocation := SafeName(text(r["storageKey"]))
	if r["imageApp"] != nil {
		validLocation = validImageReference(r)
	}
	valid := r != nil && text(r["id"]) == id && SafeName(id) && validLocation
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
	for _, k := range []string{"deleted"} {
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
func RealDirectory(path string) error { return storage.RealDirectory(path) }

func ReadRecord(path, id string) (Record, error) {
	data, err := storage.ReadRegularFile(path)
	if errors.Is(err, storage.ErrNotRegular) {
		return nil, errors.New("Media metadata must be a regular file")
	}
	if err != nil {
		return nil, err
	}
	return ParseRecord(data, id)
}
func readRecordInRoot(root *os.Root, name, id string) (Record, error) {
	data, err := storage.ReadRegularFileInRoot(root, name)
	if errors.Is(err, storage.ErrNotRegular) {
		return nil, errors.New("Media metadata must be a regular file")
	}
	if err != nil {
		return nil, err
	}
	return ParseRecord(data, id)
}

// Narrow filesystem calls allow fault tests to exercise publication boundaries.
var replaceFile = storage.RenameInRoot
var syncFile = (*os.File).Sync
var removeFile = storage.RemoveInRoot
var readRecord = readRecordInRoot

// published distinguishes failure before publication from a failed final flush.
func (c *Catalog) write(name string, data []byte, exclusive bool) (bool, error) {
	if err := c.prepareDirectory(); err != nil {
		return false, err
	}
	root, err := c.openRoot()
	if err != nil {
		return false, err
	}
	defer root.Close()
	publish := func(from, to string) error { return replaceFile(root, from, to) }
	if exclusive {
		publish = func(from, to string) error { return storage.LinkInRoot(root, from, to) }
	}
	published, err := storage.AtomicWriteInRoot(root, name, data, publish, syncFile)
	if err == nil {
		err = c.available()
	}
	return published, err
}

func (c *Catalog) flush() error {
	if err := c.available(); err != nil {
		return err
	}
	root, err := c.openRoot()
	if err != nil {
		return err
	}
	defer root.Close()
	if err = storage.FlushDirectoryInRoot(root, ".", syncFile); err != nil {
		return err
	}
	return c.available()
}

func (c *Catalog) remove(name string) error {
	if err := c.available(); err != nil {
		return err
	}
	root, err := c.openRoot()
	if errors.Is(err, errUnobservedDirectory) {
		return nil // This collection has never existed; there is nothing to unlink.
	}
	if err != nil {
		return err
	}
	defer root.Close()
	if err = storage.RemoveRegularInRoot(root, name, func(name string) error { return removeFile(root, name) }, syncFile); err != nil {
		return err
	}
	return c.available()
}

type PublishedError struct{ Cause error }

func (e *PublishedError) Error() string {
	return "Media metadata was applied, but saving did not finish. Please retry."
}

func (e *PublishedError) Unwrap() error { return e.Cause }
