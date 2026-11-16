package domains

import (
	"context"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func publishToolMedia(t *testing.T, h *Handler, id, filename string, fields media.Record) media.Record {
	t.Helper()
	options := media.Record{"id": id, "filename": filename, "mimeType": "image/png", "source": "upload"}
	for key, value := range fields {
		options[key] = value
	}
	row, err := h.media.Publish(filepath.Join(h.root, "users/user-1/assets"), strings.NewReader(filename), options, 1000)
	if err != nil {
		t.Fatal(err)
	}
	return row
}

func mediaToolResult(t *testing.T, h *Handler, user, name string, args *j.Object) *j.Object {
	t.Helper()
	reply := invokeUntilCompleted(t, h, t.Context(), user, name, args, j.New("callId", uuid()))
	if reply.Has("error") {
		t.Fatal(name, string(j.Encode(reply)))
	}
	return objectValue(reply.Get("result"))
}

func TestMediaToolsKeepOwnedUnicodeSearchPagingAndCompactInventory(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	publishToolMedia(t, h, "image", "Κόσμος.png", media.Record{"source": "tool"})
	publishToolMedia(t, h, "upload", "uploaded.txt", media.Record{"mimeType": "text/plain"})
	publishToolMedia(t, h, "notes", "notes.txt", media.Record{"mimeType": "text/plain", "source": "tool"})
	ids := map[any]bool{}
	for _, args := range []*j.Object{j.New("limit", 1), j.New("offset", 1, "limit", 2)} {
		page := mediaToolResult(t, h, "user-1", "media_list", args)
		data := objectValue(page.Get("data"))
		if contextNumber(data.Get("total")) != 3 {
			t.Fatal("owned inventory lost rows", string(j.Encode(page)))
		}
		for _, value := range values(data.Get("items")) {
			row := objectValue(value)
			if len(row.Keys()) != 2 || !row.Has("id") || !row.Has("filename") || ids[row.Get("id")] {
				t.Fatal("default inventory expanded or repeated rows", string(j.Encode(row)))
			}
			ids[row.Get("id")] = true
		}
	}
	if len(ids) != 3 {
		t.Fatal("paged inventory incomplete", ids)
	}
	for _, tc := range []struct {
		args *j.Object
		id   string
	}{
		{j.New("search", "ΚΟ\u0301ΣΜΟΣ", "kind", "image", "source", "generated"), "image"},
		{j.New("source", "uploaded"), "upload"},
		{j.New("search", "missing"), ""},
	} {
		page := mediaToolResult(t, h, "user-1", "media_list", tc.args)
		rows := values(objectValue(page.Get("data")).Get("items"))
		if tc.id == "" && len(rows) != 0 || tc.id != "" && (len(rows) != 1 || objectValue(rows[0]).Get("id") != tc.id) {
			t.Fatal("Unicode/source filter changed", string(j.Encode(page)))
		}
	}
	if rows := objectValue(mediaToolResult(t, h, "user-2", "media_list", j.New()).Get("data")); contextNumber(rows.Get("total")) != 0 || len(values(rows.Get("items"))) != 0 {
		t.Fatal("inventory crossed accounts", string(j.Encode(rows)))
	}
	for index := range 97 {
		publishToolMedia(t, h, fmt.Sprintf("inventory-%03d", index), fmt.Sprintf("%d.png", 10900+index), nil)
	}
	page := mediaToolResult(t, h, "user-1", "media_list", j.New("limit", "100"))
	data := objectValue(page.Get("data"))
	if len(values(data.Get("items"))) != 100 || len(data.Keys()) != 3 || data.Get("next_offset") != nil || !strings.Contains(string(j.Encode(data)), "inventory-096") {
		t.Fatal("compact 100-item inventory lost IDs", string(j.Encode(page)))
	}
}

func TestMediaToolsKeepAtomicMetadataSelectedFieldsAndGenerationProvenance(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	publishToolMedia(t, h, "owned", "generated.png", media.Record{"source": "tool", "provenance": media.Record{"tool": "edit_image", "prompt": "Make it blue", "job_id": "clara-job", "backend_job_id": "backend", "session_id": "chat", "parameters": media.Record{"seed": 42}}})
	if _, err := h.media.Run(media.Record{"op": "update", "directory": filepath.Join(h.root, "users/user-1/assets"), "id": "owned", "patch": media.Record{"filename": "Blue.png"}}); err != nil {
		t.Fatal(err)
	}
	description := "Clara by an olive tree.\n<script>Literal text</script>"
	updated := mediaToolResult(t, h, "user-1", "media_update", j.New("id", "owned", "description", description, "people", []any{" Clara ", "John", "Clara"}, "tags", []any{" identity-seed ", "Κήπος", "identity-seed", "two words"}))
	if !j.DeepEqual(objectValue(updated.Get("data")).Get("people"), []any{"Clara", "John"}) || !j.DeepEqual(objectValue(updated.Get("data")).Get("tags"), []any{"identity-seed", "Κήπος", "two words"}) {
		t.Fatal("metadata normalization changed", string(j.Encode(updated)))
	}
	plain := objectValue(mediaToolResult(t, h, "user-1", "media_get", j.New("id", "owned")).Get("data"))
	if len(plain.Keys()) != 7 || plain.Has("sha256") || plain.Get("filename") != "Blue.png" || plain.Get("description") != description {
		t.Fatal("default detail projection expanded/lost metadata", string(j.Encode(plain)))
	}
	for _, search := range []string{"OLIVE", "JOHN", "ΚΗ\u0301ΠΟΣ", "two words"} {
		if data := objectValue(mediaToolResult(t, h, "user-1", "media_list", j.New("search", search)).Get("data")); contextNumber(data.Get("total")) != 1 {
			t.Fatal("editable metadata not searchable", search, string(j.Encode(data)))
		}
	}
	details := objectValue(mediaToolResult(t, h, "user-1", "media_get", j.New("id", "owned", "include_generation", true)).Get("data"))
	if details.Get("prompt") != "Make it blue" || details.Get("job_id") != "clara-job" || details.Get("session_id") != "chat" || !j.DeepEqual(details.Get("generation_parameters"), j.New("seed", float64(42))) || details.Get("datetime") != "1970-01-01T00:00:01.000Z" || details.Has("sha256") {
		t.Fatal("renamed/reopened provenance changed", string(j.Encode(details)))
	}
	selected := objectValue(mediaToolResult(t, h, "user-1", "media_get", j.New("id", "owned", "fields", []any{"id", "description", "id"}, "include_generation", true)).Get("data"))
	if !j.DeepEqual(selected, j.New("id", "owned", "description", description)) {
		t.Fatal("selected fields leaked generation data", string(j.Encode(selected)))
	}
	all := objectValue(mediaToolResult(t, h, "user-1", "media_get", j.New("id", "owned", "fields", "all")).Get("data"))
	if all.Get("backend_job_id") != "backend" || len(stringValue(all.Get("sha256"))) != 64 || all.Get("mimeType") != "image/png" {
		t.Fatal("all fields lost provenance", string(j.Encode(all)))
	}
	for _, invalid := range []*j.Object{j.New(), j.New("description", nil), j.New("description", "overwritten", "people", []any{nil}), j.New("tags", j.New()), j.New("tags", []any{" "})} {
		reply := invokeUntilCompleted(t, h, t.Context(), "user-1", "media_update", invalid.Copy().Merge(j.New("id", "owned")), j.New("callId", uuid()))
		if !reply.Has("error") {
			t.Fatal("invalid metadata patch accepted", string(j.Encode(reply)))
		}
	}
	if current := objectValue(mediaToolResult(t, h, "user-1", "media_get", j.New("id", "owned", "fields", "all")).Get("data")); !j.DeepEqual(current, all) {
		t.Fatal("rejected patch partially changed metadata", string(j.Encode(current)))
	}
	for _, name := range []string{"media_get", "media_update"} {
		result := mediaToolResult(t, h, "user-2", name, j.New("id", "owned", "description", "stolen"))
		if result.Get("ok") != false {
			t.Fatal("metadata crossed account", string(j.Encode(result)))
		}
	}
	for _, key := range []string{"people", "tags"} {
		for _, value := range []any{"Clara", []any{float64(42)}, []any{}} {
			result := mediaToolResult(t, h, "user-1", "media_update", j.New("id", "owned", key, value))
			want := []any{}
			if value == "Clara" {
				want = []any{"Clara"}
			} else if rows, ok := value.([]any); ok && len(rows) > 0 {
				want = []any{"42"}
			}
			if !j.DeepEqual(objectValue(result.Get("data")).Get(key), want) {
				t.Fatal("equivalent list/clear semantics changed", string(j.Encode(result)))
			}
		}
	}
	if data, err := os.ReadFile(filepath.Join(h.root, "users/user-1/assets/owned.png")); err != nil || string(data) != "generated.png" {
		t.Fatal("metadata modified original bytes", string(data), err)
	}
}

func TestMediaToolsRejectMalformedReadsWithoutCreatingOrErasingLibraryData(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	for _, args := range []*j.Object{j.New("limit", 0), j.New("limit", 101), j.New("limit", 1.5), j.New("offset", -1), j.New("offset", math.Inf(1)), j.New("kind", "document"), j.New("source", "unknown"), j.New("search", j.New()), j.New("keywords", j.New()), j.New("people", nil), j.New("tags", []any{nil}), j.New("fields", []any{}), j.New("fields", []any{"unknown"}), j.New("fields", []any{"all", "id"})} {
		if reply := h.InvokeTool(t.Context(), "user-1", "media_list", args, j.New("callId", uuid())); !reply.Has("error") {
			t.Fatal("invalid inventory read accepted", string(j.Encode(reply)))
		}
	}
	cancelled, cancel := context.WithCancel(t.Context())
	cancel()
	if reply := h.InvokeTool(cancelled, "user-1", "media_list", j.New(), j.New("callId", "cancelled")); !reply.Has("error") {
		t.Fatal("cancelled inventory read admitted")
	}
	publishToolMedia(t, h, "missing", "missing.txt", media.Record{"mimeType": "text/plain"})
	if err := os.Remove(filepath.Join(h.root, "users/user-1/assets/missing.txt")); err != nil {
		t.Fatal(err)
	}
	read := mediaToolResult(t, h, "user-1", "media_get", j.New("id", "missing", "include_generation", true))
	data := objectValue(read.Get("data"))
	if read.Get("ok") != true || data.Get("prompt") != nil || data.Get("tool") != nil || data.Get("generation_parameters") != nil {
		t.Fatal("missing physical bytes erased catalogue/provenance contract", string(j.Encode(read)))
	}
}

func TestMediaToolsRankDistinctKeywordsBeforePagingAndProjectOnlyChosenFields(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	for index := range 16 {
		id := fmt.Sprintf("row-%02d", index)
		publishToolMedia(t, h, id, "calm-garden-three-quarters.png", nil)
		tags := []any{"identity-seed", "calm", "CALM"}
		if index == 0 {
			tags = []any{"identity-seed", "calm", "three-quarters", "garden"}
		} else if index == 1 {
			tags = []any{"identity-seed", "calm", "garden"}
		} else if index == 14 {
			tags = []any{"identity-seed", "calm-extra"}
		} else if index == 15 {
			tags = []any{"calm", "three-quarters", "garden"}
		}
		mediaToolResult(t, h, "user-1", "media_update", j.New("id", id, "tags", tags, "people", []any{"Clara"}, "description", "Seed "+id))
	}
	query := j.New("tags", []any{"identity-seed"}, "people", "CLARA", "keywords", []any{" CALM ", "calm", "three-quarters", "garden"}, "kind", "image", "source", "uploaded")
	first := objectValue(mediaToolResult(t, h, "user-1", "media_list", query).Get("data"))
	rows := values(first.Get("items"))
	if contextNumber(first.Get("total")) != 14 || contextNumber(first.Get("next_offset")) != 10 || len(rows) != 10 || objectValue(rows[0]).Get("id") != "row-00" || contextNumber(objectValue(rows[0]).Get("match_count")) != 3 || !j.DeepEqual(objectValue(rows[0]).Get("matched_keywords"), []any{"calm", "three-quarters", "garden"}) || objectValue(rows[1]).Get("id") != "row-01" || contextNumber(objectValue(rows[1]).Get("match_count")) != 2 {
		t.Fatal("keyword ranking happened after limit or counted duplicates", string(j.Encode(first)))
	}
	ids := map[any]bool{}
	tail := objectValue(mediaToolResult(t, h, "user-1", "media_list", query.Copy().Merge(j.New("offset", 10))).Get("data"))
	for _, row := range append(rows, values(tail.Get("items"))...) {
		id := objectValue(row).Get("id")
		if ids[id] {
			t.Fatal("ranked pages repeated row", id)
		}
		ids[id] = true
	}
	if len(ids) != 14 || tail.Get("next_offset") != nil || ids["row-14"] || ids["row-15"] {
		t.Fatal("ranking lost required filters or continuation", string(j.Encode(tail)), ids)
	}
	selected := objectValue(mediaToolResult(t, h, "user-1", "media_list", query.Copy().Merge(j.New("limit", 1, "fields", []any{"id", "description", "match_count"}))).Get("data"))
	if !j.DeepEqual(selected.Get("items"), []any{j.New("id", "row-00", "description", "Seed row-00", "match_count", float64(3))}) {
		t.Fatal("ranked projection leaked fields", string(j.Encode(selected)))
	}
	for _, user := range []string{"user-1", "user-2"} {
		page := objectValue(mediaToolResult(t, h, user, "media_list", query.Copy().Merge(j.New("keywords", []any{"missing"}))).Get("data"))
		if contextNumber(page.Get("total")) != 0 || len(values(page.Get("items"))) != 0 || page.Get("next_offset") != nil {
			t.Fatal("zero ranked result fabricated rows", string(j.Encode(page)))
		}
	}
	for _, keywords := range []any{[]any{}, "calm", []any{"calm"}} {
		page := objectValue(mediaToolResult(t, h, "user-1", "media_list", j.New("keywords", keywords)).Get("data"))
		want := float64(15)
		if values, ok := keywords.([]any); ok && len(values) == 0 {
			want = 16
		}
		if contextNumber(page.Get("total")) != want {
			t.Fatal("empty/single keyword equivalence changed", string(j.Encode(page)))
		}
	}
}

func TestMediaToolsKeepPresetMetadataCooccurringTagsAndMixedRankedPages(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	publishToolMedia(t, h, "seed", "seed.png", nil)
	publishToolMedia(t, h, "incidental", "Clara-identity-seed.png", nil)
	mediaToolResult(t, h, "user-1", "media_update", j.New("id", "seed", "tags", []any{"identity-seed", "Calm", "CALM", "Κόσμος", "quoted' tag"}, "people", []any{"Clara", "John"}))
	mediaToolResult(t, h, "user-1", "media_update", j.New("id", "incidental", "description", "Clara identity-seed", "tags", []any{"identity-seed-extra"}, "people", []any{"Clarabelle"}))
	dir := filepath.Join(h.root, "users/user-1/breathing-presets")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	for name, value := range map[string]string{
		"calm.wav":            "partial audio",
		"calm.json":           `{"description":"Calm breaths","createdAt":"2026-10-12T00:00:00Z","jobId":"breathing-job","sessionId":"breathing-chat","adapter":"slow"}`,
		"calm.wav.label.json": `{"displayName":"Relaxed.wav","tags":["Identity-Seed","sleeping","calm"]}`,
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	read := objectValue(mediaToolResult(t, h, "user-1", "media_get", j.New("id", "breathing:calm.wav", "include_generation", true)).Get("data"))
	if read.Get("filename") != "Relaxed.wav" || read.Get("path") != filepath.Join(dir, "calm.wav") || read.Get("prompt") != "Calm breaths" || read.Get("datetime") != "2026-10-12T00:00:00.000Z" || read.Get("job_id") != "breathing-job" {
		t.Fatal("preset provenance required decoding or lost labels", string(j.Encode(read)))
	}
	tags := objectValue(mediaToolResult(t, h, "user-1", "get_available_assets_tags", j.New("existing_tag", " IDENTITY-SEED ")).Get("data"))
	if !j.DeepEqual(tags.Get("tags"), []any{"calm", "identity-seed", "quoted' tag", "sleeping", "κόσμοσ"}) {
		t.Fatal("co-occurring owned tags changed", string(j.Encode(tags)))
	}
	query := j.New("tags", "identity-seed", "keywords", []any{"calm", "sleeping"}, "fields", []any{"id", "match_count"}, "limit", 1)
	for offset, want := range []any{j.New("id", "breathing:calm.wav", "match_count", float64(2)), j.New("id", "seed", "match_count", float64(1))} {
		page := objectValue(mediaToolResult(t, h, "user-1", "media_list", query.Copy().Merge(j.New("offset", offset))).Get("data"))
		if contextNumber(page.Get("total")) != 2 || !j.DeepEqual(page.Get("items"), []any{want}) || offset == 0 && contextNumber(page.Get("next_offset")) != 1 || offset == 1 && page.Get("next_offset") != nil {
			t.Fatal("preset appended outside ranked pagination", string(j.Encode(page)))
		}
	}
	filter := j.New("tags", []any{"identity-seed", "ΚΟ\u0301ΣΜΟΣ"}, "people", []any{"CLARA", "John"}, "kind", "image", "source", "uploaded")
	if page := objectValue(mediaToolResult(t, h, "user-1", "media_list", filter).Get("data")); !j.DeepEqual(page.Get("items"), []any{j.New("id", "seed", "filename", "seed.png")}) {
		t.Fatal("exact labels matched incidental text", string(j.Encode(page)))
	}
	for _, user := range []string{"user-1", "user-2"} {
		args := filter.Copy().Merge(j.New("people", []any{"Clara", "Other"}))
		if page := objectValue(mediaToolResult(t, h, user, "media_list", args).Get("data")); contextNumber(page.Get("total")) != 0 {
			t.Fatal("exact conjunction/profile filter changed", user, string(j.Encode(page)))
		}
	}
	mediaToolResult(t, h, "user-1", "media_update", j.New("id", "breathing:calm.wav", "description", "Peaceful", "people", "Clara", "tags", "library-tag"))
	if err := os.WriteFile(filepath.Join(dir, "calm.json"), []byte("broken metadata"), 0600); err != nil {
		t.Fatal(err)
	}
	read = objectValue(mediaToolResult(t, h, "user-1", "media_get", j.New("id", "breathing:calm.wav", "include_generation", true)).Get("data"))
	if read.Get("prompt") != nil || read.Get("description") != "Peaceful" || !j.DeepEqual(read.Get("people"), []any{"Clara"}) || !j.DeepEqual(read.Get("tags"), []any{"library-tag"}) {
		t.Fatal("damaged provenance erased independent editable labels", string(j.Encode(read)))
	}
}

func TestMediaToolsKeepLegacyMIMEAndImportedProvenanceWithoutChangingSources(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	publishToolMedia(t, h, "legacy", "legacy.png", media.Record{"mimeType": "IMAGE/PNG"})
	for kind, want := range map[string]float64{"image": 1, "other": 0} {
		page := objectValue(mediaToolResult(t, h, "user-1", "media_list", j.New("kind", kind)).Get("data"))
		if contextNumber(page.Get("total")) != want {
			t.Fatal("legacy MIME kind changed", kind, string(j.Encode(page)))
		}
	}
	directory := filepath.Join(h.root, "users/user-1/chats")
	if _, err := h.conversationState("mutation", j.New("command", "create", "directory", directory, "userId", "user-1", "sessionId", "session", "name", "Import", "now", float64(1000))); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "source.txt")
	if err := os.WriteFile(path, []byte("Original source"), 0600); err != nil {
		t.Fatal(err)
	}
	saved := invokeUntilCompleted(t, h, t.Context(), "user-1", "save_media", j.New("path", path), j.New("callId", "imported", "parentJobId", "publish-job", "sessionId", "session"))
	id := objectValue(objectValue(saved.Get("result")).Get("data")).Get("id")
	if saved.Has("error") || id == nil {
		t.Fatal(string(j.Encode(saved)))
	}
	details := objectValue(mediaToolResult(t, h, "user-1", "media_get", j.New("id", id, "include_generation", true)).Get("data"))
	if details.Get("job_id") != "publish-job" || details.Get("session_id") != "session" || details.Get("tool") != "save_media" || details.Get("prompt") != nil || objectValue(details.Get("generation_parameters")).Get("path") != path {
		t.Fatal("import provenance lost original context", string(j.Encode(details)))
	}
	for _, path := range []string{path, stringValue(details.Get("path"))} {
		if data, err := os.ReadFile(path); err != nil || string(data) != "Original source" {
			t.Fatal("import changed/did not retain source bytes", path, err)
		}
	}
}
