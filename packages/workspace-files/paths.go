package workspacefiles

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"unicode"
)

type Workspace struct{ Root, UserID string }
type target struct{ absolute, relative, canonical string }

func CleanPath(path string) (string, error) {
	// Match JavaScript trim(), including BOM but excluding U+0085.
	path = strings.TrimFunc(path, func(r rune) bool {
		return r == '\ufeff' || r != '\u0085' && unicode.IsSpace(r)
	})
	path = strings.ReplaceAll(path, "\\", "/")
	if strings.HasPrefix(path, "@") {
		path = strings.TrimPrefix(path[1:], "/")
	}
	if strings.HasPrefix(path, "/") || len(path) >= 2 && ((path[0] >= 'a' && path[0] <= 'z') || (path[0] >= 'A' && path[0] <= 'Z')) && path[1] == ':' {
		return "", errors.New("Path must stay inside @/")
	}
	parts := []string{}
	for _, part := range strings.Split(path, "/") {
		if part == "." || part == ".." {
			return "", errors.New("Path may not contain . or .. segments")
		}
		if part != "" {
			parts = append(parts, part)
		}
	}
	return strings.Join(parts, "/"), nil
}
func (w Workspace) otherUser(path string) bool {
	parts := strings.Split(path, "/")
	return len(parts) > 1 && parts[0] == "users" && parts[1] != w.UserID
}
func (w Workspace) protected(path string, write bool) bool {
	if w.otherUser(path) {
		return true
	}
	parts := strings.Split(path, "/")
	if write && (path == "users" || path == "shared" || parts[0] == "users" && (len(parts) == 2 || len(parts) > 2 && parts[2] == "identity")) {
		return true
	}
	if path == "edge" || strings.HasPrefix(path, "edge/") {
		return true
	}
	return path == "shared/service-auth.json" || path == "shared/telegram.json" || path == "shared/telegram-state.json" || path == "shared/users.json"
}
func (w Workspace) authorize(path string, write bool) error {
	// Canonical filesystem names can themselves contain backslashes or @ prefixes.
	// The predecessor applies the same path normalization at both checks.
	normalized, err := CleanPath(path)
	if err != nil {
		return err
	}
	if w.protected(normalized, write) {
		return errors.New("Path is managed by Clara and is not available in Files")
	}
	return nil
}
func inside(base, path string) bool {
	return path == base || strings.HasPrefix(path, strings.TrimSuffix(base, string(filepath.Separator))+string(filepath.Separator))
}
func canonicalWritePath(path string) (string, error) {
	resolved, err := filepath.EvalSymlinks(path)
	if err == nil {
		return resolved, nil
	}
	if !os.IsNotExist(err) {
		return "", err
	}
	_, statErr := os.Lstat(path)
	if statErr == nil {
		return "", err
	} // A dangling link is not a missing descendant.
	if !os.IsNotExist(statErr) {
		return "", statErr
	}
	parent := filepath.Dir(path)
	if parent == path {
		return "", err
	}
	resolved, err = canonicalWritePath(parent)
	if err != nil {
		return "", err
	}
	return filepath.Join(resolved, filepath.Base(path)), nil
}
func (w Workspace) resolve(path string, mustExist, write bool) (target, error) {
	relative, err := CleanPath(path)
	if err != nil {
		return target{}, err
	}
	base, err := filepath.Abs(w.Root)
	if err != nil {
		return target{}, err
	}
	absolute := filepath.Join(base, relative)
	if !inside(base, absolute) {
		return target{}, errors.New("Path escapes @/")
	}
	if err = w.authorize(relative, write); err != nil {
		return target{}, err
	}
	realBase, err := filepath.EvalSymlinks(base)
	if err != nil {
		return target{}, err
	}
	var realTarget string
	if mustExist {
		realTarget, err = filepath.EvalSymlinks(absolute)
	} else {
		realTarget, err = canonicalWritePath(absolute)
	}
	if err != nil {
		return target{}, err
	}
	if !inside(realBase, realTarget) {
		return target{}, errors.New("Path escapes @/")
	}
	canonical, err := filepath.Rel(realBase, realTarget)
	if err != nil {
		return target{}, err
	}
	if canonical == "." {
		canonical = ""
	}
	if err = w.authorize(canonical, write); err != nil {
		return target{}, err
	}
	return target{absolute, relative, canonical}, nil
}
