package identity

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"unicode"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"github.com/aristath/go-storage/records"
	textunicode "golang.org/x/text/encoding/unicode"
)

type Revision struct {
	Version        int64       `json:"version"`
	UpdatedAt      int64       `json:"updatedAt"`
	Content        string      `json:"content"`
	SoulDefinition *Definition `json:"soulDefinition,omitempty"`
}

type Store struct {
	UsersRoot, User, DefaultUser string
	Now                          int64
	Warnings                     []string
}

var userName = regexp.MustCompile(`[^a-z0-9_-]+`)
var revisionName = regexp.MustCompile(`^\d{6,}(?:\.md)?$`)

func (s *Store) Owner(target, user string) (string, error) {
	user = strings.TrimFunc(user, func(r rune) bool { return r == '\ufeff' || r != '\u0085' && unicode.IsSpace(r) })
	user = strings.Trim(userName.ReplaceAllString(strings.ToLower(user), "-"), "-")
	if user == "" {
		return "", errors.New("user id is required")
	}
	if target == "soul" && user == "clara" {
		return s.DefaultUser, nil
	}
	return user, nil
}
func (s *Store) Directory(target, user string) (string, error) {
	if target != "soul" && target != "user" {
		return "", errors.New("Identity target must be soul or user")
	}
	owner, err := s.Owner(target, user)
	if err != nil {
		return "", err
	}
	return filepath.Join(s.UsersRoot, owner, "identity", target), nil
}
func numbers(directory string) ([]int64, error) {
	entries, err := storage.ReadDirectory(directory)
	if os.IsNotExist(err) {
		return []int64{}, nil
	}
	if err != nil {
		return nil, err
	}
	values := []int64{}
	for _, e := range entries {
		if revisionName.MatchString(e.Name()) {
			n, err := strconv.ParseInt(strings.TrimSuffix(e.Name(), ".md"), 10, 64)
			if err == nil && n > 0 && n <= 9007199254740991 {
				values = append(values, n)
			}
		}
	}
	sort.Slice(values, func(i, k int) bool { return values[i] > values[k] })
	return values, nil
}
func (s *Store) Next(target, user string) (int64, error) {
	dir, err := s.Directory(target, user)
	if err != nil {
		return 0, err
	}
	ns, err := numbers(dir)
	if err != nil {
		return 0, err
	}
	return nextNumber(ns), nil
}
func nextNumber(ns []int64) int64 {
	if len(ns) > 0 {
		return ns[0] + 1
	}
	return 1
}
func revisionPath(dir string, version int64) string {
	return filepath.Join(dir, fmt.Sprintf("%06d.md", version))
}
func soulPath(dir string, version int64) string {
	return filepath.Join(dir, fmt.Sprintf("%06d", version))
}
func readText(path, message string) (string, error) {
	data, err := storage.ReadRegularFile(path)
	if errors.Is(err, storage.ErrNotRegular) || errors.Is(err, syscall.ELOOP) {
		return "", errors.New(message)
	}
	if err != nil {
		return "", err
	}
	data, err = textunicode.UTF8.NewDecoder().Bytes(data)
	return string(data), err
}
func validNumber(n float64) bool {
	return !math.IsNaN(n) && !math.IsInf(n, 0) && n >= 0 && n <= 9007199254740991 && math.Trunc(n) == n
}
func ReadRevision(dir string, version int64) (*Revision, error) {
	if filepath.Base(dir) == "soul" {
		return ReadSoul(dir, version)
	}
	text, err := readText(revisionPath(dir, version), "Identity revisions must be regular files")
	if err != nil {
		return nil, err
	}
	end := strings.Index(text[min(4, len(text)):], "\n---\n")
	if !strings.HasPrefix(text, "---\n") || end < 0 {
		return nil, errors.New("Identity metadata is unreadable")
	}
	end += 4
	var meta struct {
		Version   float64  `json:"version"`
		UpdatedAt *float64 `json:"updatedAt"`
		SHA       string   `json:"sha256"`
	}
	if err := json.Unmarshal([]byte(text[4:end]), &meta); err != nil {
		return nil, err
	}
	content := text[end+5:]
	if meta.Version != float64(version) || meta.UpdatedAt == nil || !validNumber(*meta.UpdatedAt) || meta.SHA != records.Digest(content) {
		return nil, errors.New("Identity revision is incomplete or damaged")
	}
	return &Revision{Version: version, UpdatedAt: int64(*meta.UpdatedAt), Content: content}, nil
}
func (s *Store) Read(target, user string) (*Revision, error) {
	r, _, err := s.readCurrent(target, user)
	return r, err
}

// Inspect one directory listing, retaining damaged numbers and stopping at the
// newest readable revision. Readers never need to load the complete history.
func (s *Store) readCurrent(target, user string) (*Revision, int64, error) {
	dir, err := s.Directory(target, user)
	if err != nil {
		return nil, 0, err
	}
	ns, err := numbers(dir)
	if err != nil {
		return nil, 0, err
	}
	for _, n := range ns {
		r, e := ReadRevision(dir, n)
		if e == nil {
			return r, nextNumber(ns), nil
		}
		s.warn(target, user, n, e)
	}
	if len(ns) > 0 {
		return nil, 0, fmt.Errorf("Identity %s/%s has no readable revisions; existing files were preserved", user, target)
	}
	return nil, 1, nil
}
func (s *Store) List(target, user string) ([]*Revision, error) {
	dir, err := s.Directory(target, user)
	if err != nil {
		return nil, err
	}
	ns, err := numbers(dir)
	if err != nil {
		return nil, err
	}
	out := []*Revision{}
	for _, n := range ns {
		r, e := ReadRevision(dir, n)
		if e == nil {
			out = append(out, r)
		} else {
			s.warn(target, user, n, e)
		}
	}
	if len(ns) > 0 && len(out) == 0 {
		return nil, fmt.Errorf("Identity %s/%s has no readable revisions; existing files were preserved", user, target)
	}
	return out, nil
}
func (s *Store) warn(target, user string, n int64, e error) {
	s.Warnings = append(s.Warnings, fmt.Sprintf("Identity %s/%s revision %d needs repair: %v", user, target, n, e))
}
func (s *Store) Get(target, user string) string {
	r, e := s.Read(target, user)
	if e != nil {
		s.Warnings = append(s.Warnings, "Identity unavailable; conversation continues: "+e.Error())
	}
	if r == nil {
		return ""
	}
	return r.Content
}
func (s *Store) Load(user, mode string) map[string]any {
	soul := ""
	r, e := s.Read("soul", user)
	if e != nil {
		s.Warnings = append(s.Warnings, "SOUL unavailable; conversation continues: "+e.Error())
	} else if r != nil {
		soul = r.SoulDefinition.Compose(mode)
	}
	return map[string]any{"soul": soul, "user": s.Get("user", user)}
}
func (s *Store) Snapshot(user string) (any, error) {
	soul, ns, e := s.readCurrent("soul", user)
	if e != nil {
		return nil, e
	}
	userDoc, nu, e := s.readCurrent("user", user)
	if e != nil {
		return nil, e
	}
	text, utext := "", ""
	sv, uv := int64(0), int64(0)
	definition := CoreDefinition("")
	if soul != nil {
		text = soul.Content
		sv = soul.Version
		definition = soul.SoulDefinition
	}
	if userDoc != nil {
		utext = userDoc.Content
		uv = userDoc.Version
	}
	return map[string]any{"soul": text, "soulDefinition": definition, "user": utext, "versions": map[string]int64{"soul": sv, "user": uv}, "nextVersions": map[string]int64{"soul": ns, "user": nu}}, nil
}
func WriteRevision(dir string, r *Revision) (bool, error) {
	if r.Version < 1 || r.Version > 9007199254740991 || r.UpdatedAt < 0 || r.UpdatedAt > 9007199254740991 {
		return false, errors.New("Invalid identity revision")
	}
	exists, err := storage.Exists(soulPath(dir, r.Version))
	if err != nil {
		return false, err
	}
	if exists {
		return false, &os.PathError{Op: "publish", Path: soulPath(dir, r.Version), Err: syscall.EEXIST}
	}
	meta := j.New("version", float64(r.Version), "updatedAt", float64(r.UpdatedAt), "sha256", records.Digest(r.Content))
	data := []byte("---\n" + string(j.Encode(meta)) + "\n---\n" + j.UTF8(r.Content))
	return storage.WriteFile(revisionPath(dir, r.Version), data, true)
}
