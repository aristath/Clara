package response

import (
	"context"
	_ "embed"
	j "github.com/aristath/go-storage/jsonvalue"
	"io"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
)

//go:embed model-capabilities.json
var capabilityRules []byte

type capabilityRule struct {
	pattern      *regexp.Regexp
	capabilities *Object
}

var capabilityData = func() *Object {
	value, err := j.Decode(capabilityRules)
	if err != nil {
		panic(err)
	}
	return obj(value)
}()
var rules = func() []capabilityRule {
	rules := []capabilityRule{}
	for _, v := range arr(capabilityData.Get("rules")) {
		row := obj(v)
		rules = append(rules, capabilityRule{regexp.MustCompile(text(row.Get("pattern"))), obj(row.Get("capabilities"))})
	}
	return rules
}()

func ModelCapabilities(id string) *Object {
	result := obj(capabilityData.Get("defaults")).Copy()
	normalized := strings.ReplaceAll(strings.ToLower(strings.TrimSpace(id)), ".", "")
	for _, rule := range rules {
		if rule.pattern.MatchString(normalized) {
			result.Merge(rule.capabilities)
		}
	}
	return result
}
func AliasValues(values *Object, rows []any) *Object {
	result := values.Copy()
	targets := map[string]string{}
	order := []string{}
	for _, v := range rows {
		row := obj(v)
		alias, target := text(row.Get("alias")), text(row.Get("target"))
		if alias != "" && target != "" {
			if _, exists := targets[alias]; !exists {
				order = append(order, alias)
			}
			targets[alias] = target
		}
	}
	for _, alias := range order {
		target := alias
		seen := map[string]bool{}
		for targets[target] != "" && !seen[target] {
			seen[target] = true
			target = targets[target]
		}
		if !seen[target] && values.Has(target) {
			result.Set(alias, values.Get(target))
		}
	}
	return result
}
func routerURL(base string) (string, error) {
	u, err := url.Parse(base)
	if err != nil {
		return "", err
	}
	path := strings.TrimRight(u.Path, "/")
	if len(path) >= 3 && strings.EqualFold(path[len(path)-3:], "/v1") {
		path = path[:len(path)-3]
	}
	u.Path = path
	u.RawPath = ""
	u.RawQuery = ""
	u.Fragment = ""
	return strings.TrimRight(u.String(), "/"), nil
}
func (c *ModelClient) get(ctx context.Context, path string) (any, error) {
	res, err := c.request(ctx, "GET", path, nil, nil)
	if err != nil {
		return nil, err
	}
	return readJSON(res)
}
func (c *ModelClient) RouterModels(ctx context.Context) *Object {
	root, err := routerURL(c.BaseURL)
	if err != nil {
		return nil
	}
	router := *c
	router.BaseURL = root
	payload, err := router.get(ctx, "/api/models")
	if err != nil {
		return nil
	}
	rows, ok := payload.([]any)
	if !ok {
		rows, ok = obj(payload).Get("models").([]any)
	}
	if !ok {
		return nil
	}
	contexts, capabilities := New(), New()
	completeModels := true
	for _, value := range rows {
		row := obj(value)
		id, valid := row.Get("id").(string)
		if !valid {
			completeModels = false
			continue
		}
		context := num(row.Get("context"))
		if finite(context) && context > 0 {
			contexts.Set(id, math.Floor(context))
		}
		caps := ModelCapabilities(id)
		if row.Get("profile") == "vision" {
			caps.Set("multimodal", true)
		}
		if num(contexts.Get(id)) > 0 {
			caps.Set("contextWindow", contexts.Get(id))
		}
		capabilities.Set(id, caps)
	}
	aliases, err := router.get(ctx, "/api/aliases")
	aliasRows, complete := aliases.([]any)
	if err != nil || !completeModels {
		complete = false
	}
	for _, value := range aliasRows {
		row := obj(value)
		_, alias := row.Get("alias").(string)
		_, target := row.Get("target").(string)
		if !alias || !target {
			complete = false
		}
	}
	return New("contexts", AliasValues(contexts, aliasRows), "capabilities", AliasValues(capabilities, aliasRows), "complete", complete)
}

type cachedContext struct {
	value   float64
	expires time.Time
}

var contextCache = struct {
	sync.Mutex
	entries map[string]cachedContext
}{entries: map[string]cachedContext{}}

func (c *ModelClient) ContextWindow(ctx context.Context, model string) any {
	key := c.BaseURL + "\n" + model
	remember := func(n float64) any {
		contextCache.Lock()
		defer contextCache.Unlock()
		contextCache.entries[key] = cachedContext{n, time.Now().Add(time.Minute)}
		return n
	}
	discovered := c.RouterModels(ctx)
	if discovered != nil {
		if n := num(obj(discovered.Get("contexts")).Get(model)); finite(n) && n > 0 {
			return remember(n)
		}
		if truth(discovered.Get("complete")) && !obj(discovered.Get("capabilities")).Has(model) {
			contextCache.Lock()
			delete(contextCache.entries, key)
			contextCache.Unlock()
			return nil
		}
	} else if ctx.Err() == nil {
		value, err := c.get(ctx, "/models/"+encodeComponent(model))
		if err == nil {
			for _, field := range []string{"context_length", "max_model_len", "max_context_length", "context_window"} {
				n := num(obj(value).Get(field))
				if finite(n) && n >= 1 {
					return remember(math.Floor(n))
				}
			}
		}
	}
	contextCache.Lock()
	defer contextCache.Unlock()
	cached, ok := contextCache.entries[key]
	if !ok {
		return nil
	}
	if !time.Now().Before(cached.expires) {
		delete(contextCache.entries, key)
		return nil
	}
	return cached.value
}
func Metadata(ctx context.Context, op string, input *Object) (any, error) {
	timeout := 2000.
	if input.Has("timeoutMs") {
		if n := num(input.Get("timeoutMs")); finite(n) {
			timeout = math.Max(1, n)
		}
	}
	ctx, cancel := context.WithTimeout(ctx, milliseconds(timeout))
	defer cancel()
	client := Client(obj(input.Get("client")))
	defer client.HTTP.CloseIdleConnections()
	switch op {
	case "metadata-router-request":
		base, err := routerURL(client.BaseURL)
		if err != nil {
			return nil, err
		}
		client.BaseURL = base
		method := "GET"
		body := obj(input.Get("body"))
		if body != nil {
			method = "POST"
		}
		res, err := client.request(ctx, method, text(input.Get("path")), body, New("content-type", "application/json"))
		if err != nil {
			return nil, err
		}
		defer res.Body.Close()
		data, err := io.ReadAll(res.Body)
		if err != nil {
			return nil, err
		}
		value, err := j.Decode(data)
		if err != nil {
			value = string(data)
		}
		return New("ok", res.StatusCode >= 200 && res.StatusCode < 300, "status", res.StatusCode, "body", value), nil

	case "metadata-context":
		return client.ContextWindow(ctx, text(input.Get("model"))), nil
	case "metadata-health":
		var payload any
		var err error
		for attempt := 0; ; attempt++ {
			payload, err = client.get(ctx, "/models")
			if err == nil {
				break
			}
			provider, _ := err.(*ProviderError)
			status := 0
			var retryHeaders http.Header
			if provider != nil {
				status = provider.Status
				retryHeaders = provider.Headers
			}
			if attempt >= 2 || ctx.Err() != nil || !retryable(status, retryHeaders) && status != 0 {
				break
			}
			if failure := sleepContext(ctx, retryDelay(retryHeaders, attempt, false)); failure != nil {
				err = failure
				break
			}
		}
		if err != nil {
			return New("ok", false, "error", err.Error()), nil
		}
		rows, ok := obj(payload).Get("data").([]any)
		if !ok {
			return New("ok", false, "error", "Model list has no data array"), nil
		}
		models := []any{}
		for _, v := range rows {
			models = append(models, obj(v).Get("id"))
		}
		result := New("ok", true, "models", models)
		if discovered := client.RouterModels(ctx); discovered != nil {
			result.Set("modelContexts", discovered.Get("contexts"))
			result.Set("modelCapabilities", discovered.Get("capabilities"))
		}
		return result, nil
	}
	return nil, nil
}
