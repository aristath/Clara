package playbooks

import (
	"crypto/sha256"
	"fmt"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"path/filepath"
	"sort"
	"strings"
)

func sourceHashes(dir, prefix string) ([]any, error) {
	entries, err := storage.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	sort.Slice(entries, func(i, k int) bool { return j.CompareUTF16(entries[i].Name(), entries[k].Name()) })
	files := []any{}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".") {
			continue
		}
		name := prefix + entry.Name()
		path := filepath.Join(dir, entry.Name())
		if entry.IsDir() {
			children, err := sourceHashes(path, name+"/")
			if err != nil {
				return nil, err
			}
			files = append(files, children...)
		} else if entry.Type().IsRegular() && definitionHashFile(name) {
			data, err := storage.ReadFile(path)
			if err != nil {
				return nil, err
			}
			files = append(files, []any{name, fmt.Sprintf("%x", sha256.Sum256(data))})
		}
	}
	return files, nil
}

func definitionHashFile(name string) bool {
	return includes(strings.ToLower(filepath.Ext(name)), ".js", ".mjs", ".cjs", ".py", ".sh", ".md")
}
