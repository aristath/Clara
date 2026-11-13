package domains

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

// One existing native application and retained provider own the bundled scripts,
// stores and effects. The model and image-render program are controlled fixtures.
type referencePipelineFixture struct {
	h         *Handler
	provider  *ExecutionProvider
	mu        sync.Mutex
	ids       map[string]string
	selection string
	requests  []*j.Object
	catalog   []any
	workspace string
	tools     []string
}

func nativeReferencePipeline(t *testing.T) *referencePipelineFixture {
	t.Helper()
	h, p, _ := nativeManualFixture(t, `await finish("fixture root");`)
	f := &referencePipelineFixture{h: h, provider: p, ids: map[string]string{}}
	for _, name := range []string{"identity-seeds", "generation-references", "generate-clara-image", "generate-clara-video"} {
		if err := os.CopyFS(filepath.Join(h.root, "playbooks", name), os.DirFS(filepath.Join(h.appRoot, "data/playbooks", name))); err != nil {
			t.Fatal(err)
		}
	}
	// Readiness must never load a real image provider, even while reference tools
	// construct context or discover available generation models.
	inert := `import json,os,sys
if os.environ.get("OPERATION")=="describe":
 print(json.dumps({key:True for key in json.loads(os.environ["IMAGE_MODELS"])}))
else:
 print(json.dumps({"error":"No renderer admitted by reference fixture"}));sys.exit(71)
`
	if err := os.WriteFile(filepath.Join(h.root, "playbooks/generate-clara-image/krea2.py"), []byte(inert), 0600); err != nil {
		t.Fatal(err)
	}
	connectNativePipeline(h, p)
	model := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/models":
			jsonResponse(w, 200, []any{j.New("id", "fixture", "context", 250000)})
			return
		case "/api/aliases":
			jsonResponse(w, 200, []any{})
			return
		}
		input, err := body(r)
		if err != nil {
			t.Error(err)
			http.Error(w, "invalid fixture request", 400)
			return
		}
		if input.Get("model") != "subconcious" || input.Get("stream") != false {
			t.Error("Reference selection used the main model or a stream", string(j.Encode(input)))
		}
		directories, err := os.ReadDir(filepath.Join(h.root, "playbooks/artifacts/identity-seeds"))
		if err != nil {
			t.Error(err)
			http.Error(w, "missing catalogue", 500)
			return
		}
		var catalog []any
		workspace := ""
		var newest time.Time
		for _, entry := range directories {
			path := filepath.Join(h.root, "playbooks/artifacts/identity-seeds", entry.Name(), "available-images.json")
			info, err := os.Stat(path)
			if err != nil || info.ModTime().Before(newest) {
				continue
			}
			data, err := os.ReadFile(path)
			if err != nil {
				t.Error(err)
				continue
			}
			decoded, err := j.Decode(data)
			if err != nil {
				t.Error(err)
				continue
			}
			catalog = values(decoded)
			workspace = filepath.Dir(path)
			newest = info.ModTime()
		}
		if len(catalog) == 0 {
			t.Error("Selector has no original catalogue")
			http.Error(w, "empty fixture catalogue", 500)
			return
		}
		f.mu.Lock()
		f.requests = append(f.requests, objectValue(j.Clone(input)))
		f.catalog = values(j.Clone(catalog))
		f.workspace = workspace
		selected := f.selection
		if selected == "" {
			labels := []string{}
			for _, wanted := range []string{f.ids["third"], f.ids["zero"]} {
				for index, row := range catalog {
					if objectValue(row).Get("id") == wanted {
						labels = append(labels, fmt.Sprint("REF", index+1))
					}
				}
			}
			selected = strings.Join(labels, ", ")
		}
		f.mu.Unlock()
		jsonResponse(w, 200, j.New("model", "subconcious-fixture", "choices", []any{j.New("message", j.New("role", "assistant", "content", selected), "finish_reason", "stop")}))
	})))
	t.Cleanup(model.Close)
	settings := j.New("llmBaseUrl", model.URL+"/v1", "defaultModel", "fixture", "contextSize", 250000, "mcpServers", []any{}, "memoryContext", j.New("enabled", false), "reasoningLevels", []any{"low", "medium", "xhigh"}, "defaultReasoningEffort", "medium")
	if reply := h.setting("user-1", "save-device", settings); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	for _, user := range []string{"user-1", "clara", "user-2"} {
		if reply := h.setting(user, "save-user", j.New("workspace", h.root)); reply.Has("error") {
			t.Fatal(string(j.Encode(reply)))
		}
	}
	pixels, err := base64.StdEncoding.DecodeString(imageRenderPixels)
	if err != nil {
		t.Fatal(err)
	}
	for index, name := range []string{"best", "second", "third", "fourth", "zero", "unscoped", "audio", "house", "other", "unassigned", "private"} {
		user := "user-1"
		if name == "private" {
			user = "user-2"
		}
		kind := "image/png"
		if name == "audio" {
			kind = "audio/wav"
		}
		asset, err := h.media.Publish(filepath.Join(h.root, "users", user, "assets"), bytes.NewReader(append(append([]byte{}, pixels...), []byte(name)...)), media.Record{"id": name, "filename": name + ".png", "mimeType": kind, "buffer": true}, float64(index+1))
		if err != nil {
			t.Fatal(err)
		}
		f.ids[name] = stringValue(asset["id"])
		people := []any{"Clara"}
		if name == "house" {
			people = []any{"house"}
		}
		if name == "other" {
			people = []any{"other"}
		}
		if name == "unassigned" {
			people = []any{}
		}
		tags := []any{"identity-seed", "writing", "seated"}
		if name == "unscoped" {
			tags = []any{"writing", "seated"}
		}
		description := "Clear close-up portrait " + name
		if name == "best" {
			description = "Clara seated at a desk, writing in a notebook, viewed from the side."
		}
		if _, err := h.media.Run(media.Record{"op": "update", "directory": filepath.Join(h.root, "users", user, "assets"), "id": asset["id"], "patch": media.Record{"people": people, "tags": tags, "description": description}, "now": float64(index + 1)}); err != nil {
			t.Fatal(err)
		}
	}
	original := h.effect
	registered := map[string]bool{}
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		value, err := original(ctx, action, user, args)
		frame := objectValue(objectValue(args).Get("pending"))
		context := objectValue(frame.Get("context"))
		id := stringValue(frame.Get("callId"))
		if action == "domainObservations" && frame.Get("stage") == "registered" && context.Get("playbookId") == "identity-seeds" {
			f.mu.Lock()
			if !registered[id] {
				registered[id] = true
				f.tools = append(f.tools, stringValue(objectValue(frame.Get("toolInvocation")).Get("name")))
			}
			f.mu.Unlock()
		}
		return value, err
	}
	t.Cleanup(func() { stopNativePipeline(t, h, p) })
	return f
}

func (f *referencePipelineFixture) run(t *testing.T, user, prompt string, options *j.Object) (string, *j.Object, string) {
	t.Helper()
	inputs := j.New("prompt", prompt)
	if options != nil {
		inputs.Merge(options)
	}
	request := j.New("inputs", inputs)
	if inputs.Has("effort") {
		request.Set("reasoning_effort", inputs.Get("effort"))
		inputs.Del("effort")
	}
	return f.runBook(t, user, "identity-seeds", request)
}

func (f *referencePipelineFixture) runBook(t *testing.T, user, book string, request *j.Object) (string, *j.Object, string) {
	t.Helper()
	response := nativePlaybookRequest(t, f.h, "POST", "/api/playbooks/"+book+"/run", string(j.Encode(request)), user, true)
	decoded, err := j.Decode(response.Body.Bytes())
	id := stringValue(objectValue(decoded).Get("playbookRunId"))
	if err != nil || response.Code != 200 || id == "" {
		t.Fatal("Reference admission failed", err, response.Code, response.Body.String())
	}
	waitManualWork(t, f.provider, id)
	waitNativePipelineRelease(t, f.provider)
	value, err := f.provider.runtime.Read("getPlaybookRun", id)
	if err != nil {
		t.Fatal(err)
	}
	output, err := f.provider.runtime.Read("getPlaybookRunOutput", id)
	if err != nil {
		t.Fatal(err)
	}
	return id, objectValue(value), stringValue(objectValue(output).Get("output"))
}

func TestBundledReferenceSelectionKeepsDescriptionOrderScopeAndCleanup(t *testing.T) {
	t.Parallel()
	f := nativeReferencePipeline(t)
	id, run, output := f.run(t, "user-1", "Clara writing in a notebook, seated, with a side braid", nil)
	if run.Get("status") != "succeeded" || run.Get("runAsUserId") != "user-1" || run.Get("triggeringUserId") != "user-1" {
		t.Fatal("Reference pipeline changed its profile or result", string(j.Encode(run)))
	}
	parsed, err := j.Decode([]byte(output))
	rows := values(parsed)
	if err != nil || len(rows) != 2 || objectValue(rows[0]).Get("id") != f.ids["third"] || objectValue(rows[1]).Get("id") != f.ids["zero"] {
		t.Fatal("Model order was replaced by tag ranking", err, output)
	}
	keys := objectValue(rows[0]).Keys()
	slices.Sort(keys)
	if !slices.Equal(keys, []string{"description", "filename", "id", "tags", "url"}) {
		t.Fatal("Reference output contract changed", keys)
	}
	f.mu.Lock()
	requests := append([]*j.Object{}, f.requests...)
	catalog := append([]any{}, f.catalog...)
	workspace := f.workspace
	tools := append([]string{}, f.tools...)
	f.mu.Unlock()
	if len(requests) != 1 || objectValue(requests[0].Get("chat_template_kwargs")).Get("enable_thinking") != false || contextNumber(requests[0].Get("temperature")) != 0 {
		t.Fatal("Selector policy or invocation count changed", string(j.Encode(requests)))
	}
	ids := []string{}
	for _, row := range catalog {
		record := objectValue(row)
		keys := record.Keys()
		slices.Sort(keys)
		if !slices.Equal(keys, []string{"description", "id"}) {
			t.Fatal("Selector catalogue exposed extra metadata", keys)
		}
		ids = append(ids, stringValue(record.Get("id")))
	}
	slices.Sort(ids)
	if !slices.Equal(ids, []string{"best", "fourth", "second", "third", "zero"}) {
		t.Fatal("Reference catalogue lost scope or added other owners/media", ids)
	}
	prompt := string(j.Encode(requests[0].Get("messages")))
	if !strings.Contains(prompt, "Clara writing in a notebook") || strings.Contains(prompt, "write_file") {
		t.Fatal("Selector prompt lost the scene or gained editing tools", prompt)
	}
	if !slices.Equal(tools, []string{"media_list", "select_identity_references", "media_get", "media_get"}) {
		t.Fatal("Reference pipeline changed native tool flow", tools)
	}
	if workspace != filepath.Join(f.h.root, "playbooks/artifacts/identity-seeds", id) {
		t.Fatal("Reference workspace changed", workspace, id)
	}
	if _, err := os.Stat(workspace); !os.IsNotExist(err) {
		t.Fatal("Successful reference workspace survived cleanup", err)
	}
	for _, name := range []string{"third", "zero"} {
		if record, err := f.h.media.Run(media.Record{"op": "get", "directory": filepath.Join(f.h.root, "users/user-1/assets"), "id": name}); err != nil || record == nil {
			t.Fatal("Reference cleanup deleted source media", name, err)
		}
	}
	_, again, replayed := f.run(t, "user-1", "Clara writing in a notebook, seated, with a side braid", nil)
	if again.Get("id") == id || replayed != output {
		t.Fatal("A new selection changed the output or reused a run", string(j.Encode(again)), replayed)
	}
}

func TestBundledReferenceSelectionRejectsInvalidIDsWithoutFetchingMedia(t *testing.T) {
	t.Parallel()
	f := nativeReferencePipeline(t)
	invalid := map[string]string{
		"unknown": `["invented","best"]`, "empty": `[]`, "one": `["best"]`, "three": `["best","second","third"]`, "other-profile": `["private","best"]`, "shape": `{"ids":["invented"]}`, "json": `broken JSON`, "duplicate": `["best","best"]`, "four": `["best","second","third","fourth"]`, "audio": `["audio","best"]`, "unscoped": `["unscoped","best"]`, "house": `["house","best"]`, "other-person": `["other","best"]`, "unassigned": `["unassigned","best"]`,
	}
	for name, selection := range invalid {
		t.Run(name, func(t *testing.T) {
			f.mu.Lock()
			f.selection = selection
			before := len(f.tools)
			f.mu.Unlock()
			id, run, output := f.run(t, "user-1", "Clara writing", nil)
			if run.Get("status") != "failed" || output != "" {
				t.Fatal("Invalid reference selection succeeded", name, string(j.Encode(run)), output)
			}
			directory := filepath.Join(f.h.root, "playbooks/artifacts/identity-seeds", id)
			response, err := os.ReadFile(filepath.Join(directory, "selection-response.txt"))
			if err != nil || string(response) != selection {
				t.Fatal("Invalid selector response was discarded", err, string(response))
			}
			if _, err := os.Stat(filepath.Join(directory, "available-images.json")); err != nil {
				t.Fatal("Failed selector discarded its repair context", err)
			}
			f.mu.Lock()
			tools := append([]string{}, f.tools[before:]...)
			f.mu.Unlock()
			if slices.Contains(tools, "media_get") {
				t.Fatal("Invalid selection fetched media", tools)
			}
		})
	}
}

func TestBundledReferenceSelectionKeepsCountsReasoningAndAnEmptyOtherProfile(t *testing.T) {
	t.Parallel()
	f := nativeReferencePipeline(t)
	for _, count := range []int{1, 3, 4} {
		t.Run(fmt.Sprint("count=", count), func(t *testing.T) {
			selected := []any{"best", "second", "third", "fourth"}[:count]
			f.mu.Lock()
			f.selection = string(j.Encode(selected))
			f.mu.Unlock()
			_, run, output := f.run(t, "user-1", "Clara reading", j.New("count", count, "effort", "low"))
			decoded, err := j.Decode([]byte(output))
			ids := []any{}
			for _, row := range values(decoded) {
				ids = append(ids, objectValue(row).Get("id"))
			}
			if err != nil || run.Get("status") != "succeeded" || !j.DeepEqual(ids, selected) {
				t.Fatal("Explicit reference count or order changed", err, string(j.Encode(run)), output)
			}
		})
	}
	for _, effort := range []string{"low", "medium", "xhigh"} {
		t.Run(effort, func(t *testing.T) {
			f.mu.Lock()
			f.selection = ""
			before := len(f.requests)
			f.mu.Unlock()
			id, run, _ := f.run(t, "user-1", "Clara writing", j.New("effort", effort))
			work, err := f.provider.runtime.Read("getWorkItem", id)
			if err != nil || run.Get("status") != "succeeded" || run.Get("reasoningEffort") != effort || objectValue(work).Get("reasoningEffort") != effort {
				t.Fatal("Run reasoning was not retained", err, string(j.Encode(run)), string(j.Encode(work)))
			}
			f.mu.Lock()
			requests := append([]*j.Object{}, f.requests[before:]...)
			f.mu.Unlock()
			for _, request := range requests {
				if objectValue(request.Get("chat_template_kwargs")).Get("enable_thinking") != false || strings.Contains(string(j.Encode(request.Get("messages"))), "Run mode:") {
					t.Fatal("Subconscious selector inherited main-model reasoning or run mode", string(j.Encode(request)))
				}
			}
		})
	}
	for _, disabled := range []bool{false, true} {
		t.Run(fmt.Sprint("disabled=", disabled), func(t *testing.T) {
			loaded := f.h.setting("user-1", "load-device", nil)
			settings := objectValue(loaded.Get("result"))
			if loaded.Has("error") {
				t.Fatal(string(j.Encode(loaded)))
			}
			levels := []any{"quick", "thorough"}
			if disabled {
				levels = []any{}
			}
			settings.Set("reasoningLevels", levels)
			settings.Set("defaultReasoningEffort", "thorough")
			if reply := f.h.setting("user-1", "save-device", settings); reply.Has("error") {
				t.Fatal(string(j.Encode(reply)))
			}
			f.mu.Lock()
			before := len(f.requests)
			f.mu.Unlock()
			_, run, _ := f.run(t, "user-1", "Clara writing", j.New("effort", "xhigh"))
			if run.Get("status") != "succeeded" || disabled && run.Get("reasoningEffort") != nil {
				t.Fatal("Disabled reasoning retained a run setting", string(j.Encode(run)))
			}
			f.mu.Lock()
			requests := append([]*j.Object{}, f.requests[before:]...)
			f.mu.Unlock()
			for _, request := range requests {
				if objectValue(request.Get("chat_template_kwargs")).Get("enable_thinking") != false || disabled && request.Has("reasoning_effort") {
					t.Fatal("Selector reasoning configuration changed", string(j.Encode(request)))
				}
			}
		})
	}
	f.mu.Lock()
	before := len(f.requests)
	f.mu.Unlock()
	_, run, output := f.run(t, "clara", "Writing while seated with a side braid", nil)
	f.mu.Lock()
	after := len(f.requests)
	f.mu.Unlock()
	if run.Get("status") != "failed" || run.Get("runAsUserId") != "clara" || run.Get("triggeringUserId") != "clara" || output != "" || after != before {
		t.Fatal("Empty profile borrowed another profile's reference images", string(j.Encode(run)), output, before, after)
	}
}

func TestBundledReferenceSelectionUsesAllPagesAndKeepsNoMatchSelection(t *testing.T) {
	t.Parallel()
	f := nativeReferencePipeline(t)
	f.mu.Lock()
	f.selection = `["zero","third"]`
	f.mu.Unlock()
	_, run, output := f.run(t, "user-1", "Clara piloting a submarine through an underwater volcano", nil)
	decoded, err := j.Decode([]byte(output))
	if err != nil || run.Get("status") != "succeeded" || len(values(decoded)) != 2 || objectValue(values(decoded)[0]).Get("id") != "zero" || objectValue(values(decoded)[1]).Get("id") != "third" {
		t.Fatal("No lexical match overrode the selected order", err, string(j.Encode(run)), output)
	}
	f.mu.Lock()
	prompt := string(j.Encode(f.requests[len(f.requests)-1].Get("messages")))
	f.mu.Unlock()
	for _, required := range []string{"Select exactly two images, ordered by strongest match to the prompt", "best match first, then remaining matches in descending usefulness", "Always choose the two", "even when none closely matches"} {
		if !strings.Contains(prompt, required) {
			t.Fatal("Reference selection lost no-match guidance", required, prompt)
		}
	}
	if strings.Contains(prompt, "empty array") {
		t.Fatal("No-match guidance allowed an empty character selection")
	}
	pixels, _ := base64.StdEncoding.DecodeString(imageRenderPixels)
	for index := range 101 {
		id := fmt.Sprintf("page-%03d", index)
		if _, err := f.h.media.Publish(filepath.Join(f.h.root, "users/user-1/assets"), bytes.NewReader(pixels), media.Record{"id": id, "filename": id + ".png", "mimeType": "image/png", "buffer": true}, float64(1000+index)); err != nil {
			t.Fatal(err)
		}
		if _, err := f.h.media.Run(media.Record{"op": "update", "directory": filepath.Join(f.h.root, "users/user-1/assets"), "id": id, "patch": media.Record{"people": []any{"Clara"}, "tags": []any{"identity-seed"}, "description": fmt.Sprint("Clara portrait ", index, ". Visible face and hairstyle.")}, "now": float64(1000 + index)}); err != nil {
			t.Fatal(err)
		}
	}
	f.mu.Lock()
	f.selection = `["zero","page-100"]`
	f.mu.Unlock()
	_, run, output = f.run(t, "user-1", "Clara writing", nil)
	decoded, err = j.Decode([]byte(output))
	if err != nil || run.Get("status") != "succeeded" || len(values(decoded)) != 2 || objectValue(values(decoded)[0]).Get("id") != "zero" || objectValue(values(decoded)[1]).Get("id") != "page-100" {
		t.Fatal("Later-page reference was lost", err, string(j.Encode(run)), output)
	}
	f.mu.Lock()
	catalog := append([]any{}, f.catalog...)
	f.mu.Unlock()
	if len(catalog) != 106 {
		t.Fatal("Reference catalogue did not include every page", len(catalog))
	}
	ids := map[string]bool{}
	for _, row := range catalog {
		ids[stringValue(objectValue(row).Get("id"))] = true
	}
	for index := range 101 {
		if !ids[fmt.Sprintf("page-%03d", index)] {
			t.Fatal("Reference catalogue lost a paged entry", index)
		}
	}
	if !slices.ContainsFunc(catalog[100:], func(row any) bool { return objectValue(row).Get("id") == "zero" }) {
		t.Fatal("Older reference did not retain its later catalogue page")
	}
}

func TestBundledReferenceSelectionRejectsMissingSceneBeforeWorkspaceOrModel(t *testing.T) {
	t.Parallel()
	f := nativeReferencePipeline(t)
	id, run, output := f.run(t, "user-1", "", nil)
	f.mu.Lock()
	calls := len(f.requests)
	f.mu.Unlock()
	if run.Get("status") != "failed" || !strings.Contains(stringValue(run.Get("error")), "nonempty inputs.prompt") || output != "" || calls != 0 {
		t.Fatal("Missing reference scene reached the model", string(j.Encode(run)), output, calls)
	}
	if _, err := os.Stat(filepath.Join(f.h.root, "playbooks/artifacts/identity-seeds", id)); !os.IsNotExist(err) {
		t.Fatal("Missing reference scene created a run workspace", err)
	}
}
