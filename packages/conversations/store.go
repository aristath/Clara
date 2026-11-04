package conversations

import (
	"crypto/sha256"
	"errors"
	"fmt"
	storage "github.com/aristath/go-storage"
	"github.com/aristath/go-storage/jsonvalue"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"unicode/utf8"

	textunicode "golang.org/x/text/encoding/unicode"
)

type cachedDocument struct {
	fingerprint string
	chat        *Object
}

var documentCache = struct {
	sync.Mutex
	entries map[string]cachedDocument
	order   []string
}{entries: map[string]cachedDocument{}}

func realDirectory(path string) error { return storage.RealDirectory(path) }

func roots(directory string) ([]string, error) {
	paths := []string{directory, filepath.Join(directory, "archived"), filepath.Join(directory, "workers")}
	for _, p := range paths {
		if e := realDirectory(p); e != nil {
			return nil, e
		}
	}
	return paths, nil
}
func Path(directory, id string) (string, error) {
	if !idPattern.MatchString(id) {
		return "", fmt.Errorf("Invalid conversation ID")
	}
	paths, e := roots(directory)
	if e != nil {
		return "", e
	}
	existing := []string{}
	for _, root := range paths {
		p := filepath.Join(root, id+".md")
		if _, e := storage.Lstat(p); e == nil {
			existing = append(existing, p)
		} else if !errors.Is(e, os.ErrNotExist) {
			return "", e
		}
	}
	if len(existing) > 1 {
		return "", fmt.Errorf("Duplicate conversation %s in chat folders", id)
	}
	if len(existing) == 1 {
		return existing[0], nil
	}
	return filepath.Join(paths[0], id+".md"), nil
}

// scanFiles retains per-conversation discovery failures so schedulers can defer
// damaged identities while continuing work in healthy conversations.
func scanFiles(directory string) ([]any, error) {
	paths, e := roots(directory)
	if e != nil {
		return nil, e
	}
	files := map[string]*Object{}
	for _, root := range paths {
		entries, e := storage.ReadDir(root)
		if errors.Is(e, os.ErrNotExist) {
			continue
		}
		if e != nil {
			return nil, e
		}
		for _, entry := range entries {
			if !strings.HasSuffix(entry.Name(), ".md") {
				continue
			}
			id := strings.TrimSuffix(entry.Name(), ".md")
			if previous := files[id]; previous != nil {
				previous.Set("error", fmt.Sprintf("Duplicate conversation %s in chat folders", id))
				continue
			}
			files[id] = New("id", id, "path", filepath.Join(root, entry.Name()))
		}
	}
	ids := []string{}
	for id := range files {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	out := []any{}
	for _, id := range ids {
		out = append(out, files[id])
	}
	return out, nil
}
func Files(directory string) ([]any, error) {
	files, err := scanFiles(directory)
	if err != nil {
		return nil, err
	}
	for _, value := range files {
		if failure := str(obj(value).Get("error")); failure != "" {
			return nil, errors.New(failure)
		}
	}
	return files, nil
}
func Fingerprint(path string) (string, error) {
	info, e := storage.Lstat(path)
	if e != nil {
		return "", e
	}
	if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
		return "", fmt.Errorf("Chat files must be regular files")
	}
	stat := info.Sys().(*syscall.Stat_t)
	return fmt.Sprintf("%d:%d:%d:%d", stat.Ino, stat.Size, stat.Mtim.Sec*1e9+stat.Mtim.Nsec, stat.Ctim.Sec*1e9+stat.Ctim.Nsec), nil
}
func readText(path string) (string, error) {
	data, err := storage.ReadRegularFile(path)
	if err == nil && !utf8.Valid(data) {
		data, err = textunicode.UTF8.NewDecoder().Bytes(data)
	}
	return string(data), err
}
func Read(directory, id string) (*Object, error) {
	if e := realDirectory(directory); e != nil {
		return nil, e
	}
	path, e := Path(directory, id)
	if e != nil {
		return nil, e
	}
	revision, e := Fingerprint(path)
	if errors.Is(e, os.ErrNotExist) {
		return nil, nil
	}
	if e != nil {
		return nil, e
	}
	documentCache.Lock()
	defer documentCache.Unlock()
	if saved, ok := documentCache.entries[path]; ok && saved.fingerprint == revision {
		return New("chat", saved.chat, "fingerprint", revision), nil
	}
	text, e := readText(path)
	if e != nil {
		return nil, e
	}
	chat, e := Parse(text)
	if e != nil {
		return nil, &chatReadError{id, e}
	}
	if obj(chat.Get("metadata")).Get("id") != id {
		return nil, &chatReadError{id, fmt.Errorf("Conversation ID does not match its filename")}
	}
	rememberDocumentLocked(path, revision, chat)
	return New("chat", chat, "fingerprint", revision), nil
}

type chatReadError struct {
	id string
	error
}

func (e *chatReadError) Unwrap() error { return e.error }
func rememberDocumentLocked(path, revision string, chat *Object) {
	for i, p := range documentCache.order {
		if p == path {
			documentCache.order = append(documentCache.order[:i], documentCache.order[i+1:]...)
			break
		}
	}
	documentCache.entries[path] = cachedDocument{revision, chat}
	documentCache.order = append(documentCache.order, path)
	if len(documentCache.order) > 8 {
		delete(documentCache.entries, documentCache.order[0])
		documentCache.order = documentCache.order[1:]
	}
}
func syncDirectory(path string) error { return storage.FlushDirectory(path, (*os.File).Sync) }

// ConfirmPublication makes a replayed receipt durable without rewriting its work.
func ConfirmPublication(directory, id string) error {
	path, err := Path(directory, id)
	if err != nil {
		return err
	}
	if _, err = Fingerprint(path); err != nil {
		return err
	}
	return storage.ConfirmPublication(path)
}
func Atomic(path, text string, exclusive bool) error {
	publish := storage.Rename
	if exclusive {
		publish = storage.Link
	}
	_, err := storage.AtomicWrite(path, []byte(jsonvalue.UTF8(text)), publish, (*os.File).Sync)
	return err
}

func worker(meta *Object) bool {
	s := obj(meta.Get("system"))
	if s.Get("kind") != "worker" || !isString(s.Get("jobId")) || !isString(s.Get("ownerUserId")) {
		return false
	}
	if meta.Has("reasoning_effort") && !isString(meta.Get("reasoning_effort")) {
		return false
	}
	for _, k := range []string{"parentSessionId", "agent", "systemPrompt", "workspace"} {
		if s.Has(k) && !isString(s.Get(k)) {
			return false
		}
	}
	if s.Has("iteration") && (!safeInt(s.Get("iteration")) || num(s.Get("iteration")) < 0) {
		return false
	}
	if s.Has("profile") {
		p := s.Get("profile")
		if p != "chat" && p != "playbooks" && p != "inner_thought" && p != "inner_autonomy" {
			return false
		}
	}
	return true
}
func Place(directory string, m *Object) error {
	id := str(m.Get("id"))
	source, e := Path(directory, id)
	if e != nil {
		return e
	}
	folder := ""
	if worker(obj(m.Get("meta"))) {
		folder = "workers"
	} else if m.Get("archived_at") != nil {
		folder = "archived"
	}
	target := filepath.Join(directory, folder, id+".md")
	if source == target {
		return nil
	}
	if _, e = storage.Lstat(source); errors.Is(e, os.ErrNotExist) {
		return nil
	}
	if _, e = Fingerprint(source); e != nil {
		return e
	}
	if e = realDirectory(filepath.Dir(target)); e != nil {
		return e
	}
	if e = storage.MkdirAllDurable(filepath.Dir(target), 0700, (*os.File).Sync); e != nil {
		return e
	}
	if _, e = storage.Lstat(target); e == nil {
		return fmt.Errorf("Conversation destination already exists")
	}
	if e = storage.Rename(source, target); e != nil {
		return e
	}
	if e = syncDirectory(filepath.Dir(source)); e != nil {
		return e
	}
	return syncDirectory(filepath.Dir(target))
}

var errConversationChanged = errors.New("Conversation changed concurrently; read it again before editing")

func Write(directory string, chat *Object, create bool, expectedSha, observed string, options ...bool) (*Object, error) {
	updateReadState := len(options) > 0 && options[0]
	mutationPolicy := len(options) > 1 && options[1]
	m := obj(chat.Get("metadata"))
	id := str(m.Get("id"))
	path, e := Path(directory, id)
	if e != nil {
		return nil, e
	}
	var original string
	if expectedSha != "" {
		if _, e = Fingerprint(path); e != nil {
			return nil, e
		}
		original, e = readText(path)
		if e != nil {
			return nil, e
		}
		if fmt.Sprintf("%x", sha256.Sum256([]byte(original))) != expectedSha {
			return nil, fmt.Errorf("Conversation changed before editing")
		}
	}
	previous, e := Read(directory, id)
	if e != nil {
		if expectedSha == "" {
			return nil, e
		}
		metadata, err := ParseMetadata(original)
		if err != nil {
			return nil, err
		}
		if metadata.Get("id") != id {
			return nil, fmt.Errorf("Conversation identity mismatch")
		}
		previous = New("chat", New("metadata", metadata))
	}
	if create && previous != nil {
		return nil, fmt.Errorf("Conversation already exists")
	}
	if previous == nil && !create && m.Has("revision") {
		return nil, fmt.Errorf("Conversation was deleted; a stale snapshot cannot restore it")
	}
	var revision any = float64(0)
	if previous != nil {
		revision = fallback(obj(obj(previous.Get("chat")).Get("metadata")).Get("revision"), float64(0))
		if !strictEqual(revision, fallback(m.Get("revision"), float64(0))) {
			return nil, errConversationChanged
		}
		if observed != "" {
			current, e := Fingerprint(path)
			if e != nil {
				return nil, e
			}
			if current != observed {
				return nil, errConversationChanged
			}
		}
	}
	next := chat.Copy()
	nextRevision := incrementRevision(revision)
	nextMetadata := m.Copy()
	nextMetadata.Set("revision", nextRevision)
	next.Set("metadata", nextMetadata)
	beforePolicy := next
	if updateReadState || mutationPolicy {
		next = obj(clone(next))
	}
	if mutationPolicy {
		mutationCleanup(obj(previous.Get("chat")), next)
	}
	next, e = invalidateQueue(next, obj(previous.Get("chat")))
	if e != nil {
		return nil, e
	}
	next = invalidateFollowUp(next, obj(previous.Get("chat")))
	if updateReadState {
		chatRunReadChanges(obj(previous.Get("chat")), next)
	}
	text, e := Serialize(next)
	if e != nil {
		return nil, e
	}
	persisted, e := Parse(jsonvalue.UTF8(text))
	if e != nil {
		return nil, e
	}
	// Serialization can be substantial for a long conversation. Check again at
	// publication so an external edit during that work is retained for retry.
	if previous != nil && observed != "" {
		current, err := Fingerprint(path)
		if errors.Is(err, os.ErrNotExist) {
			return nil, errConversationChanged
		}
		if err != nil {
			return nil, err
		}
		if current != observed {
			return nil, errConversationChanged
		}
	}
	if e = Atomic(path, text, create); e != nil {
		return nil, e
	}
	if e = Place(directory, obj(next.Get("metadata"))); e != nil {
		return nil, e
	}
	path, e = Path(directory, id)
	if e != nil {
		return nil, e
	}
	fingerprint, e := Fingerprint(path)
	if e != nil {
		return nil, e
	}
	documentCache.Lock()
	rememberDocumentLocked(path, fingerprint, persisted)
	documentCache.Unlock()
	return New("revision", nextRevision, "fingerprint", fingerprint, "canonical", Changes(beforePolicy, persisted)), nil
}
func sequence(directory string) (float64, error) {
	path := filepath.Join(directory, ".message-sequence")
	info, e := storage.Lstat(path)
	if e == nil {
		if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
			return 0, fmt.Errorf("Message sequence must be a regular file")
		}
		text, e := storage.ReadFile(path)
		if e != nil {
			return 0, e
		}
		v := jsNumber(string(text))
		if !safeInt(v) || num(v) < 0 {
			return 0, fmt.Errorf("Invalid message sequence")
		}
		return num(v), nil
	}
	if !errors.Is(e, os.ErrNotExist) {
		return 0, e
	}
	files, e := Files(directory)
	if e != nil {
		return 0, e
	}
	var high float64
	for _, v := range files {
		row, e := Read(directory, str(obj(v).Get("id")))
		if e != nil || row == nil {
			continue
		}
		chat := obj(row.Get("chat"))
		if truth(obj(obj(chat.Get("metadata")).Get("meta")).Get("deleted")) {
			continue
		}
		for _, m := range arr(chat.Get("messages")) {
			if n := num(obj(m).Get("id")); n > high {
				high = n
			}
		}
	}
	return high, nil
}
func runStore(r *Object) (any, error) {
	directory, id := str(r.Get("directory")), str(r.Get("id"))
	switch r.Get("op") {
	case "path":
		return Path(directory, id)
	case "files":
		return Files(directory)
	case "read":
		return Read(directory, id)
	case "confirm-publication":
		return nil, ConfirmPublication(directory, id)
	case "read-metadata":
		path, e := Path(directory, id)
		if e != nil {
			return nil, e
		}
		if _, e = Fingerprint(path); e != nil {
			return nil, e
		}
		text, e := readText(path)
		if e != nil {
			return nil, e
		}
		return ParseMetadata(text)
	case "write":
		chat := obj(r.Get("chat"))
		if r.Has("changes") {
			row, e := Read(directory, id)
			if e != nil {
				if str(r.Get("expectedSha256")) != "" {
					return New("needDocument", true), nil
				}
				return nil, e
			}
			if row == nil {
				return New("needDocument", true), nil
			}
			updated, e := ApplyChanges(clone(row.Get("chat")), arr(r.Get("changes")))
			if e != nil {
				return nil, e
			}
			chat = obj(updated)
			if truth(r.Get("hasRevision")) {
				obj(chat.Get("metadata")).Set("revision", r.Get("revision"))
			} else {
				obj(chat.Get("metadata")).Del("revision")
			}
		}
		return Write(directory, chat, truth(r.Get("create")), str(r.Get("expectedSha256")), str(r.Get("observed")), truth(r.Get("updateReadState")), truth(r.Get("mutationPolicy")))
	case "place":
		return nil, Place(directory, obj(r.Get("metadata")))
	case "fingerprint":
		path, e := Path(directory, id)
		if e != nil {
			return nil, e
		}
		revision, e := Fingerprint(path)
		if errors.Is(e, os.ErrNotExist) {
			return nil, nil
		}
		return revision, e
	case "root":
		if e := realDirectory(directory); e != nil {
			return nil, e
		}
		if truth(r.Get("create")) {
			return true, storage.MkdirAllDurable(directory, 0700, (*os.File).Sync)
		}
		_, e := storage.Lstat(directory)
		if errors.Is(e, os.ErrNotExist) {
			return false, nil
		}
		return e == nil, e
	case "remove":
		path, e := Path(directory, id)
		if e != nil {
			return nil, e
		}
		document, err := Read(directory, id)
		if err != nil {
			return nil, err
		}
		rows, err := queueRows(obj(document.Get("chat")))
		if err != nil {
			return nil, err
		}
		if len(rows) > 0 {
			_, err = Write(directory, queueDeletedChat(obj(document.Get("chat"))), false, "", str(document.Get("fingerprint")))
			return nil, err
		}
		return nil, storage.RemoveRegular(path, storage.Remove, (*os.File).Sync)
	case "next-id", "seed-ids":
		if e := realDirectory(directory); e != nil {
			return nil, e
		}
		if e := storage.MkdirAllDurable(directory, 0700, (*os.File).Sync); e != nil {
			return nil, e
		}
		previous, e := sequence(directory)
		if e != nil {
			return nil, e
		}
		next := previous + 1
		if r.Get("op") == "seed-ids" {
			v := r.Get("highWater")
			if !safeInt(v) || num(v) < 0 {
				return nil, fmt.Errorf("Invalid legacy message sequence")
			}
			if num(v) > previous {
				next = num(v)
			} else {
				next = previous
			}
			if _, e = storage.Lstat(filepath.Join(directory, ".message-sequence")); e == nil && previous >= num(v) {
				return nil, nil
			}
		}
		if !safeInt(next) {
			return nil, fmt.Errorf("Message sequence exhausted")
		}
		if e = Atomic(filepath.Join(directory, ".message-sequence"), string(Encode(next))+"\n", false); e != nil {
			return nil, e
		}
		return next, nil
	}
	return nil, fmt.Errorf("Unknown conversation operation %s", str(r.Get("op")))
}

var decimalNumber = regexp.MustCompile(`^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$`)
var hexNumber = regexp.MustCompile(`^[0-9a-fA-F]+$`)
var octalNumber = regexp.MustCompile(`^[0-7]+$`)
var binaryNumber = regexp.MustCompile(`^[01]+$`)

func jsNumber(s string) float64 {
	s = strings.Trim(s, " \t\r\n\v\f\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff")
	if s == "" {
		return 0
	}
	if len(s) > 2 && s[0] == '0' {
		base := 0
		switch s[1] {
		case 'x', 'X':
			base = 16
		case 'o', 'O':
			base = 8
		case 'b', 'B':
			base = 2
		}
		if base != 0 {
			pattern := hexNumber
			if base == 8 {
				pattern = octalNumber
			} else if base == 2 {
				pattern = binaryNumber
			}
			if !pattern.MatchString(s[2:]) {
				return -1
			}
			n, e := strconv.ParseUint(s[2:], base, 64)
			if e != nil {
				return -1
			}
			return float64(n)
		}
	}
	if !decimalNumber.MatchString(s) {
		return -1
	}
	v, e := strconv.ParseFloat(s, 64)
	if e != nil {
		return -1
	}
	return v
}
