package domains

import (
	"context"
	"errors"
	"fmt"
	"math"
	"path/filepath"
	"strings"
	"sync"
	"time"

	response "github.com/aristath/go-llm-response"
	process "github.com/aristath/go-process-runtime"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	workspace "github.com/aristath/go-workspace-files"
)

type diagnosticResult struct {
	value any
	err   error
}

func (h *Handler) diagnostics(ctx context.Context, user string) (any, error) {
	saved := h.setting(user, "load", nil)
	if saved.Get("error") != nil {
		return nil, errors.New(stringValue(saved.Get("error")))
	}
	expanded := workspace.Expand(j.New("op", "expandSettings", "value", saved.Get("result"), "root", h.root, "home", filepath.Dir(h.root), "workspace", filepath.Join(h.root, "users", user), "playbooks", filepath.Join(h.root, "playbooks")))
	if expanded.Get("error") != nil {
		return nil, errors.New(stringValue(expanded.Get("error")))
	}
	config := objectValue(expanded.Get("result"))
	metadata, err := storage.ReadFile(filepath.Join(h.appRoot, "package.json"))
	if err != nil {
		return nil, err
	}
	packageInfo, err := j.Decode(metadata)
	if err != nil {
		return nil, err
	}
	readers := []func() (any, error){
		func() (any, error) {
			value, err := response.Metadata(ctx, "metadata-health", j.New("client", j.New("baseURL", config.Get("llmBaseUrl"), "apiKey", config.Get("llmApiKey"), "priority", "normal"), "timeoutMs", 2000))
			// checkLLMHealth returns a failed health value when transport fails.
			if err != nil {
				return j.New("ok", false, "error", err.Error()), nil
			}
			return value, nil
		},
		func() (any, error) { return h.diagnosticFact(ctx, "diagnosticPlaybooks", user, nil) },
		func() (any, error) { return h.diagnosticDisk(ctx) },
		func() (any, error) {
			return h.diagnosticFact(ctx, "diagnosticMcp", user, j.New("configs", config.Get("mcpServers")))
		},
		func() (any, error) { return h.diagnosticFact(ctx, "diagnosticAudio", user, nil) },
	}
	results := make([]diagnosticResult, len(readers))
	var jobs sync.WaitGroup
	for index, read := range readers {
		jobs.Add(1)
		go func() { defer jobs.Done(); results[index].value, results[index].err = read() }()
	}
	jobs.Wait()
	return diagnosticResponse(config, objectValue(packageInfo).Get("version"), float64(time.Now().UnixMilli()), math.Round(time.Since(h.started).Seconds()), results), nil
}

func (h *Handler) diagnosticFact(ctx context.Context, action, user string, args any) (any, error) {
	value, err := h.callback(ctx, action, user, args)
	if err != nil {
		return nil, err
	}
	reply := objectValue(value)
	if reply == nil {
		return nil, errors.New("Invalid diagnostic execution reply")
	}
	if reply.Get("error") != nil {
		return nil, errors.New(stringValue(reply.Get("error")))
	}
	return reply.Get("result"), nil
}

func diagnosticResponse(config *j.Object, version any, now, uptime float64, results []diagnosticResult) *j.Object {
	value := func(index int, fallback func(error) any) any {
		if results[index].err != nil {
			return fallback(results[index].err)
		}
		return results[index].value
	}
	failure := func(err error) any { return j.New("ok", false, "error", err.Error()) }
	llm := value(0, func(err error) any { return j.New("ok", false, "models", []any{}, "error", err.Error()) })
	playbooks := j.New()
	if results[1].err != nil {
		playbooks = failure(results[1].err).(*j.Object)
	} else {
		entries, _ := results[1].value.([]any)
		invalid := []any{}
		for _, entry := range entries {
			row := objectValue(entry)
			if row.Get("invalid") == true {
				invalid = append(invalid, j.New("id", row.Get("id"), "error", row.Get("error")))
			}
		}
		playbooks = j.New("ok", len(invalid) == 0, "count", len(entries)-len(invalid), "invalid", len(invalid), "errors", invalid)
	}
	servers, _ := config.Get("mcpServers").([]any)
	mcp := j.New("ok", false, "configured", len(servers))
	if results[3].err != nil {
		mcp.Set("error", results[3].err.Error())
	} else {
		facts := objectValue(results[3].value)
		states, _ := facts.Get("servers").([]any)
		available := true
		for _, state := range states {
			if objectValue(state).Get("status") != "available" {
				available = false
			}
		}
		mcp.Set("ok", available)
		mcp.Set("connected", facts.Get("connected"))
		mcp.Set("servers", states)
	}
	model := stringValue(config.Get("defaultModel"))
	capabilities := objectValue(objectValue(llm).Get("modelCapabilities")).Get(model)
	if capabilities == nil {
		capabilities = response.ModelCapabilities(model)
	}
	memory := j.New("enabled", objectValue(config.Get("memoryContext")).Get("enabled") != false)
	return j.New("now", now, "core", j.New("version", version), "uptimeSeconds", uptime,
		"settings", j.New("llmBaseUrl", config.Get("llmBaseUrl"), "defaultModel", config.Get("defaultModel"), "contextSize", config.Get("contextSize"), "workspace", config.Get("workspace"), "memoryContext", memory),
		"llm", llm, "audioTranscription", value(4, func(err error) any { return j.New("ok", false, "reason", err.Error()) }),
		"defaultModelCapabilities", capabilities, "playbooks", playbooks, "memory", j.New("context", memory), "mcp", mcp, "disk", value(2, failure))
}

func (h *Handler) diagnosticDisk(ctx context.Context) (any, error) {
	controls := make(chan process.Control, 1)
	output, err := process.Run(ctx, process.Command{File: "df", Args: []string{"-h", h.appRoot}, MaxBuffer: 1024 * 1024}, controls, func(event process.Event) bool {
		if event.Type == "started" {
			controls <- process.Control{Type: "admit"}
		}
		return true
	})
	if err != nil {
		return nil, err
	}
	if output.ExitCode == nil || *output.ExitCode != 0 {
		return nil, fmt.Errorf("Command failed: df -h %s\n%s", h.appRoot, output.Stderr)
	}
	lines := strings.Split(strings.TrimSpace(string(output.Stdout)), "\n")
	if len(lines) < 2 {
		return nil, errors.New("Disk usage response has no filesystem row")
	}
	fields := strings.Fields(lines[1])
	if len(fields) < 6 {
		return nil, errors.New("Disk usage response has an incomplete filesystem row")
	}
	return j.New("ok", true, "filesystem", fields[0], "used", fields[2], "available", fields[3], "capacity", fields[4], "mount", fields[5]), nil
}
