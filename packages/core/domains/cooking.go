package domains

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"path/filepath"
	"sync"

	epicure "github.com/aristath/go-epicure"
	j "github.com/aristath/go-storage/jsonvalue"
)

type cookingOwner struct {
	sync.Mutex
	engine *epicure.Engine
	config epicure.Config
	active int
}
type cookingRequest struct {
	Operation string          `json:"operation"`
	Args      json.RawMessage `json:"args"`
}

// Pure model queries need no filesystem observations or store continuation.
func (h *Handler) cookingHTTP(w http.ResponseWriter, r *http.Request, tool bool) {
	if r.Method != "POST" {
		jsonResponse(w, 405, j.New("error", "Method not allowed"))
		return
	}
	send := func(reply *j.Object) { jsonResponse(w, 200, j.New("value", reply)) }
	h.cooking.Lock()
	config := h.cooking.config
	var err error
	if h.cooking.engine == nil {
		config, err = epicure.LoadConfig(filepath.Join(h.appRoot, "data/cooking.json"))
	}
	h.cooking.Unlock()
	if err != nil {
		send(fileReply(nil, err))
		return
	}
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, config.Limits.MaxRequestBytes))
	if err != nil {
		send(j.New("error", "Cooking request exceeds configured byte safeguard"))
		return
	}
	var request cookingRequest
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err = decoder.Decode(&request); err == nil {
		if decoder.Decode(new(any)) != io.EOF {
			err = errors.New("expected one cooking request")
		}
	}
	if err != nil {
		send(j.New("error", err.Error()))
		return
	}
	admission := &cookingAdmission{}
	defer admission.Close()
	ctx := context.WithValue(r.Context(), cookingResponseKey{}, admission)
	if tool {
		send(h.cookingTool(ctx, request))
		return
	}
	reply := h.calculation(ctx, func(ctx context.Context) (any, error) {
		result, err := h.queryCooking(ctx, request)
		if err != nil {
			return nil, err
		}
		value := wireObject(result)
		return value, nil
	})
	send(reply)
}

func (h *Handler) cookingTool(ctx context.Context, request cookingRequest) *j.Object {
	return h.calculation(ctx, func(ctx context.Context) (any, error) {
		result, err := h.queryCooking(ctx, request)
		if err != nil {
			return nil, err
		}
		text, err := h.llmString("tool_results.cooking.completed", nil)
		return j.New("ok", true, "text", text, "data", wireObject(result)), err
	})
}

// Immutable models are shared in Core; no Node supervisor or second executable.
func (h *Handler) queryCooking(ctx context.Context, request cookingRequest) (epicure.Object, error) {
	owner := &h.cooking
	owner.Lock()
	if owner.engine == nil {
		config, err := epicure.LoadConfig(filepath.Join(h.appRoot, "data/cooking.json"))
		if err != nil {
			owner.Unlock()
			return nil, err
		}
		engine, err := epicure.Open(config)
		if err != nil {
			owner.Unlock()
			return nil, err
		}
		owner.engine, owner.config = engine, config
	}
	config, engine := owner.config, owner.engine
	if len(request.Args) == 0 {
		request.Args = json.RawMessage(`{}`)
	}
	var args epicure.Arguments
	decoder := json.NewDecoder(bytes.NewReader(request.Args))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&args); err != nil {
		owner.Unlock()
		return nil, errors.New("decode cooking arguments: " + err.Error())
	}
	if owner.active >= config.Limits.MaxConcurrentQueries {
		owner.Unlock()
		return nil, errors.New("cooking engine is busy (maxConcurrentQueries reached)")
	}
	owner.active++
	owner.Unlock()
	release := func() { owner.Lock(); owner.active--; owner.Unlock() }
	if admission, ok := ctx.Value(cookingResponseKey{}).(*cookingAdmission); ok {
		admission.release = release
	} else {
		defer release()
	}
	result, err := engine.Query(ctx, epicure.Request{Operation: request.Operation, Args: args})
	if ctx.Err() != nil {
		return nil, errors.New("Cooking operation cancelled")
	}
	if err != nil {
		return nil, err
	}
	data, err := json.Marshal(result)
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > config.Limits.MaxResponseBytes {
		return nil, errors.New("cooking response exceeds configured byte safeguard")
	}
	return result, nil
}

// Slow response publication counts against the same query safeguard as execution.
type cookingResponseKey struct{}
type cookingAdmission struct{ release func() }

func (a *cookingAdmission) Close() {
	if a.release != nil {
		a.release()
	}
}
