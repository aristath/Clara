package workspacefiles

import (
	"encoding/json"
	"errors"
	"fmt"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"golang.org/x/text/encoding/unicode"
	"math"
	"os"
	"path/filepath"
	"strings"
)

func scratchpadPath(root, path string) (string, error) {
	path = strings.ReplaceAll(j.Trim(path), "\\", "/")
	if strings.HasPrefix(path, "/") || len(path) >= 2 && ((path[0] >= 'a' && path[0] <= 'z') || (path[0] >= 'A' && path[0] <= 'Z')) && path[1] == ':' {
		return "", errors.New("Scratchpad paths must be relative to the scratchpad root")
	}
	for _, part := range strings.Split(path, "/") {
		if part == "." || part == ".." {
			return "", errors.New("Scratchpad paths may not contain . or .. segments")
		}
	}
	base, err := filepath.Abs(root)
	if err != nil {
		return "", err
	}
	return filepath.Join(base, path), nil
}
func scratchpadLimit(value any, fallback, maximum int64) int64 {
	n, ok := j.Number(value).(float64)
	if !ok || math.IsNaN(n) || math.IsInf(n, 0) {
		return fallback
	}
	return int64(math.Max(1, math.Min(float64(maximum), math.Trunc(n))))
}
func scratchpadRead(path string, maximum int64) (*j.Object, error) {
	actual := j.UTF8(path)
	info, err := storage.Stat(actual)
	if err != nil {
		return nil, err
	}
	data, err := storage.ReadRange(actual, 0, min(info.Size(), maximum))
	if err != nil {
		return nil, err
	}
	decoded, err := unicode.UTF8.NewDecoder().Bytes(data)
	if err != nil {
		return nil, err
	}
	return j.New("path", path, "content", string(decoded), "truncated", info.Size() > maximum, "bytes", info.Size()), nil
}

// Node retains locale-sensitive ordering, as it does for Workspace listings.
// Capture individual metadata errors so a failure beyond the caller's ordered
// result limit does not reject an otherwise complete listing.
func scratchpadList(q Request, path string) (*j.Object, error) {
	base, err := filepath.Abs(q.Root)
	if err != nil {
		return nil, err
	}
	rows := []any{}
	entries, err := storage.ReadDir(j.UTF8(path))
	if err != nil && !os.IsNotExist(err) {
		return nil, err
	}
	for _, entry := range entries {
		kind := "file"
		if entry.IsDir() {
			kind = "dir"
		} else if !entry.Type().IsRegular() {
			continue
		}
		full := filepath.Join(path, entry.Name())
		row := j.New("name", entry.Name(), "path", full, "type", kind)
		if kind == "file" {
			info, err := storage.Stat(j.UTF8(full))
			if err != nil {
				for key, value := range reply(nil, err) {
					row.Set(key, value)
				}
			} else {
				row.Set("bytes", info.Size())
				row.Set("updated_at", timestamp(info))
			}
		}
		rows = append(rows, row)
	}
	return j.New("base", base, "limit", scratchpadLimit(q.Limit, 200, 1000), "entries", rows), nil
}

type scratchpadSyntax struct{ raw string }

func (e scratchpadSyntax) Error() string { return "Invalid scratchpad JSON" }

func runScratchpad(q Request) (any, error) {
	path, err := scratchpadPath(q.Root, q.Path)
	if err != nil {
		return nil, err
	}
	switch q.Op {
	case "path":
		return path, nil
	case "read", "read-json":
		maximum := scratchpadLimit(q.MaxBytes, 200_000, 5_000_000)
		if q.Op == "read-json" {
			maximum = 5_000_000
		}
		result, err := scratchpadRead(path, maximum)
		if q.Op != "read-json" || err != nil {
			if q.Op == "read-json" && os.IsNotExist(err) {
				return nil, nil
			}
			return result, err
		}
		raw := result.Get("content").(string)
		value, err := j.Decode([]byte(raw))
		if err != nil {
			return nil, scratchpadSyntax{raw}
		}
		return value, nil
	case "list":
		return scratchpadList(q, path)
	case "prepare":
		return prepareScratchpad(q, j.UTF8(path))
	case "write", "write-json":
		if q.Op == "write-json" {
			if q.Content != "undefined" {
				value, err := j.Decode([]byte(q.Content))
				if err != nil {
					return nil, err
				}
				q.Content = string(j.Pretty(value))
			}
			q.Content += "\n"
			q.Mode = "overwrite"
		}
		return writeScratchpad(q, path)
	}
	return nil, fmt.Errorf("Unknown scratchpad operation %s", q.Op)
}

// Reuse the workspace worker while retaining ordered JSON, lone UTF-16 units,
// and special numbers outside the user's data. JavaScript projects SyntaxError.
func handleScratchpad(input []byte, id json.RawMessage, q Request) []byte {
	frame, err := j.Decode(input)
	if err != nil {
		data, _ := json.Marshal(map[string]any{"id": id, "reply": reply(nil, err)})
		return data
	}
	f := frame.(*j.Object)
	r := f.Get("request").(*j.Object)
	for key, field := range map[string]*string{"path": &q.Path, "root": &q.Root, "content": &q.Content} {
		if value, ok := r.Get(key).(string); ok {
			*field = value
		}
	}
	if _, ok := r.Get("root").(string); !ok {
		err = errors.New("Scratchpad root must be supplied by the caller")
	}
	if q.Op == "write" {
		if _, ok := r.Get("content").(string); !ok {
			err = errors.New("Scratchpad content must be a string")
		}
	}
	var value any
	if err == nil {
		value, err = runScratchpad(q)
	}
	result := j.New("result", value)
	var syntax scratchpadSyntax
	if errors.As(err, &syntax) {
		result.Set("syntax", syntax.raw)
	} else if err != nil {
		failure := reply(nil, err)
		var published scratchpadPublished
		if errors.As(err, &published) {
			failure["published"] = true
		}
		data, _ := json.Marshal(map[string]any{"id": json.RawMessage(j.Encode(f.Get("id"))), "reply": failure})
		return data
	}
	safe, numbers := j.EncodeSpecialNumbers(result)
	safe.(*j.Object).Set("numbers", numbers)
	return j.Encode(j.New("id", f.Get("id"), "reply", j.New("value", safe)))
}
