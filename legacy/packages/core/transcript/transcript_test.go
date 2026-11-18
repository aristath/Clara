package transcript

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestCleanTranscriptKeepsPublicWordsAndCodeWithoutInternalPayloads(t *testing.T) {
	rows := []any{
		j.New("role", "system", "content", "SYSTEM_SECRET"),
		j.New("role", "user", "content", "Explain <think> literally"),
		j.New("role", "assistant", "actions", j.New("private", "ACTION_SECRET"), "content", j.New("parts", []any{
			j.New("type", "text", "text", "<THINK>REASONING_SECRET"),
			j.New("type", "tool_call", "id", "call", "name", "secret_tool", "args", j.New("password", "ARG_SECRET")),
			j.New("type", "tool_result", "id", "call", "name", "secret_tool", "result", "RESULT_SECRET"),
			j.New("type", "text", "text", "</THINK>Public answer\n\n```html\n<think>example</think>\n```"),
		})),
		j.New("role", "assistant", "content", "<think>UNFINISHED_SECRET"),
		j.New("role", "user", "content", j.New("parts", []any{
			j.New("type", "image", "assetId", "secret-id", "filename", "PRIVATE_FILENAME", "mimeType", "image/png"),
			j.New("type", "external_context", "source", "web_upload", "label", "PRIVATE_LABEL", "text", "FILE_SECRET", "capturedAt", float64(1), "untrusted", true),
		})),
	}
	messages := Clean(rows)
	got := string(Markdown("  Example\n chat  ", messages))
	for _, secret := range []string{"SYSTEM_SECRET", "ACTION_SECRET", "REASONING_SECRET", "ARG_SECRET", "RESULT_SECRET", "UNFINISHED_SECRET", "PRIVATE_FILENAME", "PRIVATE_LABEL", "FILE_SECRET", "secret-id"} {
		if strings.Contains(got, secret) {
			t.Fatalf("leaked %s", secret)
		}
	}
	for _, public := range []string{"# Example chat", "Explain <think> literally", "Public answer", "<think>example</think>", "[Image attached]", "[File attached]"} {
		if !strings.Contains(got, public) {
			t.Fatalf("lost %q in %s", public, got)
		}
	}
	if len(messages) != 3 {
		t.Fatal(messages)
	}
}

func TestPDFUnicodeLongWordsAndPagination(t *testing.T) {
	messages := []Message{
		{"user", "Καλημέρα, Clara! ❤️ 😀\n\nCan you explain this?"},
		{"assistant", "## A readable answer\n\nThis has **bold words**, *emphasis*, a [link](https://example.com), and some Greek: Ευχαριστώ πολύ.\n\n- First item\n- Second item\n\n> A quotation.\n\n```go\nfmt.Println(\"Καλημέρα\")\n" + strings.Repeat("long_identifier_", 12) + "\n```\n\n| Item | Value |\n| --- | --- |\n| Name | Clara |\n\n" + strings.Repeat("This paragraph wraps cleanly across several pages. ", 60)},
	}
	data, err := PDF(context.Background(), "A shared conversation", messages)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.HasPrefix(data, []byte("%PDF-")) {
		t.Fatal("not a PDF")
	}
	if bytes.Count(data, []byte("/Type /Page\n")) < 2 {
		t.Fatal("long transcript was not paginated")
	}
	// Optional development fixture for independent PDF text/size/render inspection.
	if directory := os.Getenv("CLARA_TRANSCRIPT_PDF_FIXTURE"); directory != "" {
		if err := os.WriteFile(filepath.Join(directory, "transcript.pdf"), data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := PDF(ctx, "Cancelled", messages); err != context.Canceled {
		t.Fatalf("cancelled render: %v", err)
	}
}
