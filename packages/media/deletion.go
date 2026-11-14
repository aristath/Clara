package media

import (
	"errors"
	"fmt"
	storage "github.com/aristath/go-storage"
	"io"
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
	Version       int       `json:"version"`
	ID            string    `json:"id"`
	Assets        []string  `json:"assets"`
	Backends      []Backend `json:"backends"`
	CancelPending bool      `json:"cancelPending,omitempty"`
}

var backendID = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,100}$`)

// ParseDeletion validates an existing canonical intent or its retained native
// continuation; recovery must not replace damaged storage with an empty plan.
func ParseDeletion(value any) (*Deletion, error) {
	r := object(value)
	if r == nil || !isNumber(r["version"]) || number(r["version"]) != 1 || !SafeName(text(r["id"])) || !isStrings(r["assets"]) {
		return nil, errors.New("Invalid pending media deletion")
	}
	raw, ok := r["backends"].([]any)
	if !ok {
		return nil, errors.New("Invalid pending media deletion")
	}
	d := &Deletion{Version: 1, ID: text(r["id"]), Assets: stringsIn(r["assets"]), Backends: []Backend{}, CancelPending: boolean(r["cancelPending"])}
	for _, id := range d.Assets {
		if !SafeName(id) {
			return nil, errors.New("Invalid pending media deletion")
		}
	}
	for _, item := range raw {
		b := object(item)
		kind, id := text(b["kind"]), text(b["id"])
		if (kind != "image" && kind != "video" && kind != "image-reference") || !backendID.MatchString(id) {
			return nil, errors.New("Invalid pending media deletion")
		}
		d.Backends = append(d.Backends, Backend{Kind: kind, ID: id})
	}
	return d, nil
}

func backend(r Record) *Backend {
	if validImageReference(r) {
		return &Backend{"image-reference", text(object(r["imageApp"])["linkId"])}
	}
	p := object(r["provenance"])
	id, ok := p["backend_job_id"].(string)
	if !ok {
		return nil
	}
	switch text(p["tool"]) {
	case "generate_video":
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
	if err := e.checkUserRoots(usersDirectory); err != nil {
		return nil, err
	}
	users, err := storage.ReadDir(usersDirectory)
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
		if err := e.Catalog(filepath.Dir(dir)).available(); err != nil {
			return nil, err
		}
		// Deletion decisions must reconcile every owner's current records, even
		// when Core has not forwarded that profile's filesystem watch hint yet.
		catalog := e.Catalog(dir)
		if err := catalog.refresh(now, true); err != nil {
			return nil, err
		}
		out = append(out, catalog.visibleRecords()...)
	}
	return out, e.checkUserRoots(usersDirectory)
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
	if pending, err := readDeletion(e.Catalog(filepath.Dir(deletionPath(c, id))), id); err == nil {
		return pending, nil
	} else if !os.IsNotExist(err) {
		return nil, err
	}
	root, err := c.Get(id)
	if err != nil || root == nil {
		return nil, err
	}
	pending := pendingReferences(q)
	b := backend(root)
	if !boolean(q["cancelPending"]) && (strings.Contains(pending, id) || (b != nil && strings.Contains(pending, b.ID))) {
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
	d := &Deletion{Version: 1, ID: id, Assets: []string{}, Backends: []Backend{}, CancelPending: boolean(q["cancelPending"])}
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
	_, err = e.Catalog(filepath.Dir(deletionPath(c, id))).write(id+".json", append(data, '\n'), true)
	return d, err
}
func (e *Engine) finishDeletion(q Record) ([]Backend, error) {
	d, err := ParseDeletion(q["deletion"])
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
	// Also confirm a previous unlink whose final flush failed. The existing
	// deletion intent remains authoritative even when its records are gone.
	if err := c.flush(); err != nil {
		return nil, err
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
		return e.backendLive(q)
	case "cleanup-allowed":
		if strings.Contains(pendingReferences(q), text(object(q["backend"])["id"])) {
			return false, nil
		}
		live, err := e.backendLive(q)
		return !live, err
	case "scan-deletions":
		return e.scanDeletions(text(q["usersDirectory"]))
	case "ack-delete-backend":
		id := text(q["id"])
		deletion, err := readDeletion(e.Catalog(filepath.Dir(deletionPath(c, id))), id)
		if err != nil {
			return nil, err
		}
		b := object(q["backend"])
		remaining := slices.DeleteFunc(deletion.Backends, func(item Backend) bool { return item.Kind == text(b["kind"]) && item.ID == text(b["id"]) })
		if len(remaining) == len(deletion.Backends) {
			return nil, e.Catalog(filepath.Dir(deletionPath(c, id))).flush()
		}
		deletion.Backends = remaining
		data, err := encode(deletion)
		if err != nil {
			return nil, err
		}
		published, err := e.Catalog(filepath.Dir(deletionPath(c, id))).write(id+".json", append(data, '\n'), false)
		if published && err != nil {
			err = &PublishedError{err}
		}
		return nil, err
	case "complete-delete":
		id := text(q["id"])
		if !SafeName(id) {
			return nil, errors.New("Invalid asset ID")
		}
		return nil, e.Catalog(filepath.Dir(deletionPath(c, id))).remove(id + ".json")
	case "read-deletion":
		return readDeletion(e.Catalog(filepath.Join(c.Directory, ".deletions")), text(q["id"]))
	case "has-deletion":
		id := text(q["id"])
		if !SafeName(id) {
			return false, nil
		}
		if _, err := readDeletion(e.Catalog(filepath.Dir(deletionPath(c, id))), id); err == nil {
			return true, nil
		} else if !os.IsNotExist(err) {
			return false, err
		}
		row, err := c.Get(id)
		return row != nil, err

	}
	return nil, fmt.Errorf("Unknown media operation: %s", text(q["op"]))
}

func readDeletion(c *Catalog, id string) (*Deletion, error) {
	if !SafeName(id) {
		return nil, errors.New("Invalid asset ID")
	}
	if err := c.available(); err != nil {
		return nil, err
	}
	directory, err := c.openDirectory()
	if errors.Is(err, errUnobservedDirectory) {
		return nil, os.ErrNotExist
	}
	if err != nil {
		return nil, err
	}
	defer directory.Close()
	file, err := storage.OpenInDirectory(directory, id+".json")
	if err != nil {
		return nil, err
	}
	defer file.Close()
	data, err := io.ReadAll(file)
	if err != nil {
		return nil, err
	}
	if err := c.available(); err != nil {
		return nil, err
	}
	var value any
	if err := decode(data, &value); err != nil {
		return nil, err
	}
	return ParseDeletion(value)
}

func (e *Engine) backendLive(q Record) (bool, error) {
	data, _ := encode(q["backend"])
	var b Backend
	if err := decode(data, &b); err != nil {
		return false, err
	}
	rows, err := e.allRecords(text(q["usersDirectory"]), number(q["now"]))
	if err != nil {
		return false, err
	}
	for _, r := range rows {
		other := backend(r)
		if other != nil && *other == b {
			return true, nil
		}
	}
	return false, nil
}

// Enumerate canonical intents once in the owner, isolating damaged profiles or
// records without turning their failure into permission for backend cleanup.
func (e *Engine) scanDeletions(usersDirectory string) ([]Record, error) {
	result := []Record{}
	if err := e.checkUserRoots(usersDirectory); err != nil {
		return nil, err
	}
	users, err := storage.ReadDirectory(usersDirectory)
	if os.IsNotExist(err) {
		return result, nil
	}
	if err != nil {
		return nil, err
	}
	for _, user := range users {
		if !user.IsDir() {
			continue
		}
		c := e.Catalog(filepath.Join(usersDirectory, user.Name(), "assets"))
		if err := e.Catalog(filepath.Dir(c.Directory)).available(); err != nil {
			result = append(result, Record{"user": user.Name(), "error": err.Error()})
			continue
		}
		intents := filepath.Join(c.Directory, ".deletions")
		if err := c.available(); err != nil {
			result = append(result, Record{"user": user.Name(), "error": err.Error()})
			continue
		}
		if err := e.Catalog(intents).available(); err != nil {
			result = append(result, Record{"user": user.Name(), "error": err.Error()})
			continue
		}
		files, err := storage.ReadDirectory(intents)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			result = append(result, Record{"user": user.Name(), "error": err.Error()})
			continue
		}
		for _, file := range files {
			if !strings.HasSuffix(file.Name(), ".json") {
				continue
			}
			row := Record{"user": user.Name()}
			deletion, err := readDeletion(e.Catalog(intents), strings.TrimSuffix(file.Name(), ".json"))
			if err != nil {
				row["error"] = err.Error()
			} else {
				row["deletion"] = deletion
			}
			result = append(result, row)
		}
	}
	return result, e.checkUserRoots(usersDirectory)
}

// Profile editing changes registration records, not user data directories.
// Losing a previously observed user's whole store cannot erase its references.
func (e *Engine) checkUserRoots(usersDirectory string) error {
	usersDirectory, err := filepath.Abs(usersDirectory)
	if err != nil {
		return err
	}
	if err := e.Catalog(usersDirectory).available(); err != nil {
		return err
	}
	for directory, catalog := range e.catalogs {
		if filepath.Dir(directory) == usersDirectory {
			if err := catalog.available(); err != nil {
				return err
			}
		}
	}
	return nil
}
