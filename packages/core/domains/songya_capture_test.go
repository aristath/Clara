package domains

import (
	"crypto/sha256"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeSongyaCaptureKeepsSpeakerSchemasGuidanceAndOriginalWriteIdentity(t *testing.T) {
	h, _ := nativeAutomationFixture(t)
	store := filepath.Join(h.root, "memory")
	if err := os.MkdirAll(filepath.Join(store, ".types"), 0700); err != nil {
		t.Fatal(err)
	}
	embeddings := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasSuffix(r.URL.Path, "/embeddings") {
			t.Errorf("unexpected provider request %s", r.URL.Path)
			http.Error(w, "unexpected", 500)
			return
		}
		jsonResponse(w, 200, j.New("data", []any{j.New("embedding", []any{1, 0})}))
	}))
	t.Cleanup(embeddings.Close)
	if err := os.WriteFile(filepath.Join(store, "config.json"), j.Encode(j.New("embeddings", j.New("model", "fixture", "base_url", embeddings.URL+"/v1"))), 0600); err != nil {
		t.Fatal(err)
	}
	typePath := filepath.Join(store, ".types", fmt.Sprintf("%x.json", sha256.Sum256([]byte("user-1"))))
	if err := os.WriteFile(typePath, j.Encode(j.New("user", "user-1", "kinds", j.New("entities", []any{j.New("id", "ingredient", "name", "Ingredient", "description", "An ingredient used for cooking.")}, "memories", []any{}, "topics", []any{}, "stories", []any{}))), 0600); err != nil {
		t.Fatal(err)
	}
	settings := j.New("mcpServers", []any{j.New("name", "songya", "command", filepath.Join(h.appRoot, ".bin/songya-mcp"), "args", []any{"--store", store})})
	if reply := h.setting("user-1", "save-device", settings); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	exposure := func(user string) *chatExposure {
		e := &chatExposure{h: h, ctx: t.Context(), user: user, lease: "songya-capture-" + user, settings: settings, scope: j.New("profile", "chat", "settings", settings), toolContext: j.New("agentRunner", true)}
		t.Cleanup(func() {
			if err := e.close(); err != nil {
				t.Error(err)
			}
		})
		return e
	}
	ari, bob := exposure("user-1"), exposure("user-2")
	discover := func(e *chatExposure) string {
		t.Helper()
		value, err := e.discover(j.New("group", "mcp:songya"))
		if err != nil {
			t.Fatal(err)
		}
		return stringValue(value)
	}
	guidance := discover(ari)
	if !strings.Contains(guidance, "ingredient") || !strings.Contains(guidance, `Clara supplies user \"user-1\" automatically`) {
		t.Fatal("speaker guidance lost", guidance)
	}
	definitions, err := ari.definitions("visible")
	if err != nil {
		t.Fatal(err)
	}
	schemas := map[string]*j.Object{}
	for _, value := range definitions {
		fn := objectValue(objectValue(value).Get("function"))
		schemas[stringValue(fn.Get("name"))] = fn
	}
	entity := objectValue(objectValue(schemas["mcp__songya__save_entity"].Get("parameters")).Get("properties"))
	if !j.DeepEqual(objectValue(entity.Get("type")).Get("enum"), []any{"", "ingredient"}) {
		t.Fatal("speaker type schema changed", string(j.Encode(entity)))
	}
	for _, name := range []string{"save_memory", "save_entity", "save_topic", "save_story", "organize_memory"} {
		schema := schemas["mcp__songya__"+name]
		if schema == nil {
			t.Fatal("capture tool lost", name)
		}
		encoded := string(j.Encode(schema.Get("parameters")))
		for _, field := range []string{`"changes"`, `"ref"`, `"revision"`, `"key"`} {
			if strings.Contains(encoded, field) {
				t.Fatal("technical write metadata leaked into schema", name, field)
			}
		}
	}
	call := func(e *chatExposure, name string, args *j.Object, id string) *j.Object {
		t.Helper()
		value, err := e.dispatch("mcp__songya__"+name, args, id, j.New("runId", "capture", "workspace", h.root), nil, 12000)
		if err != nil {
			t.Fatal(name, err)
		}
		text := stringValue(objectValue(value).Get("text"))
		start := strings.Index(text, "{")
		if start < 0 {
			t.Fatal("missing capture envelope", string(j.Encode(value)))
		}
		decoded, err := j.Decode([]byte(text[start:]))
		if err != nil {
			t.Fatal(err, text)
		}
		envelope := objectValue(decoded)
		if envelope.Get("status") != "ok" {
			t.Fatal("capture failed", text)
		}
		return objectValue(envelope.Get("data"))
	}
	saved := call(ari, "save_entity", j.New("create", true, "name", "Bulgur", "type", "ingredient", "type_user", "user-2", "description", "A cooking ingredient."), "entity")
	if saved.Get("type_user") != "user-1" {
		t.Fatal("speaker classification spoofed", string(j.Encode(saved)))
	}
	id := stringValue(saved.Get("id"))
	bobGuidance := discover(bob)
	if strings.Contains(bobGuidance, "ingredient (Ingredient)") || !strings.Contains(bobGuidance, `Clara supplies user \"user-2\" automatically`) {
		t.Fatal("classification guidance crossed profiles", bobGuidance)
	}
	updated := call(bob, "save_entity", j.New("id", id, "type", "food", "type_user", "user-1"), "classify")
	if updated.Get("type_user") != "user-2" {
		t.Fatal("second speaker classification spoofed", string(j.Encode(updated)))
	}
	recordPath := filepath.Join(store, "entities", id, "record.md")
	source, err := os.ReadFile(recordPath)
	if err != nil {
		t.Fatal(err)
	}
	for _, text := range []string{"user-1: ingredient", "user-2: food", "A cooking ingredient."} {
		if !strings.Contains(string(source), text) {
			t.Fatal("other classification or body lost", string(source))
		}
	}
	if err := os.WriteFile(typePath, []byte("{broken"), 0600); err != nil {
		t.Fatal(err)
	}
	if damaged := discover(ari); !strings.Contains(damaged, "Type settings could not be read") {
		t.Fatal("damaged classification source hidden", damaged)
	}
	repaired := call(ari, "save_entity", j.New("id", id, "description", "A useful cooking ingredient."), "body-repair")
	if repaired.Get("description") != "A useful cooking ingredient." {
		t.Fatal("body-only repair blocked", string(j.Encode(repaired)))
	}
	source, err = os.ReadFile(recordPath)
	if err != nil || !strings.Contains(string(source), "user-2: food") {
		t.Fatal("body-only repair lost another speaker", err)
	}
	// Use the actual native guidance example and model-hidden invocation identity.
	parsed, err := j.Decode([]byte(guidance))
	if err != nil {
		t.Fatal(err)
	}
	instructions := stringValue(objectValue(values(objectValue(parsed).Get("instructions"))[0]).Get("text"))
	_, example, found := strings.Cut(instructions, "Example: call save_memory with this JSON:\n")
	if !found {
		t.Fatal("direct capture example lost", instructions)
	}
	example = strings.Split(example, "\n")[0]
	value, err := j.Decode([]byte(example))
	if err != nil {
		t.Fatal(err)
	}
	first := call(bob, "save_memory", objectValue(value), "original-write")
	retry := call(bob, "save_memory", objectValue(value), "original-write")
	next := call(bob, "save_memory", objectValue(value), "next-write")
	if first.Get("id") != retry.Get("id") || first.Get("id") == next.Get("id") || !j.DeepEqual(first.Get("relations"), retry.Get("relations")) {
		t.Fatal("original capture identity or relations changed", string(j.Encode(first)), string(j.Encode(retry)), string(j.Encode(next)))
	}
	if first.Get("status") != "committed" || first.Get("outcome") != "created" {
		t.Fatal("capture did not retain actual creation result", string(j.Encode(first)))
	}
	names := []string{}
	for _, relation := range values(first.Get("relations")) {
		names = append(names, stringValue(objectValue(relation).Get("name")))
	}
	slices.Sort(names)
	if !slices.Equal(names, []string{"Alex", "Cedar Café", "Sam"}) {
		t.Fatal("direct example lost connected identities", names)
	}
	memoryID := stringValue(first.Get("id"))
	body := call(bob, "read_memory", j.New("id", memoryID), "read-body")
	if body.Get("text") != objectValue(value).Get("text") {
		t.Fatal("read changed the saved literal example", string(j.Encode(body)))
	}
	readSource := call(bob, "read_memory", j.New("id", memoryID, "view", "source"), "read-source")
	memoryPath := filepath.Join(store, "memories", memoryID, "record.md")
	stored, err := os.ReadFile(memoryPath)
	if err != nil || string(stored) != readSource.Get("text") {
		t.Fatal("source reader differs from canonical record", err)
	}
	for _, relation := range values(first.Get("relations")) {
		if !strings.Contains(string(stored), stringValue(objectValue(relation).Get("target"))) {
			t.Fatal("canonical record lost connection", string(stored))
		}
	}
	enriched := call(bob, "save_memory", j.New("id", memoryID, "append", "They first tried it on 31 December 2024.", "time", j.New("date", "2024-12-31")), "enrich")
	if enriched.Get("outcome") != "updated" || enriched.Get("text") != stringValue(objectValue(value).Get("text"))+"\n\nThey first tried it on 31 December 2024." || !j.DeepEqual(enriched.Get("relations"), first.Get("relations")) || !j.DeepEqual(enriched.Get("time"), j.New("date", "2024-12-31", "earliest", nil, "latest", nil)) {
		t.Fatal("append changed original body, date or connections", string(j.Encode(enriched)))
	}
	before, err := os.ReadFile(memoryPath)
	if err != nil {
		t.Fatal(err)
	}
	unchanged := call(bob, "save_memory", j.New("id", memoryID, "user", "user-2"), "unchanged")
	after, err := os.ReadFile(memoryPath)
	if err != nil || unchanged.Get("outcome") != "unchanged" || len(values(unchanged.Get("changed_fields"))) != 0 || string(before) != string(after) {
		t.Fatal("unchanged write rewrote canonical record", string(j.Encode(unchanged)), err)
	}

}
