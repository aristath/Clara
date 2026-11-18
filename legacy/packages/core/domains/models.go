package domains

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"path/filepath"
	"strings"
	"sync"

	response "github.com/aristath/go-llm-response"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) router(ctx context.Context, user, path string, body *j.Object, timeout int) (*j.Object, error) {
	saved := h.setting(user, "load", nil)
	if saved.Get("error") != nil {
		return nil, fmt.Errorf("Settings unavailable: %s", saved.Get("error"))
	}
	settings := saved.Get("result").(*j.Object)
	result, err := response.Metadata(ctx, "metadata-router-request", j.New("client", j.New("baseURL", settings.Get("llmBaseUrl"), "apiKey", settings.Get("llmApiKey"), "priority", "normal"), "path", path, "body", body, "timeoutMs", timeout))
	if err != nil {
		return nil, err
	}
	return result.(*j.Object), nil
}

func (h *Handler) templateRouter(r *http.Request, user, path string, body *j.Object) (any, error) {
	reply, err := h.router(r.Context(), user, path, body, 120000)
	if err != nil {
		return nil, err
	}
	value := reply.Get("body")
	if reply.Get("ok") != true {
		message := ""
		if body, ok := value.(*j.Object); ok {
			if problem, ok := body.Get("error").(*j.Object); ok {
				message = stringValue(problem.Get("message"))
			} else {
				message = stringValue(body.Get("error"))
			}
		}
		if message == "" {
			message = fmt.Sprintf("Template backend returned HTTP %v", reply.Get("status"))
		}
		return nil, failure{400, message}
	}
	return value, nil
}

func (h *Handler) templateModels(r *http.Request, user string) ([]any, error) {
	value, err := h.templateRouter(r, user, "/api/models", nil)
	if err != nil {
		return nil, err
	}
	rows, ok := value.([]any)
	if !ok {
		return nil, failure{502, "Invalid model inventory"}
	}
	models := []any{}
	for _, value := range rows {
		model, ok := value.(*j.Object)
		if !ok {
			return nil, failure{502, "Invalid model inventory"}
		}
		name := model.Get("name")
		if name == nil {
			name = model.Get("id")
		}
		models = append(models, j.New("id", model.Get("id"), "name", name, "supported", model.Get("weights_format") == "safetensors"))
	}
	return models, nil
}

func (h *Handler) templatePreview(r *http.Request, user, model, template string, request *j.Object) (*j.Object, error) {
	request = request.Without("chat_template_overrides")
	request.Set("model", model)
	request.Set("chat_template", template)
	value, err := h.templateRouter(r, user, "/tokenize", request)
	if err != nil {
		return nil, err
	}
	encoded, _ := value.(*j.Object)
	tokens, ok := encoded.Get("tokens").([]any)
	if !ok {
		return nil, failure{502, "Backend did not return prompt tokens"}
	}
	decoded, err := h.templateRouter(r, user, "/detokenize", j.New("model", model, "tokens", tokens))
	if err != nil {
		return nil, err
	}
	count := encoded.Get("count")
	if count == nil {
		count = len(tokens)
	}
	text, _ := decoded.(*j.Object)
	return j.New("prompt", text.Get("prompt"), "count", count), nil
}

func (h *Handler) modelTemplates(r *http.Request, user string) (int, any, error) {
	if r.Method != "GET" && r.Method != "POST" {
		return notFound()
	}
	var input *j.Object
	var err error
	if r.Method == "POST" {
		input, err = body(r)
		if err != nil {
			return 0, nil, err
		}
		if _, ok := input.Get("model").(string); !ok {
			return 0, nil, failure{400, "Model and template are required"}
		}
		if _, ok := input.Get("template").(string); !ok || strings.TrimSpace(stringValue(input.Get("template"))) == "" {
			return 0, nil, failure{400, "Model and template are required"}
		}
	}
	models, err := h.templateModels(r, user)
	if err != nil {
		return 0, nil, err
	}
	model := r.URL.Query().Get("model")
	if input != nil {
		model = stringValue(input.Get("model"))
	}
	if model == "" && r.Method == "GET" {
		return 200, j.New("models", models, "document", nil), nil
	}
	var selected *j.Object
	for _, value := range models {
		if row := value.(*j.Object); row.Get("id") == model {
			selected = row
			break
		}
	}
	if selected == nil {
		return 0, nil, failure{404, "Unknown model"}
	}
	root := filepath.Join(h.root, "model-templates")
	if r.Method == "GET" {
		value, err := h.templateRouter(r, user, "/api/models/"+url.PathEscape(model)+"/chat-template", nil)
		if err != nil {
			return 0, nil, err
		}
		original, _ := value.(*j.Object)
		document, err := response.ReadTemplate(model, root)
		if err != nil {
			return 0, nil, err
		}
		document.Set("original", original.Get("template"))
		document.Set("supported", selected.Get("supported"))
		return 200, j.New("models", models, "document", document), nil
	}
	if selected.Get("supported") != true {
		return 0, nil, failure{400, "This backend does not support per-request vLLM templates"}
	}
	template := stringValue(input.Get("template"))
	if input.Get("action") == "preview" {
		request, ok := input.Get("request").(*j.Object)
		if !ok {
			return 0, nil, failure{400, "Preview request must contain messages"}
		}
		if _, ok := request.Get("messages").([]any); !ok {
			return 0, nil, failure{400, "Preview request must contain messages"}
		}
		value, err := h.templatePreview(r, user, model, template, request)
		return 200, value, err
	}
	enabled, ok := input.Get("enabled").(bool)
	if !ok {
		return 0, nil, failure{400, "Enabled and revision are required"}
	}
	revision, ok := input.Get("revision").(string)
	if !ok {
		return 0, nil, failure{400, "Enabled and revision are required"}
	}
	current, err := response.ReadTemplate(model, root)
	if err != nil {
		return 0, nil, err
	}
	if enabled || current.Get("template") != template {
		sample := j.New("messages", []any{j.New("role", "system", "content", "You are a helpful assistant."), j.New("role", "user", "content", "Hello")}, "add_generation_prompt", true, "chat_template_kwargs", j.New("enable_thinking", true, "preserve_thinking", true))
		if _, err := h.templatePreview(r, user, model, template, sample); err != nil {
			return 0, nil, err
		}
	}
	h.templateMu.Lock()
	saved, err := response.SaveTemplate(model, template, enabled, revision, root)
	h.templateMu.Unlock()
	if err != nil {
		return 0, nil, failure{409, err.Error()}
	}
	saved.Set("original", nil)
	saved.Set("supported", true)
	return 200, saved, nil
}

func (h *Handler) compactionModels(r *http.Request, user string) (int, any, error) {
	var inventory, aliases *j.Object
	var inventoryError, aliasError error
	var pending sync.WaitGroup
	pending.Go(func() { inventory, inventoryError = h.router(r.Context(), user, "/api/models", nil, 10000) })
	pending.Go(func() { aliases, aliasError = h.router(r.Context(), user, "/api/aliases", nil, 10000) })
	pending.Wait()
	if inventoryError != nil {
		return 0, nil, inventoryError
	}
	if aliasError != nil {
		return 0, nil, aliasError
	}
	if inventory.Get("ok") != true || aliases.Get("ok") != true {
		return 0, nil, failure{502, "Could not load models from the inference router"}
	}
	rows, ok := inventory.Get("body").([]any)
	names, aliasesOK := aliases.Get("body").([]any)
	if !ok || !aliasesOK {
		return 0, nil, failure{502, "Invalid inference router model inventory"}
	}
	models := []any{}
	for _, value := range names {
		row, _ := value.(*j.Object)
		if target := stringValue(row.Get("target")); target != "" {
			models = append(models, j.New("id", row.Get("alias"), "name", stringValue(row.Get("alias"))+" → "+target))
		}
	}
	for _, value := range rows {
		row, _ := value.(*j.Object)
		name := strings.TrimSpace(stringValue(row.Get("name")))
		if name == "" {
			name = stringValue(row.Get("id"))
		}
		models = append(models, j.New("id", row.Get("id"), "name", name))
	}
	return 200, j.New("models", models), nil
}
