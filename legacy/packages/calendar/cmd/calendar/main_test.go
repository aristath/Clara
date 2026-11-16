package main

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func configFile(t *testing.T, content string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "calendar.json")
	if err := os.WriteFile(path, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
	return path
}
func TestRunUsesConfigAndReturnsConcreteErrors(t *testing.T) {
	path := configFile(t, `{"timeZone":"UTC","maxRequestBytes":1048576,"maxResponseBytes":1048576,"pageSize":1}`)
	request := `{"operation":"query","query":{"events":[{"id":1,"title":"Daily","at":{"year":2026,"month":1,"day":1},"recurrence":{"@type":"RecurrenceRule","frequency":"daily","count":3}}],"fromMs":1767225600000,"toMs":1767484800000}}`
	var output bytes.Buffer
	if err := run(context.Background(), path, strings.NewReader(request), &output); err != nil {
		t.Fatal(err)
	}
	if strings.Count(output.String(), `"itemId":1`) != 2 || !strings.Contains(output.String(), `"nextCursor":{`) {
		t.Fatal(output.String())
	}
	for _, invalid := range []string{`{"operation":"typo"}`, `{"operation":"query","typo":true}`, `{} {}`} {
		output.Reset()
		if err := run(context.Background(), path, strings.NewReader(invalid), &output); err == nil || output.Len() != 0 {
			t.Fatalf("invalid request %s: %v", invalid, err)
		}
	}
	tiny := configFile(t, `{"timeZone":"UTC","maxRequestBytes":1,"maxResponseBytes":1048576,"pageSize":1}`)
	if err := run(context.Background(), tiny, strings.NewReader(request), &output); err == nil || !strings.Contains(err.Error(), "request exceeds") {
		t.Fatal(err)
	}
	tiny = configFile(t, `{"timeZone":"UTC","maxRequestBytes":1048576,"maxResponseBytes":10,"pageSize":1}`)
	if err := run(context.Background(), tiny, strings.NewReader(request), &output); err == nil || !strings.Contains(err.Error(), "response byte safeguard") {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := run(ctx, path, strings.NewReader(request), &output); err != context.Canceled {
		t.Fatal(err)
	}
}
