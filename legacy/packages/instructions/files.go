package instructions

import (
	"os"
	"path/filepath"
	"sort"
	"strings"

	storage "github.com/aristath/go-storage"
	"golang.org/x/text/collate"
	"golang.org/x/text/encoding/unicode"
	"golang.org/x/text/language"
)

type FileEntry struct {
	RelPath  string `json:"relPath"`
	FullPath string `json:"fullPath"`
	Source   string `json:"source"`
}
type fileCache struct {
	at    int64
	files []FileEntry
}

func readText(path string) (string, bool, error) {
	data, err := storage.ReadFile(path)
	if os.IsNotExist(err) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	data, err = unicode.UTF8.NewDecoder().Bytes(data)
	return string(data), true, err
}

func collectFiles(root, directory, suffix, source string) ([]FileEntry, error) {
	entries, err := storage.ReadDir(directory)
	if os.IsNotExist(err) {
		return []FileEntry{}, nil
	}
	if err != nil {
		return nil, err
	}
	files := []FileEntry{}
	for _, entry := range entries {
		path := filepath.Join(directory, entry.Name())
		if entry.IsDir() {
			children, err := collectFiles(root, path, suffix, source)
			if err != nil {
				return nil, err
			}
			files = append(files, children...)
		} else if entry.Type().IsRegular() && strings.HasSuffix(entry.Name(), suffix) {
			relative, err := filepath.Rel(root, path)
			if err != nil {
				return nil, err
			}
			files = append(files, FileEntry{relative, path, source})
		}
	}
	return files, nil
}

func (s *Store) fileList(kind, suffix string, cached bool, now int64) ([]FileEntry, error) {
	key := kind + ":" + suffix
	if entry, ok := s.cache[key]; cached && ok && now-entry.at < 5000 {
		return entry.files, nil
	}
	core := filepath.Join(s.CoreRoot, kind)
	overlay := filepath.Join(s.OverlayRoot, kind)
	files, err := collectFiles(core, core, suffix, "core")
	if err != nil {
		return nil, err
	}
	other, err := collectFiles(overlay, overlay, suffix, "overlay")
	if err != nil {
		return nil, err
	}
	positions := map[string]int{}
	for i, file := range files {
		positions[file.RelPath] = i
	}
	for _, file := range other {
		if i, ok := positions[file.RelPath]; ok {
			files[i] = file
		} else {
			positions[file.RelPath] = len(files)
			files = append(files, file)
		}
	}
	order := collate.New(language.English)
	sort.SliceStable(files, func(i, j int) bool { return order.CompareString(files[i].RelPath, files[j].RelPath) < 0 })
	if cached {
		s.cache[key] = fileCache{now, files}
	}
	return files, nil
}
