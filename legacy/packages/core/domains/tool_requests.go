package domains

import (
	"context"
	"fmt"
	"math"
	"strings"

	settings "github.com/aristath/go-settings"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) beginShellTool(ctx context.Context, q *j.Object) *j.Object {
	args := objectValue(q.Get("args"))
	command, err := h.toolString(args, "command", true)
	if err != nil {
		return h.retainToolReply(ctx, q, fileReply(nil, err))
	}
	cwd, err := h.toolString(args, "cwd", false)
	if err != nil {
		return h.retainToolReply(ctx, q, fileReply(nil, err))
	}
	timeout, err := h.toolNumber(args, "timeout")
	if err != nil {
		return h.retainToolReply(ctx, q, fileReply(nil, err))
	}
	seconds := 30.0
	if timeout != nil {
		seconds = math.Max(0, math.Min(3600, math.Floor(timeout.(float64))))
	}
	effect := j.New("kind", "shell", "command", command, "env", j.New("CLARA_USER_ID", objectValue(q.Get("toolInvocation")).Get("user"), "CLARA_DATA_DIR", h.root, "CLARA_APP_ROOT", h.appRoot))
	if args.Get("cwd") != nil {
		effect.Set("cwd", cwd)
	}
	if seconds > 0 {
		effect.Set("timeoutMs", seconds*1000)
	}
	q.Set("effect", effect)
	return h.retainToolReply(ctx, q, j.New("next", q))
}

func (h *Handler) beginURLTool(ctx context.Context, q *j.Object) *j.Object {
	q.Set("stage", "url-summarizer-prepare")
	args := objectValue(q.Get("args"))
	if _, err := h.toolBoolean(args.Get("include_content"), "include_content"); err != nil {
		return h.retainToolReply(ctx, q, fileReply(nil, err))
	}
	loaded := h.setting(stringValue(objectValue(q.Get("toolInvocation")).Get("user")), "load", nil)
	q.Set("observation", h.settings.Checkpoint())
	if loaded.Get("error") != nil {
		return h.waitRequestTool(ctx, q, loaded)
	}
	url, err := h.toolString(args, "url", true)
	if err != nil {
		return h.retainToolReply(ctx, q, fileReply(nil, err))
	}
	refresh, err := h.toolBoolean(args.Get("refresh"), "refresh")
	if err != nil {
		return h.retainToolReply(ctx, q, fileReply(nil, err))
	}
	base := settings.URLSummarizerBaseURL(objectValue(loaded.Get("result")).Get("urlSummarizerBaseUrl"))
	q.Del("stage")
	q.Set("effect", j.New("kind", "url-summarizer", "baseURL", base, "body", j.New("url", url, "refresh", refresh == true, "includeContent", true)))
	return h.retainToolReply(ctx, q, j.New("next", q))
}

func (h *Handler) waitRequestTool(ctx context.Context, q, failure *j.Object) *j.Object {
	return h.retainToolReply(ctx, q, failure.Copy().Merge(j.New("next", q, "delay", 250, "storage", true, "retryable", true)))
}

// The accepted provider response is retained before reading local presentation
// strings. Repairing those strings must never repeat a command or a URL request.
func (h *Handler) finishRequestTool(ctx context.Context, q *j.Object) *j.Object {
	raw := objectValue(q.Get("providerResult"))
	var result *j.Object
	var err error
	if q.Get("stage") == "shell-result" {
		stdout, stderr := stringValue(raw.Get("stdout")), stringValue(raw.Get("stderr"))
		var text string
		text, err = h.shellOutput(stdout, stderr, raw.Get("exitCode"))
		data := j.New("stdout", stdout, "stderr", stderr, "exitCode", raw.Get("exitCode"))
		if raw.Get("cancelled") == true {
			data.Set("cancelled", true)
		}
		result = j.New("result", j.New("ok", raw.Get("exitCode") == float64(0), "text", text, "data", data))
	} else {
		result, err = h.urlToolReply(q, raw)
	}
	if err != nil {
		return h.waitRequestTool(ctx, q, fileReply(nil, err))
	}
	return h.retainToolReply(ctx, q, result)
}

func (h *Handler) shellOutput(stdout, stderr string, exitCode any) (string, error) {
	stdout, stderr = j.Trim(stdout), j.Trim(stderr)
	parts := []string{}
	if stdout != "" {
		parts = append(parts, stdout)
	}
	if stderr != "" {
		header, err := h.llmString("tool_results.stderr_header", nil)
		if err != nil {
			return "", err
		}
		parts = append(parts, header+"\n"+stderr)
	}
	if exitCode != nil && exitCode != float64(0) {
		text, err := h.llmString("tool_results.exit_header", map[string]any{"exit_code": exitCode})
		if err != nil {
			return "", err
		}
		parts = append(parts, text)
	}
	if len(parts) == 0 {
		return h.llmString("tool_results.empty", nil)
	}
	return strings.Join(parts, "\n"), nil
}

func (h *Handler) urlToolReply(q, raw *j.Object) (*j.Object, error) {
	status, _ := raw.Get("status").(float64)
	if status < 200 || status >= 300 {
		message := fmt.Sprintf("URL summarizer returned HTTP %.0f", status)
		if body := stringValue(raw.Get("body")); body != "" {
			message += ": " + body
		}
		return j.New("error", message), nil
	}
	article := objectValue(raw.Get("body"))
	if article == nil {
		return j.New("error", "URL summarizer returned a non-object response"), nil
	}
	url, summary, content := stringValue(article.Get("url")), stringValue(article.Get("summary")), stringValue(article.Get("content"))
	if article.Get("ok") != true {
		message := j.Trim(stringValue(article.Get("error")))
		if message == "" {
			if url == "" {
				url = stringValue(objectValue(q.Get("args")).Get("url"))
			}
			message = "URL summarizer could not read " + url + ": " + stringValue(article.Get("status"))
		}
		return j.New("error", message), nil
	}
	cache, _ := article.Get("cacheStatus").(string)
	if cache != "hit" && cache != "refreshed" {
		cache = "miss"
	}
	urlLabel, err := h.llmString("tool_results.read_url.url_label", map[string]any{"url": url})
	if err != nil {
		return nil, err
	}
	cacheLabel, err := h.llmString("tool_results.read_url.cache_label", map[string]any{"cache_status": cache})
	if err != nil {
		return nil, err
	}
	parts := []string{urlLabel, cacheLabel, ""}
	if summary != "" {
		heading, err := h.llmString("tool_results.read_url.summary_heading", nil)
		if err != nil {
			return nil, err
		}
		parts = append(parts, heading, summary)
	}
	include, _ := h.toolBoolean(objectValue(q.Get("args")).Get("include_content"), "include_content")
	if include == true || j.Trim(summary) == "" {
		heading, err := h.llmString("tool_results.read_url.content_heading", nil)
		if err != nil {
			return nil, err
		}
		parts = append(parts, "", heading, content)
	}
	characters, _ := article.Get("contentChars").(float64)
	if math.IsNaN(characters) || math.IsInf(characters, 0) {
		characters = 0
	}
	return j.New("result", j.New("ok", true, "text", strings.Join(parts, "\n"), "data", j.New("url", url, "cache_status", cache, "final_url", stringValue(article.Get("finalUrl")), "status", stringValue(article.Get("status")), "method", stringValue(article.Get("method")), "summary_chars", len(j.CodeUnits(summary)), "content_chars", characters))), nil
}
