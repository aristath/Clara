package identity

import (
	"errors"
	storage "github.com/aristath/go-storage"
	"path/filepath"
	"regexp"
)

var separators = regexp.MustCompile(`[/\\]`)

func (s *Store) CheckAccess(path string, write bool, profile string) error {
	check := func(candidate string) error {
		rel, err := filepath.Rel(s.UsersRoot, candidate)
		if err != nil {
			return err
		}
		owner := separators.Split(rel, -1)
		if len(owner) < 2 || owner[1] != "identity" || owner[0] == ".." {
			return nil
		}
		if write {
			return errors.New("Use propose_identity_edit to change identity; saved revisions are immutable")
		}
		main, err := s.Owner("soul", s.User)
		if err != nil {
			return err
		}
		if owner[0] != s.User && !(len(owner) > 2 && owner[2] == "soul" && owner[0] == main) {
			return errors.New("Identity belongs to another profile")
		}
		if len(owner) > 2 && owner[2] == "soul" {
			name := owner[len(owner)-1]
			inner := profile == "inner_thought" || profile == "inner_autonomy" || s.User == "clara"
			if !moduleName.MatchString(name) || innerName.MatchString(name) != inner {
				return errors.New("Use read_identity to read your own voice's SOUL modules and ordering")
			}
		}
		return nil
	}
	requested, err := filepath.Abs(path)
	if err != nil {
		return err
	}
	if err = check(requested); err != nil {
		return err
	}
	canonical, err := storage.ResolvePath(requested)
	if err != nil {
		return err
	}
	return check(canonical)
}
