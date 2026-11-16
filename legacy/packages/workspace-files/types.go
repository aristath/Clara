// Package workspacefiles implements Clara's shared Files workspace.
package workspacefiles

import (
	"github.com/aristath/go-media/filetype"
	"strings"
)

type Entry struct {
	Name      string `json:"name"`
	Path      string `json:"path"`
	Type      string `json:"type"`
	SizeBytes *int64 `json:"sizeBytes"`
	UpdatedAt string `json:"updatedAt"`
	Extension string `json:"extension"`
	TextLike  bool   `json:"textLike"`
	Image     bool   `json:"image"`
}
type Listing struct {
	Path       string  `json:"path"`
	ParentPath *string `json:"parentPath"`
	Entries    []Entry `json:"entries"`
}
type Content struct {
	Path      string `json:"path"`
	Name      string `json:"name"`
	SizeBytes int64  `json:"sizeBytes"`
	UpdatedAt string `json:"updatedAt"`
	Extension string `json:"extension"`
	MimeType  string `json:"mimeType"`
	TextLike  bool   `json:"textLike"`
	Image     bool   `json:"image"`
	Content   string `json:"content"`
	Truncated bool   `json:"truncated"`
	ReadOnly  bool   `json:"readOnly"`
}
type File struct {
	Path         string `json:"path"`
	AbsolutePath string `json:"absolutePath"`
	Filename     string `json:"filename"`
	SizeBytes    int64  `json:"sizeBytes"`
	MimeType     string `json:"mimeType"`
}

var textExtensions = map[string]bool{}

func init() {
	for _, ext := range strings.Fields(".c .conf .cpp .css .csv .env .go .html .js .json .jsonl .log .md .mjs .py .rs .sh .toml .ts .txt .xml .yaml .yml") {
		textExtensions[ext] = true
	}
}

// Node's POSIX extname treats a lone leading dot as part of the filename.
func extension(path string) string { return filetype.ExtensionOf(path) }
func isImage(path string) bool     { return strings.HasPrefix(filetype.MIME(path), "image/") }
func MimeType(path string) string {
	if mime := filetype.MIME(path); mime != "" {
		return mime
	}
	if textExtensions[extension(path)] {
		return "text/plain; charset=utf-8"
	}
	return "application/octet-stream"
}
