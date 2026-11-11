package domains

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"time"

	conversations "github.com/aristath/go-conversations"
	process "github.com/aristath/go-process-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Songya remains an independent application. Catalogue reads use its existing
// read-only query protocol; writes use the same native MCP pool as agent tools.
func (h *Handler) memorySettings(ctx context.Context, user string) (*j.Object, error) {
	expanded := h.privateDomainCall(ctx, j.New("domain", "execution-settings", "user", user))
	if expanded.Has("error") {
		return nil, errors.New(stringValue(expanded.Get("error")))
	}
	return objectValue(expanded.Get("result")), nil
}

func songyaLocation(settings *j.Object) (*j.Object, error) {
	for _, value := range values(settings.Get("mcpServers")) {
		server := objectValue(value)
		if server.Get("name") != "songya" {
			continue
		}
		args := values(server.Get("args"))
		option := func(name string) string {
			for _, arg := range args {
				if text, found := strings.CutPrefix(stringValue(arg), name+"="); found {
					return text
				}
			}
			for index, arg := range args {
				if arg == name && index+1 < len(args) {
					return stringValue(args[index+1])
				}
			}
			return ""
		}
		store := option("--store")
		if store == "" {
			return nil, errors.New("Songya registration needs --store")
		}
		location := j.New("store", store)
		if config := option("--config"); config != "" {
			location.Set("config", config)
		}
		return location, nil
	}
	return nil, errors.New("Songya is not registered; run npm run songya:configure")
}

func (h *Handler) songyaQuery(ctx context.Context, location *j.Object, command string, fields *j.Object) (*j.Object, error) {
	controls := make(chan process.Control, 1)
	output, err := process.Run(ctx, process.Command{File: filepath.Join(h.appRoot, ".bin/songya-query"),
		Stdin:   bytes.NewReader(j.Encode(location.Copy().Merge(fields).Merge(j.New("command", command)))),
		Timeout: time.Minute, MaxBuffer: 64 * 1024 * 1024}, controls, func(e process.Event) bool {
		if e.Type == "started" {
			controls <- process.Control{Type: "admit"}
		}
		return true
	})
	if err != nil || output.ExitCode == nil || *output.ExitCode != 0 || output.TimedOut || output.Cancelled || output.BufferExceeded {
		message := strings.TrimSpace(string(output.Stderr))
		if message == "" {
			message = "query process did not complete"
			if err != nil {
				message = err.Error()
			} else if output.ExitCode != nil {
				message = fmt.Sprintf("query process exited with status %d", *output.ExitCode)
			}
		}
		return nil, fmt.Errorf("Songya %s unavailable: %s", command, message)
	}
	value, err := j.Decode(output.Stdout)
	if err != nil {
		return nil, err
	}
	if objectValue(value) == nil {
		return nil, errors.New("Songya query returned no result")
	}
	return objectValue(value), nil
}

// The existing retained-write continuation freezes the connection, request and
// accepted result. A replacement Core observes the same physical invocation;
// it cannot submit that invocation to a replacement execution lifetime.
func (h *Handler) memoryWrite(ctx context.Context, input *j.Object) *j.Object {
	frame := input.Copy()
	user, id := stringValue(frame.Get("user")), stringValue(frame.Get("callId"))
	deferReply := func(err error) *j.Object { return j.New("error", err.Error(), "next", frame, "delay", 250) }
	if err := h.restoreObservations(ctx); err != nil {
		return deferReply(err)
	}
	x, err := h.chatExecutionOwner(ctx, user, j.New())
	if err != nil {
		return deferReply(err)
	}
	if frame.Get("executionHost") == nil {
		frame.Set("executionHost", x.node)
	} else if frame.Get("executionHost") != x.node && !frame.Has("outcome") {
		frame.Set("outcome", fileReply(nil, &conversations.JobOutcomeUnknown{Err: errors.New("Original Songya write outcome is unconfirmed; retry only with its original idempotency key")}))
	}
	retain := func() error { return h.rememberPublicWrite(ctx, user, frame) }
	if err := retain(); err != nil {
		return deferReply(err)
	}
	lease := "memory-write:" + id
	if frame.Get("selectedMcp") == nil && !frame.Has("outcome") {
		settings, err := h.memorySettings(ctx, user)
		if err != nil {
			return deferReply(err)
		}
		registered := false
		for _, server := range values(settings.Get("mcpServers")) {
			registered = registered || objectValue(server).Get("name") == "songya"
		}
		if !registered {
			frame.Set("outcome", j.New("error", "Songya is not registered; run npm run songya:configure"))
		} else {
			if _, err := h.chatMCP(ctx, user, "acquire", j.New("id", lease, "configs", settings.Get("mcpServers"))); err != nil {
				return deferReply(err)
			}
			value, err := h.chatMCP(ctx, user, "ensure", j.New("id", lease, "name", "songya", "wait", true))
			if err != nil {
				return deferReply(err)
			}
			handle := objectValue(value)
			var schema any
			for _, value := range values(handle.Get("tools")) {
				if objectValue(value).Get("name") == "save_memory" {
					schema = objectValue(value).Get("inputSchema")
				}
			}
			if schema == nil || !truthy(handle.Get("generation")) {
				frame.Set("outcome", j.New("error", "Songya is unavailable; your memory was not saved"))
			} else {
				frame.Set("args", mcpArguments("songya", "save_memory", user, frame.Get("args"), schema))
				frame.Set("selectedMcp", j.New("serverName", "songya", "rawToolName", "save_memory", "handle", handle))
			}
		}
		if err := retain(); err != nil {
			return deferReply(err)
		}
	}
	job := j.New("id", id, "callId", id, "direct", true, "owner", j.New("userId", user))
	if !frame.Has("outcome") {
		reply, err := x.waitProvider(ctx, job, "tool-effect", j.New("operation", "tool-effect", "job", job,
			"effect", j.New("kind", "mcp-call", "selectedMcp", frame.Get("selectedMcp"), "args", frame.Get("args"), "callKey", frame.Get("callKey"))))
		if err != nil {
			return deferReply(err)
		}
		value, err := providerOutcome(reply)
		outcome := fileReply(value, err)
		if err == nil {
			raw := objectValue(value)
			outcome = j.New("result", raw.Get("structuredContent"))
			if raw.Get("isError") == true {
				message := raw.Get("structuredContent")
				if message == nil {
					message = raw.Get("text")
				}
				outcome = j.New("error", string(j.Encode(message)))
			}
		}
		frame.Set("outcome", outcome)
		if err := retain(); err != nil {
			return deferReply(err)
		}
	}
	if frame.Get("executionHost") == x.node {
		if err := x.acknowledgeProviders(ctx, job); err != nil {
			return deferReply(err)
		}
	}
	if _, err := h.chatMCP(ctx, user, "release", j.New("id", lease)); err != nil {
		return deferReply(err)
	}
	if err := h.forgetPublicWrite(ctx, user, id); err != nil {
		return deferReply(err)
	}
	return objectValue(frame.Get("outcome"))
}
