package media

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

var ErrInUse = errors.New("Media is in use by pending work")

type Backend struct {
	Kind string `json:"kind"`
	ID   string `json:"id"`
}
type Deletion struct {
	Version  int       `json:"version"`
	ID       string    `json:"id"`
	Assets   []string  `json:"assets"`
	Backends []Backend `json:"backends"`
}

var backendID = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,100}$`)

func parseDeletion(value any) (*Deletion, error) {
	r := object(value)
	if r == nil || !isNumber(r["version"]) || number(r["version"]) != 1 || !SafeName(text(r["id"])) || !isStrings(r["assets"]) {
		return nil, errors.New("Invalid pending media deletion")
	}
	raw, ok := r["backends"].([]any)
	if !ok {
		return nil, errors.New("Invalid pending media deletion")
	}
	d := &Deletion{Version: 1, ID: text(r["id"]), Assets: stringsIn(r["assets"]), Backends: []Backend{}}
	for _, id := range d.Assets {
		if !SafeName(id) {
			return nil, errors.New("Invalid pending media deletion")
		}
	}
	for _, item := range raw {
		b := object(item)
		kind, id := text(b["kind"]), text(b["id"])
		if (kind != "image" && kind != "video") || !backendID.MatchString(id) {
			return nil, errors.New("Invalid pending media deletion")
		}
		d.Backends = append(d.Backends, Backend{Kind: kind, ID: id})
	}
	return d, nil
}

func backend(r Record) *Backend {
	p := object(r["provenance"])
	id, ok := p["backend_job_id"].(string)
	if !ok {
		return nil
	}
	switch text(p["tool"]) {
	case "generate_video", "generate_clara_animation":
		return &Backend{"video", id}
	case "generate_image", "edit_image":
		return &Backend{"image", id}
	}
	return nil
}
func owned(r Record) []string {
	out := []string{}
	for _, id := range stringsIn(r["ownedAssetIds"]) {
		if SafeName(id) {
			out = append(out, id)
		}
	}
	return out
}

// Planning follows the owner's descendants; retries use the first matching
// record in the current cross-profile inventory.
func retainedAssets(root string, candidates []string, refs map[string]bool, records []Record, descendants map[string]Record) map[string]bool {
	retained := map[string]bool{}
	if !slices.ContainsFunc(candidates, func(id string) bool { return id != root }) {
		return retained
	}
	order := []string{}
	retain := func(id string) {
		if !retained[id] {
			retained[id] = true
			order = append(order, id)
		}
	}
	deleting := map[string]bool{}
	for _, id := range candidates {
		deleting[id] = true
		if id != root && refs[id] {
			retain(id)
		}
	}
	for _, record := range records {
		if deleting[text(record["id"])] {
			continue
		}
		data, _ := encode(record)
		serialized := string(data)
		for _, id := range candidates {
			if id != root && strings.Contains(serialized, id) {
				retain(id)
			}
		}
	}
	for i := 0; i < len(order); i++ {
		for _, child := range owned(descendants[order[i]]) {
			retain(child)
		}
	}
	return retained
}
func (e *Engine) allRecords(usersDirectory string, now float64) ([]Record, error) {
	out := []Record{}
	users, err := os.ReadDir(usersDirectory)
	if os.IsNotExist(err) {
		return out, nil
	}
	if err != nil {
		return nil, err
	}
	for _, user := range users {
		if !user.IsDir() {
			continue
		}
		dir := filepath.Join(usersDirectory, user.Name(), "assets")
		entries, err := os.ReadDir(dir)
		if err != nil && !os.IsNotExist(err) {
			return nil, err
		}
		for _, entry := range entries {
			if !strings.HasSuffix(entry.Name(), ".meta.json") {
				continue
			}
			id := strings.TrimSuffix(entry.Name(), ".meta.json")
			if _, err := ReadRecord(filepath.Join(dir, entry.Name()), id); err != nil {
				return nil, err
			}
		}
		// Deletion decisions must reconcile every owner's current records, even
		// when Core has not forwarded that profile's filesystem watch hint yet.
		catalog := e.Catalog(dir)
		catalog.dirty = true
		rows, err := catalog.List(now)
		if err != nil {
			return nil, err
		}
		out = append(out, rows...)
	}
	return out, nil
}
func refSet(q Record) map[string]bool {
	out := map[string]bool{}
	for _, id := range stringsIn(object(q["references"])["assets"]) {
		out[id] = true
	}
	return out
}
func pendingReferences(q Record) string { return text(object(q["references"])["pending"]) }
func deletionPath(c *Catalog, id string) string {
	return filepath.Join(c.Directory, ".deletions", id+".json")
}
func (e *Engine) beginDeletion(q Record) (*Deletion, error) {
	c := e.Catalog(text(q["directory"]))
	id := text(q["id"])
	if !SafeName(id) {
		return nil, nil
	}
	path := deletionPath(c, id)
	if err := RealDirectory(filepath.Dir(path)); err != nil {
		return nil, err
	}
	if data, err := os.ReadFile(path); err == nil {
		var v any
		if err := decode(data, &v); err != nil {
			return nil, err
		}
		return parseDeletion(v)
	} else if !os.IsNotExist(err) {
		return nil, err
	}
	root, err := c.Get(id)
	if err != nil || root == nil {
		return nil, err
	}
	pending := pendingReferences(q)
	b := backend(root)
	if strings.Contains(pending, id) || (b != nil && strings.Contains(pending, b.ID)) {
		return nil, ErrInUse
	}
	rows, err := c.List(number(q["now"]))
	if err != nil {
		return nil, err
	}
	byID := map[string]Record{}
	for _, r := range rows {
		byID[text(r["id"])] = r
	}
	candidates := []string{id}
	seen := map[string]bool{id: true}
	add := func(child string) {
		if !seen[child] {
			seen[child] = true
			candidates = append(candidates, child)
		}
	}
	var visit func(Record)
	visit = func(r Record) {
		for _, child := range owned(r) {
			if !seen[child] && byID[child] != nil {
				add(child)
				visit(byID[child])
			}
		}
		b := backend(r)
		if strings.HasPrefix(text(r["mimeType"]), "video/") && b != nil {
			for _, other := range rows {
				match := backend(other)
				if strings.HasPrefix(text(other["mimeType"]), "image/") && match != nil && *match == *b {
					add(text(other["id"]))
				}
			}
		}
	}
	visit(root)
	all, err := e.allRecords(text(q["usersDirectory"]), number(q["now"]))
	if err != nil {
		return nil, err
	}
	retained := retainedAssets(id, candidates, refSet(q), all, byID)
	d := &Deletion{Version: 1, ID: id, Assets: []string{}, Backends: []Backend{}}
	backends := map[Backend]bool{}
	for _, child := range candidates {
		if retained[child] {
			continue
		}
		d.Assets = append(d.Assets, child)
		if b := backend(byID[child]); b != nil && !backends[*b] {
			d.Backends = append(d.Backends, *b)
			backends[*b] = true
		}
	}
	data, err := encode(d)
	if err != nil {
		return nil, err
	}
	_, err = atomicWrite(path, append(data, '\n'), true)
	return d, err
}
func (e *Engine) finishDeletion(q Record) ([]Backend, error) {
	d, err := parseDeletion(q["deletion"])
	if err != nil {
		return nil, err
	}
	pending := pendingReferences(q)
	for _, id := range d.Assets {
		if strings.Contains(pending, id) {
			return nil, ErrInUse
		}
	}
	for _, b := range d.Backends {
		if strings.Contains(pending, b.ID) {
			return nil, ErrInUse
		}
	}
	rows, err := e.allRecords(text(q["usersDirectory"]), number(q["now"]))
	if err != nil {
		return nil, err
	}
	byID := map[string]Record{}
	for _, r := range rows {
		id := text(r["id"])
		if byID[id] == nil {
			byID[id] = r
		}
	}
	retained := retainedAssets(d.ID, d.Assets, refSet(q), rows, byID)
	c := e.Catalog(text(q["directory"]))
	for _, id := range d.Assets {
		if !retained[id] {
			if _, err := c.Delete(id); err != nil {
				return nil, err
			}
		}
	}
	return d.Backends, nil
}
func (e *Engine) deletionRequest(q Record) (any, error) {
	c := e.Catalog(text(q["directory"]))
	switch text(q["op"]) {
	case "begin-delete":
		return e.beginDeletion(q)
	case "finish-delete":
		return e.finishDeletion(q)
	case "backend-live":
		data, _ := encode(q["backend"])
		var b Backend
		if err := decode(data, &b); err != nil {
			return nil, err
		}
		rows, err := e.allRecords(text(q["usersDirectory"]), number(q["now"]))
		if err != nil {
			return nil, err
		}
		for _, r := range rows {
			other := backend(r)
			if other != nil && *other == b {
				return true, nil
			}
		}
		return false, nil
	case "complete-delete":
		id := text(q["id"])
		if !SafeName(id) {
			return nil, errors.New("Invalid asset ID")
		}
		err := os.Remove(deletionPath(c, id))
		if os.IsNotExist(err) {
			err = nil
		}
		return nil, err
	case "read-deletion":
		id := text(q["id"])
		if !SafeName(id) {
			return nil, errors.New("Invalid asset ID")
		}
		if err := RealDirectory(filepath.Dir(deletionPath(c, id))); err != nil {
			return nil, err
		}
		data, err := os.ReadFile(deletionPath(c, id))
		if err != nil {
			return nil, err
		}
		var v any
		if err = decode(data, &v); err != nil {
			return nil, err
		}
		return parseDeletion(v)
	}
	return nil, fmt.Errorf("Unknown media operation: %s", text(q["op"]))
}
