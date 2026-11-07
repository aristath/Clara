package domains

import (
	"mime"
	"net/http"
	"strings"

	"github.com/aristath/Clara/packages/core/transcript"
	j "github.com/aristath/go-storage/jsonvalue"
)

type chatExport struct {
	filename  string
	mediaType string
	data      []byte
}

func (file chatExport) write(w http.ResponseWriter) {
	w.Header().Set("Content-Type", file.mediaType)
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": file.filename}))
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(file.data)
}

func (h *Handler) conversationExport(r *http.Request, fields, session *j.Object) (int, any, error) {
	format := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("format")))
	if format != "markdown" && format != "pdf" {
		return 0, nil, failure{400, "Export format must be markdown or pdf"}
	}
	value, err := h.conversationRead(fields, "messages")
	if err != nil {
		return 0, nil, err
	}
	rows, ok := value.([]any)
	if !ok {
		return 0, nil, failure{503, "Conversation is unavailable. Please retry the export."}
	}
	messages := transcript.Clean(rows)
	title := stringValue(session.Get("name"))
	file := chatExport{mediaType: "text/markdown; charset=utf-8", data: transcript.Markdown(title, messages)}
	extension := ".md"
	if format == "pdf" {
		file.data, err = transcript.PDF(r.Context(), title, messages)
		if err != nil {
			return 0, nil, err
		}
		file.mediaType, extension = "application/pdf", ".pdf"
	}
	name := strings.Map(func(r rune) rune {
		if r >= 'a' && r <= 'z' || r >= '0' && r <= '9' {
			return r
		}
		return ' '
	}, strings.ToLower(title))
	name = strings.Join(strings.Fields(name), "-")
	if name == "" {
		name = "transcript"
	}
	if len(name) > 200 {
		name = strings.TrimRight(name[:200], "-")
	}
	file.filename = "clara-chat-" + name + extension
	return 200, file, nil
}
