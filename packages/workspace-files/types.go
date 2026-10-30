// Package workspacefiles implements Clara's shared Files workspace.
package workspacefiles

import (
	"path/filepath"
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
var mimeTypes = map[string]string{
	".avif": "image/avif",
	".gif":  "image/gif",
	".jpg":  "image/jpeg",
	".jpeg": "image/jpeg",
	".png":  "image/png",
	".svg":  "image/svg+xml",
	".webp": "image/webp",
	".aac":  "audio/aac",
	".flac": "audio/flac",
	".m4a":  "audio/mp4",
	".mp3":  "audio/mpeg",
	".oga":  "audio/ogg",
	".ogg":  "audio/ogg",
	".opus": "audio/ogg",
	".wav":  "audio/wav",
	".avi":  "video/x-msvideo",
	".m4v":  "video/x-m4v",
	".mkv":  "video/x-matroska",
	".mov":  "video/quicktime",
	".mp4":  "video/mp4",
	".webm": "video/webm",
	".doc":  "application/msword",
	".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	".epub": "application/epub+zip",
	".pdf":  "application/pdf",
	".ppt":  "application/vnd.ms-powerpoint",
	".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	".xls":  "application/vnd.ms-excel",
	".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	".zip":  "application/zip",
}

func init() {
	for _, ext := range strings.Fields(".c .conf .cpp .css .csv .env .go .html .js .json .jsonl .log .md .mjs .py .rs .sh .toml .ts .txt .xml .yaml .yml") {
		textExtensions[ext] = true
	}
}

// Node's POSIX extname treats a lone leading dot as part of the filename.
func extension(path string) string {
	name := filepath.Base(path)
	at := strings.LastIndexByte(name, '.')
	if at <= 0 || name == ".." {
		return ""
	}
	return strings.ToLower(name[at:])
}
func isImage(path string) bool { return strings.HasPrefix(mimeTypes[extension(path)], "image/") }
func MimeType(path string) string {
	if mime := mimeTypes[extension(path)]; mime != "" {
		return mime
	}
	if textExtensions[extension(path)] {
		return "text/plain; charset=utf-8"
	}
	return "application/octet-stream"
}
