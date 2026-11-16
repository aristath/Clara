package workspacefiles

import (
	"errors"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"path/filepath"
	"strings"
)

type Workspace struct{ Root, UserID string }
type target struct{ absolute, relative, canonical string }

func CleanPath(path string) (string, error) {
	path = j.Trim(path)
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
	if w.otherUser(path) || privatePath(path) {
		return true
	}
	parts := strings.Split(path, "/")
	if write && (path == "users" || path == "shared" || parts[0] == "users" && (len(parts) == 2 || len(parts) > 2 && parts[2] == "identity")) {
		return true
	}
	return path == "edge" || strings.HasPrefix(path, "edge/")
}

func privatePath(path string) bool {
	parts := strings.Split(path, "/")
	for _, part := range parts {
		if storage.IsTemporaryName(part) {
			return true
		}
	}
	if len(parts) < 2 {
		return false
	}
	switch strings.Join(parts[:2], "/") {
	case "shared/auth.json", "shared/paired-devices.json", "shared/users.json",
		"shared/users.initialized", "shared/security.initialized", "shared/service-auth.json",
		"shared/telegram.json", "shared/telegram-state.json":
		return true
	}
	return false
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
	realBase, err := storage.CanonicalPath(base)
	if err != nil {
		return target{}, err
	}
	var realTarget string
	if mustExist {
		realTarget, err = storage.CanonicalPath(absolute)
	} else {
		realTarget, err = storage.CanonicalWritePath(absolute)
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
