package identity

import (
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"github.com/aristath/go-storage/records"
	textunicode "golang.org/x/text/encoding/unicode"
	"golang.org/x/text/unicode/norm"
)

var presenceName = regexp.MustCompile(`^[a-f0-9]{64}$`)

// Core's public writes are synchronous; retain that ordering for concurrent
// native callers too. Identity queries and presence reads do not take this lock.
var presenceWrites sync.Mutex

type presenceSyntax struct{ raw string }

func (e presenceSyntax) Error() string { return "Invalid presence metadata JSON" }
func presenceString(v any) string      { s, _ := v.(string); return s }
func presenceKey(s string) string {
	// FieldsFunc retains the original string slices, including lone UTF16 units.
	return strings.Join(strings.FieldsFunc(norm.NFC.String(s), func(r rune) bool { return j.Trim(string(r)) == "" }), " ")
}

type presenceDates struct {
	known   *j.Object
	missing map[string]bool
}

var presenceDateNeeded = errors.New("Presence timestamp needs the host date codec")

func canonicalPresenceTime(value string) bool {
	if len(value) != 24 || value[4] != '-' || value[7] != '-' || value[10] != 'T' || value[13] != ':' || value[16] != ':' || value[19] != '.' || value[23] != 'Z' {
		return false
	}
	for _, i := range []int{0, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15, 17, 18, 20, 21, 22} {
		if value[i] < '0' || value[i] > '9' {
			return false
		}
	}
	return true
}
func (d *presenceDates) parse(value string) (time.Time, error) {
	// All current writes have this spelling. Older accepted spellings use the
	// host's Date.parse rather than an approximation of its permissive parser.
	if canonicalPresenceTime(value) {
		if at, err := time.Parse(time.RFC3339Nano, value); err == nil {
			return at, nil
		}
	}
	if d.known.Has(value) {
		codec, ok := d.known.Get(value).(*j.Object)
		if !ok {
			return time.Time{}, errors.New("Invalid presence timestamp codec")
		}
		at, ok := codec.Get("at").(float64)
		if !ok || math.IsNaN(at) || math.IsInf(at, 0) || math.Abs(at) > 8640000000000000 {
			return time.Time{}, errors.New("Invalid presence metadata")
		}
		return time.UnixMilli(int64(at)), nil
	}
	d.missing[value] = true
	return time.Time{}, presenceDateNeeded
}

func presenceISO(at float64) (string, error) {
	if math.IsNaN(at) || math.IsInf(at, 0) || math.Abs(at) > 8640000000000000 {
		return "", errors.New("Invalid time value")
	}
	t := time.UnixMilli(int64(at)).UTC()
	if y := t.Year(); y < 0 || y > 9999 {
		return fmt.Sprintf("%+07d%s", y, t.Format("-01-02T15:04:05.000Z")), nil
	}
	return t.Format("2006-01-02T15:04:05.000Z"), nil
}
func presenceContextDate(at time.Time) string {
	at = at.UTC()
	if y := at.Year(); y < 0 || y > 9999 {
		return fmt.Sprintf("%+07d%s", y, at.Format("-01-02T15:04:05Z"))
	}
	return at.Format("2006-01-02T15:04:05Z")
}
func presenceRead(directory, id string, dates *presenceDates) (*j.Object, error) {
	if !presenceName.MatchString(id) {
		return nil, errors.New("Invalid presence entry id; use presence_read to list entries.")
	}
	data, err := storage.ReadRegularFile(filepath.Join(j.UTF8(directory), id+".md"))
	if err != nil {
		if errors.Is(err, storage.ErrNotRegular) {
			if info, e := storage.Lstat(filepath.Join(j.UTF8(directory), id+".md")); e == nil && info.IsDir() {
				return nil, &os.PathError{Op: "read", Path: filepath.Join(j.UTF8(directory), id+".md"), Err: syscall.EISDIR}
			}
		}
		return nil, err
	}
	data, err = textunicode.UTF8.NewDecoder().Bytes(data)
	if err != nil {
		return nil, err
	}
	raw := string(data)
	end := strings.Index(raw[min(4, len(raw)):], "\n---\n")
	if !strings.HasPrefix(raw, "---\n") || end < 0 {
		return nil, errors.New("Unreadable presence metadata")
	}
	end += 4
	value, err := j.Decode([]byte(raw[4:end]))
	if err != nil {
		return nil, presenceSyntax{raw[4:end]}
	}
	meta, ok := value.(*j.Object)
	if !ok || meta == nil || meta.Get("id") != id {
		return nil, errors.New("Invalid presence metadata")
	}
	at, ok := meta.Get("created_at").(string)
	if !ok {
		return nil, errors.New("Invalid presence metadata")
	}
	if _, err = dates.parse(at); err != nil {
		return nil, err
	}
	return j.New("id", id, "created_at", at, "text", raw[end+5:]), nil
}
func presenceHistory(directory string, dates *presenceDates) ([]any, []any, error) {
	files, err := storage.ReadDirectory(j.UTF8(directory))
	if err != nil && !os.IsNotExist(err) {
		return nil, nil, err
	}
	entries, warnings := []any{}, []any{}
	for _, file := range files {
		id := strings.TrimSuffix(file.Name(), ".md")
		if file.Name() != id+".md" || !presenceName.MatchString(id) {
			continue
		}
		entry, err := presenceRead(directory, id, dates)
		if err != nil {
			warnings = append(warnings, "Presence entry "+id+" is unreadable; it was preserved.")
		} else {
			entries = append(entries, entry)
		}
	}
	legacy := len(dates.missing) > 0
	for _, entry := range entries {
		if !canonicalPresenceTime(presenceString(entry.(*j.Object).Get("created_at"))) {
			legacy = true
		}
	}
	if legacy {
		// Locale keys accompany only legacy spellings. The host supplies its exact
		// Date.parse/localeCompare representation; Go keeps filtering and ordering.
		for _, entry := range entries {
			value := presenceString(entry.(*j.Object).Get("created_at"))
			if !dates.known.Has(value) {
				dates.missing[value] = true
			}
		}
	}
	if len(dates.missing) > 0 {
		return nil, nil, presenceDateNeeded
	}
	sort.SliceStable(entries, func(a, b int) bool {
		x, y := entries[a].(*j.Object), entries[b].(*j.Object)
		xTime, yTime := presenceString(x.Get("created_at")), presenceString(y.Get("created_at"))
		if xTime != yTime {
			// The generated, fixed-width UTC spelling has the same lexical and locale
			// order. Keep collation for older accepted timestamp representations.
			if canonicalPresenceTime(xTime) && canonicalPresenceTime(yTime) {
				return xTime > yTime
			}
			xOrder := dates.known.Get(xTime).(*j.Object).Get("order").(float64)
			yOrder := dates.known.Get(yTime).(*j.Object).Get("order").(float64)
			if xOrder != yOrder {
				return xOrder > yOrder
			}
		}
		return presenceString(y.Get("id")) < presenceString(x.Get("id"))
	})
	return entries, warnings, nil
}
func presenceUnique(entries []any) []any {
	result := []any{}
	seen := map[string]bool{}
	for _, entry := range entries {
		key := presenceKey(presenceString(entry.(*j.Object).Get("text")))
		if !seen[key] {
			seen[key] = true
			result = append(result, entry)
		}
	}
	return result
}
func presenceNumber(value any) float64 {
	if value == nil {
		return 0
	}
	if n, ok := j.Number(value).(float64); ok {
		return n
	}
	return math.NaN()
}
func presenceEnd(end float64, length int) int {
	if math.IsNaN(end) {
		end = 0
	}
	end = math.Trunc(end)
	if end < 0 {
		end = math.Max(0, float64(length)+end)
	}
	return int(math.Min(float64(length), end))
}
func presenceDirectory(q *j.Object) (string, error) {
	if q.Has("directory") {
		if dir, ok := q.Get("directory").(string); ok {
			return dir, nil
		}
		return "", errors.New("Presence directory must be a string")
	}
	s := Store{UsersRoot: presenceString(q.Get("usersRoot")), User: presenceString(q.Get("user")), DefaultUser: presenceString(q.Get("defaultUser"))}
	if s.UsersRoot == "" || s.User == "" || s.DefaultUser == "" {
		return "", errors.New("Presence root and user context are required")
	}
	owner, err := s.Owner("soul", s.User)
	return filepath.Join(s.UsersRoot, owner, "presence"), err
}
func runPresence(q *j.Object, dates *presenceDates) (any, bool, error) {
	op := presenceString(q.Get("op"))
	limit := presenceNumber(q.Get("limit"))
	if op == "list" && (!q.Has("limit") || math.IsNaN(limit) || limit == 0) {
		limit = 10
	}
	// Context disabled means no storage lookup, even if storage is unavailable.
	if op == "context" && limit == 0 {
		return "Saved presence entries are not included in this context.", false, nil
	}
	directory, err := presenceDirectory(q)
	if err != nil {
		return nil, false, err
	}
	switch op {
	case "directory":
		return directory, false, nil
	case "read":
		value, err := presenceRead(directory, presenceString(q.Get("id")), dates)
		return value, false, err
	case "prepare-write":
		if err := storage.RealDirectory(j.UTF8(directory)); err != nil {
			return nil, false, err
		}
		if err := storage.MkdirAllDurable(j.UTF8(directory), 0700, (*os.File).Sync); err != nil {
			return nil, false, err
		}
		guard, err := storage.SnapshotDirectory(j.UTF8(directory))
		if err != nil {
			return nil, false, err
		}
		return j.New("path", guard.Path, "id", guard.ID), false, nil
	case "write":
		return presenceWrite(q, directory, dates)
	case "list", "unique", "context":
		entries, warnings, err := presenceHistory(directory, dates)
		if err != nil {
			if op == "context" {
				return "Saved presence is temporarily unavailable.", false, nil
			}
			return nil, false, err
		}
		if op == "unique" || op == "context" {
			entries = presenceUnique(entries)
		}
		start := 0
		if before := presenceString(q.Get("before")); before != "" && op == "list" {
			start = -1
			for i, entry := range entries {
				if entry.(*j.Object).Get("id") == before {
					start = i + 1
					break
				}
			}
			if start < 0 {
				return nil, false, errors.New("Presence cursor is unavailable; list again without before.")
			}
		}
		end := max(start, presenceEnd(float64(start)+limit, len(entries)))
		if op == "list" && end == start && start < len(entries) {
			end = min(len(entries), start+10)
		}
		page := entries[start:end]
		if op == "context" {
			lines := []string{}
			if len(warnings) > 0 {
				lines = append(lines, "Some saved presence entries are temporarily unreadable; they have not been deleted.")
			}
			if len(entries) == 0 && len(warnings) == 0 {
				lines = append(lines, "No presence entries saved yet.")
			}
			for _, value := range page {
				entry := value.(*j.Object)
				at, _ := dates.parse(presenceString(entry.Get("created_at")))
				lines = append(lines, "- "+presenceContextDate(at)+": "+string(j.Encode(entry.Get("text"))))
			}
			return strings.Join(lines, "\n"), false, nil
		}
		if op == "unique" {
			return j.New("entries", page, "warnings", warnings), false, nil
		}
		var next any
		if end < len(entries) && len(page) > 0 {
			next = page[len(page)-1].(*j.Object).Get("id")
		}
		return j.New("entries", page, "next_before", next, "warnings", warnings), false, nil
	}
	return nil, false, fmt.Errorf("Unknown presence operation %s", op)
}
func presenceWrite(q *j.Object, directory string, dates *presenceDates) (any, bool, error) {
	presenceWrites.Lock()
	defer presenceWrites.Unlock()
	guard, ok := q.Get("guard").(*j.Object)
	if !ok || guard == nil {
		return nil, false, errors.New("Presence write requires its prepared directory")
	}
	bound := storage.DirectoryIdentity{Path: presenceString(guard.Get("path")), ID: presenceString(guard.Get("id"))}
	actual, err := filepath.Abs(j.UTF8(directory))
	if err != nil || bound.Path != actual {
		return nil, false, errors.New("Presence write directory does not match its prepared storage")
	}
	if err = bound.Check(); err != nil {
		return nil, true, err
	}
	text, ok := q.Get("text").(string)
	if !ok || j.Trim(text) == "" {
		return nil, false, errors.New("Presence text must not be empty.")
	}
	entries, _, err := presenceHistory(directory, dates)
	if err != nil {
		return nil, true, err
	}
	key := presenceKey(text)
	for _, entry := range entries {
		if presenceKey(presenceString(entry.(*j.Object).Get("text"))) == key {
			return confirmPresence(entry.(*j.Object), &bound)
		}
	}
	invocation, ok := q.Get("invocationId").(string)
	if !ok {
		return nil, false, errors.New("Presence invocation must be a string")
	}
	id := records.Digest(invocation)
	at, err := presenceISO(presenceNumber(q.Get("at")))
	if err != nil {
		return nil, false, err
	}
	entry := j.New("id", id, "created_at", at, "text", text)
	data := []byte("---\n" + string(j.Encode(j.New("id", id, "created_at", at))) + "\n---\n" + j.UTF8(text))
	path := filepath.Join(actual, id+".md")
	if err = bound.Check(); err != nil {
		return nil, true, err
	}
	published, err := storage.WriteFile(path, data, true)
	if os.IsExist(err) {
		previous, e := presenceRead(directory, id, dates)
		if e != nil {
			return nil, false, e
		}
		// A lost reply can contain an unmatched UTF16 unit that its UTF8 file
		// replaced. Exact saved bytes, timestamp and invocation identify our effect.
		if q.Get("recovering") == true && previous.Get("created_at") == at && previous.Get("text") == j.UTF8(text) {
			previous = entry
		}
		if presenceKey(presenceString(previous.Get("text"))) != key && previous.Get("text") != j.UTF8(text) {
			return nil, false, errors.New("This invocation already saved different presence text; inspect the original receipt.")
		}
		return confirmPresence(previous, &bound)
	}
	if err == nil {
		if err = bound.Check(); err != nil {
			return nil, true, err
		}
	}
	return entry, published, err
}
func confirmPresence(entry *j.Object, bound *storage.DirectoryIdentity) (any, bool, error) {
	err := bound.Check()
	if err == nil {
		err = storage.ConfirmPublication(filepath.Join(bound.Path, presenceString(entry.Get("id"))+".md"))
	}
	return entry, err != nil, err
}
