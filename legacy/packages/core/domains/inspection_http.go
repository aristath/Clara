package domains

import (
	"errors"
	"math"
	"net/http"
	"path/filepath"
	"sort"
	"strings"

	settings "github.com/aristath/go-settings"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	workspace "github.com/aristath/go-workspace-files"
)

func inspectionPath(path string) bool {
	return path == "/api/activity/test" || path == "/api/system/gpu-power" || path == "/api/tools"
}
func (h *Handler) inspectionHTTP(r *http.Request, user string) (int, any, error) {
	switch r.Method + " " + r.URL.Path {
	case "POST /api/system/gpu-power":
		q, err := body(r)
		if err != nil {
			return 400, nil, failure{400, "Expected a boolean turbo setting"}
		}
		turbo, ok := q.Get("turbo").(bool)
		if !ok {
			return 400, nil, failure{400, "Expected a boolean turbo setting"}
		}
		config, err := h.telemetryConfig()
		var value any
		if err == nil {
			action := "normal"
			if turbo {
				action = "turbo"
			}
			value, err = h.telemetry.Call("power", action, config)
		}
		if err != nil {
			return 503, nil, failure{503, "GPU power control is unavailable. Please retry."}
		}
		return 200, value, nil
	case "POST /api/activity/test":
		return h.debugActivity(r, user)
	case "GET /api/tools", "HEAD /api/tools":
		result, err := h.toolsCatalog(r, user)
		return 200, result, err
	default:
		return notFound()
	}
}

func (h *Handler) debugActivity(r *http.Request, user string) (int, any, error) {
	data, err := readRequestBytes(r)
	if err != nil {
		return 0, nil, err
	}
	q := j.New()
	if text := j.Trim(string(data)); text != "" {
		value, err := j.Decode([]byte(text))
		if err != nil || objectValue(value) == nil {
			return 400, nil, failure{400, "JSON body must be an object"}
		}
		q = objectValue(value)
	}
	defaults := map[string]string{"type": "llm.token", "channel": "content", "text": "debug"}
	for name, fallback := range defaults {
		value := q.Get(name)
		if value == nil {
			q.Set(name, fallback)
		} else if _, ok := value.(string); !ok {
			return 400, nil, failure{400, name + " must be a string"}
		}
	}
	kind := j.Trim(stringValue(q.Get("type")))
	if kind == "" {
		kind = "llm.token"
	}
	count := 1.0
	if value := q.Get("count"); value != nil && value != "" {
		number, ok := value.(float64)
		if !ok || math.IsNaN(number) || math.IsInf(number, 0) {
			return 400, nil, failure{400, "count must be a finite number"}
		}
		count = math.Max(1, math.Min(256, math.Floor(number)))
	}
	event := q.Without("count").Merge(j.New("type", kind, "scope", "debug", "runId", "debug-activity", "debug", true))
	sequences := []any{}
	for i := 0; i < int(count); i++ {
		id := "debug:" + uuid()
		envelope := h.publishRunActivity(h.done, user, id, event, true)
		sequences = append(sequences, envelope.Get("seq"))
		h.forgetRunActivity(user, id)
	}
	return 200, j.New("ok", true, "emitted", len(sequences), "seq", sequences), nil
}

func (h *Handler) toolsCatalog(r *http.Request, user string) (any, error) {
	config, err := h.expandedSettings(user)
	if err != nil {
		return nil, err
	}
	skills, err := h.chatInstruction("list-skills", "")
	if err != nil {
		return nil, err
	}
	definitions := h.toolRegistry(j.New("op", "definitions", "user", user, "context", j.New("skills", skills.Get("result"), "agentRunner", true)))
	if definitions.Has("error") {
		return nil, errors.New(stringValue(definitions.Get("error")))
	}
	builtin := h.toolRegistry(j.New("op", "catalog", "user", user, "definitions", definitions.Get("result")))
	if builtin.Has("error") {
		return nil, errors.New(stringValue(builtin.Get("error")))
	}
	snapshot, err := h.diagnosticFact(r.Context(), "diagnosticMcp", user, j.New("configs", config.Get("mcpServers")))
	if err != nil {
		return nil, err
	}
	facts := objectValue(snapshot)
	bindings, err := h.mcpBindings(values(facts.Get("handles")), false)
	if err != nil {
		return nil, err
	}
	tools := append([]any{}, values(builtin.Get("result"))...)
	for _, binding := range bindings {
		tools = append(tools, objectValue(binding).Get("catalog"))
	}
	for index, value := range tools {
		tool := objectValue(value).Copy()
		tool.Set("defaultExposure", settings.ToolExposureFor(nil, stringValue(tool.Get("name"))))
		tools[index] = tool
	}
	order, err := workspace.NewLocaleOrder()
	if err != nil {
		return nil, err
	}
	defer order.Close()
	sort.SliceStable(tools, func(i, k int) bool {
		a, b := objectValue(tools[i]), objectValue(tools[k])
		for _, field := range []string{"category", "serverName", "name"} {
			if difference := order.CompareString(stringValue(a.Get(field)), stringValue(b.Get(field))); difference != 0 {
				return difference < 0
			}
		}
		return false
	})
	if err := order.Err(); err != nil {
		return nil, err
	}
	unavailable := []string{}
	for _, value := range values(facts.Get("servers")) {
		state := objectValue(value)
		if state.Get("status") == "available" {
			continue
		}
		reason := state.Get("reason")
		if reason == nil {
			reason = state.Get("status")
		}
		unavailable = append(unavailable, stringValue(state.Get("name"))+": "+stringValue(reason))
	}
	status := j.New("ok", len(unavailable) == 0)
	if len(unavailable) > 0 {
		status.Set("error", strings.Join(unavailable, ", "))
	}
	data, err := storage.ReadFile(filepath.Join(h.appRoot, "data/tools/profiles.json"))
	if err != nil {
		return nil, err
	}
	profiles, err := j.Decode(data)
	if err != nil {
		return nil, err
	}
	return j.New("profiles", profiles, "tools", tools, "mcp", status), nil
}
