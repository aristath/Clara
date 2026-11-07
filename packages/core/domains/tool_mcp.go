package domains

import (
	"bytes"
	"context"
	"fmt"
	"path/filepath"
	"strings"
	"time"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func selectedMCP(context *j.Object, name string) (*j.Object, error) {
	if !strings.HasPrefix(name, "mcp__") {
		return nil, nil
	}
	selected := objectValue(context.Get("selectedMcp"))
	if selected == nil {
		return nil, nil
	}
	definition := objectValue(objectValue(selected.Get("definition")).Get("function"))
	if definition.Get("name") != name || stringValue(selected.Get("serverName")) == "" || stringValue(selected.Get("rawToolName")) == "" {
		return nil, fmt.Errorf("Selected MCP tool belongs to its original binding")
	}
	return j.Clone(selected).(*j.Object), nil
}

func (h *Handler) retainMCP(ctx context.Context, q, failure *j.Object) *j.Object {
	reply := j.New("next", q)
	if len(values(objectValue(q.Get("mcpResult")).Get("images"))) > 0 {
		reply.Set("media", h.mediaCheckpoint())
	}
	if failure != nil {
		reply.Merge(failure.Without("next", "completed"))
		reply.Set("delay", 250)
	}
	return h.retainToolReply(ctx, q, reply)
}

// Connection acquisition is a physical observation. Retain the exact selected
// generation before live authorization, rather than reconnecting during repair.
func (h *Handler) mcpEffectOutcome(ctx context.Context, q, effect, outcome *j.Object) *j.Object {
	if outcome.Get("error") != nil {
		if effect.Get("kind") != "mcp-connect" && outcome.Get("timeout") == true {
			q.Set("mcpFailure", outcome)
			q.Set("stage", "mcp-error")
			q.Del("effect")
			return h.retainMCP(ctx, q, nil)
		}
		return h.retainToolReply(ctx, q, outcome.Copy())
	}
	if effect.Get("kind") == "mcp-connect" {
		if err := ctx.Err(); err != nil {
			return h.retainToolReply(ctx, q, j.New("error", context.Cause(ctx).Error(), "code", "ABORT_ERR"))
		}
		if objectValue(objectValue(q.Get("context")).Get("selectedMcp")) == nil {
			q.Set("mcpHandles", objectValue(outcome.Get("result")).Get("handles"))
		} else {
			q.Set("mcpHandle", outcome.Get("result"))
		}
		q.Set("stage", "mcp-ready")
	} else {
		q.Set("mcpResult", outcome.Get("result"))
		q.Set("stage", "mcp-result")
		ids := []any{}
		for range values(objectValue(outcome.Get("result")).Get("images")) {
			ids = append(ids, uuid())
		}
		q.Set("mcpImageIds", ids)
		q.Set("mcpAttachments", []any{})
	}
	q.Del("effect")
	return h.retainMCP(ctx, q, nil)
}

func (h *Handler) mcpToolStep(ctx context.Context, q *j.Object) *j.Object {
	name := stringValue(objectValue(q.Get("toolInvocation")).Get("name"))
	user := stringValue(objectValue(q.Get("toolInvocation")).Get("user"))
	selected := objectValue(objectValue(q.Get("context")).Get("selectedMcp"))
	if q.Get("stage") == "mcp-ready" {
		if err := ctx.Err(); err != nil {
			return h.retainToolReply(ctx, q, j.New("error", context.Cause(ctx).Error(), "code", "ABORT_ERR"))
		}
		if selected == nil {
			// Canonical queued jobs and workflow children have no captured model
			// exposure. Resolve their exact name against this one leased discovery;
			// never guess a raw server prefix or acquire a second pool on repair.
			bindings, err := h.mcpBindings(values(q.Get("mcpHandles")), false)
			if err != nil {
				return h.retainMCP(ctx, q, fileReply(nil, err).Merge(j.New("storage", true, "retryable", true)))
			}
			for _, value := range bindings {
				binding := objectValue(value)
				if binding.Get("name") != name {
					continue
				}
				handle := objectValue(values(q.Get("mcpHandles"))[int(binding.Get("handleIndex").(float64))])
				selected = j.New("serverName", handle.Get("name"), "rawToolName", binding.Get("rawToolName"), "handle", handle, "definition", binding.Get("definition"))
				objectValue(q.Get("context")).Set("selectedMcp", selected)
				q.Set("mcpHandle", handle)
				schema := objectValue(objectValue(binding.Get("definition")).Get("function")).Get("parameters")
				q.Set("args", normalizeToolArguments(q.Get("args"), schema))
				q.Del("mcpHandles")
				break
			}
			if selected == nil {
				return h.retainToolReply(ctx, q, j.New("error", fmt.Sprintf("MCP tool %s is unavailable", name)))
			}
		}
		handle := objectValue(q.Get("mcpHandle"))
		if handle == nil {
			return h.retainToolReply(ctx, q, j.New("error", fmt.Sprintf("MCP server '%s' is reconnecting", stringValue(selected.Get("serverName")))))
		}
		if handle.Get("name") != selected.Get("serverName") {
			return h.retainToolReply(ctx, q, j.New("error", "Selected MCP connection belongs to its original server"))
		}
		if failure := h.reauthorizeToolInvocation(q); failure != nil {
			if failure.Get("retryable") == true {
				return h.retainMCP(ctx, q, failure)
			}
			return h.retainToolReply(ctx, q, failure)
		}
		var tool *j.Object
		for _, value := range values(handle.Get("tools")) {
			if objectValue(value).Get("name") == selected.Get("rawToolName") {
				tool = objectValue(value)
				break
			}
		}
		if tool == nil || !truthy(handle.Get("generation")) {
			text, err := h.llmString("tool_results.mcp.not_found", map[string]any{"tool_name": name})
			return h.retainToolReply(ctx, q, fileReply(text, err))
		}
		args := mcpArguments(stringValue(selected.Get("serverName")), stringValue(selected.Get("rawToolName")), user, q.Get("args"), tool.Get("inputSchema"))
		q.Set("args", args)
		q.Set("effect", j.New("kind", "mcp-call", "selectedMcp", selected.Copy().Merge(j.New("handle", handle)), "args", args))
		q.Del("stage")
		return h.retainMCP(ctx, q, nil)
	}
	if q.Get("stage") == "mcp-error" {
		failure := objectValue(q.Get("mcpFailure")).Copy()
		text, err := h.llmString("tool_results.mcp.timeout", map[string]any{"tool_name": name, "seconds": 60})
		if err != nil {
			return h.retainMCP(ctx, q, fileReply(nil, err))
		}
		failure.Set("error", text)
		return h.retainToolReply(ctx, q, failure)
	}
	raw := objectValue(q.Get("mcpResult"))
	if raw.Has("fallback") {
		if err := ctx.Err(); err != nil {
			return h.retainToolReply(ctx, q, j.New("error", context.Cause(ctx).Error(), "code", "ABORT_ERR", "result", raw))
		}
		config := h.setting(user, "load-device", nil)
		q.Set("observation", h.settings.Checkpoint())
		if config.Get("error") != nil {
			return h.retainMCP(ctx, q, config.Copy().Merge(j.New("storage", true, "retryable", true)))
		}
		q.Set("effect", j.New("kind", "mcp-search", "args", q.Get("args"), "cause", raw.Get("fallback"), "baseURL", objectValue(config.Get("result")).Get("browserSearchBaseUrl")))
		q.Del("stage")
		return h.retainMCP(ctx, q, nil)
	}
	if err := h.observeMedia(q.Get("media")); err != nil {
		return h.retainMCP(ctx, q, fileReply(nil, err))
	}
	attachments := values(q.Get("mcpAttachments"))
	images, ids := values(raw.Get("images")), values(q.Get("mcpImageIds"))
	if len(attachments) < len(images) {
		index := len(attachments)
		data := stringValue(images[index])
		if len(j.CodeUnits(data)) > (32*1024*1024*4+2)/3 {
			return h.retainToolReply(ctx, q, j.New("error", "MCP image exceeds 32 MiB"))
		}
		buffer := j.DecodeBase64(data)
		mime := stringValue(media.Sniff(buffer))
		id := stringValue(ids[index])
		if mime != "image/png" && mime != "image/jpeg" && mime != "image/webp" {
			return h.retainToolReply(ctx, q, j.New("error", fmt.Sprintf("Media publication %s needs repair: Unsupported MCP image format. The producing action has finished; do not repeat it to fix saving.", id)))
		}
		if _, err := h.sourceRoot(objectValue(q.Get("source"))); err != nil {
			return h.retainMCP(ctx, q, fileReply(nil, err).Merge(j.New("storage", true, "retryable", true)))
		}
		options := media.Record{"id": id, "filename": fmt.Sprintf("%s-%d%s", name, index+1, media.Extension(mime)), "mimeType": mime, "source": "tool", "provenance": media.Record{"tool": name}, "buffer": true, "recover": true}
		_, err := h.publishMedia(context.WithoutCancel(ctx), filepath.Join(h.root, "users", user, "assets"), bytes.NewReader(buffer), options, float64(time.Now().UnixMilli()))
		if err != nil {
			failure := mediaReply(nil, err)
			if failure.Get("retryable") == true || failure.Get("errno") != nil || failure.Get("published") == true {
				return h.retainMCP(ctx, q, failure.Copy().Merge(j.New("storage", true, "retryable", true)))
			}
			return h.retainToolReply(ctx, q, j.New("error", fmt.Sprintf("Media publication %s needs repair: %s. The producing action has finished; do not repeat it to fix saving.", id, err.Error())))
		}
		q.Set("mcpAttachments", append(attachments, j.New("assetId", id, "alt", "Image from "+name)))
		return h.retainMCP(ctx, q, nil)
	}
	text := stringValue(raw.Get("text"))
	if raw.Get("isError") == true {
		if text == "" {
			var err error
			text, err = h.llmString("tool_results.mcp.returned_error", map[string]any{"tool_name": name})
			if err != nil {
				return h.retainMCP(ctx, q, fileReply(nil, err))
			}
		}
		return h.retainToolReply(ctx, q, j.New("error", text))
	}
	if len(attachments) > 0 {
		if text == "" {
			text = "Image observation captured."
		}
		return h.retainToolReply(ctx, q, j.New("result", j.New("ok", true, "text", text, "attachments", attachments)))
	}
	return h.retainToolReply(ctx, q, j.New("result", text))
}

// Classification belongs to the invoking user, independently of record ownership.
// Internal MCP consumers and foreground tools use the same argument policy.
func mcpArguments(server, raw, user string, input, schema any) *j.Object {
	args := objectValue(normalizeToolArguments(input, schema))
	if server != "songya" {
		return args
	}
	properties := objectValue(objectValue(schema).Get("properties"))
	if properties.Has("type_user") {
		args = args.Copy().Merge(j.New("type_user", user))
	}
	if !args.Has("user") && !((raw == "save_memory" || raw == "save_story") && truthy(args.Get("id"))) && properties.Has("user") {
		args = args.Copy().Merge(j.New("user", user))
	}
	return args
}
