// Command memory exposes the memory package through JSON stdin/stdout.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"

	memory "github.com/aristath/go-md-memory-engine"
)

func main() { os.Exit(run()) }
func run() int {
	var request struct {
		Root      string          `json:"root"`
		Command   string          `json:"command"`
		Input     json.RawMessage `json:"input"`
		Embedding *struct {
			BaseURL        string `json:"baseUrl"`
			Model          string `json:"model"`
			APIKey         string `json:"apiKey"`
			Dimensions     int    `json:"dimensions"`
			BatchSize      int    `json:"batchSize"`
			ChunkRunes     int    `json:"chunkRunes"`
			TimeoutSeconds int    `json:"timeoutSeconds"`
		} `json:"embedding"`
	}
	if e := json.NewDecoder(os.Stdin).Decode(&request); e != nil {
		return failure(e)
	}
	options := memory.Options{}
	if e := request.Embedding; e != nil {
		options.Embedding = &memory.EmbeddingConfig{BaseURL: e.BaseURL, Model: e.Model, APIKey: e.APIKey, Dimensions: e.Dimensions, BatchSize: e.BatchSize, ChunkRunes: e.ChunkRunes, TimeoutSeconds: e.TimeoutSeconds}
	}
	store, e := memory.Open(request.Root, options)
	if e != nil {
		return failure(e)
	}
	defer store.Close()
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	decode := func(v any) error {
		d := json.NewDecoder(bytes.NewReader(request.Input))
		d.UseNumber()
		d.DisallowUnknownFields()
		if e := d.Decode(v); e != nil {
			return fmt.Errorf("input JSON: %w", e)
		}
		if e := d.Decode(new(any)); e != io.EOF {
			return errors.New("input must contain exactly one JSON object")
		}
		return nil
	}
	var result any
	switch request.Command {
	case "create":
		var r memory.Record
		if e = decode(&r); e == nil {
			result, e = store.Create(ctx, r)
		}
	case "update":
		var r struct {
			Record       memory.Record `json:"record"`
			ExpectedHash string        `json:"expected_hash"`
		}
		if e = decode(&r); e == nil {
			result, e = store.Update(ctx, r.Record, r.ExpectedHash)
		}
	case "get", "delete":
		var r struct {
			ID           string `json:"id"`
			ExpectedHash string `json:"expected_hash,omitempty"`
		}
		if e = decode(&r); e == nil {
			if request.Command == "get" {
				result, e = store.Get(ctx, r.ID)
			} else {
				result, e = store.Delete(ctx, r.ID, r.ExpectedHash)
			}
		}
	case "patch":
		var r struct {
			ID           string         `json:"id"`
			ExpectedHash string         `json:"expected_hash"`
			Changes      map[string]any `json:"changes"`
		}
		if e = decode(&r); e == nil {
			result, e = store.Patch(ctx, r.ID, r.ExpectedHash, r.Changes)
		}
	case "get-many":
		var r struct {
			IDs []string `json:"ids"`
		}
		if e = decode(&r); e == nil {
			result, e = store.GetMany(ctx, r.IDs)
		}
	case "query":
		var r memory.Query
		if e = decode(&r); e == nil {
			result, e = store.Query(ctx, r)
		}
	case "search":
		var r memory.Recall
		if e = decode(&r); e == nil {
			result, e = store.Search(ctx, r)
		}
	case "search-many", "embed":
		var r memory.SearchBatch
		if e = decode(&r); e == nil {
			result, e = store.SearchMany(ctx, r)
		}
	case "taxonomies":
		result, e = store.Taxonomies(ctx)
	case "entries":
		var r struct {
			Name   string `json:"name"`
			Search string `json:"search,omitempty"`
			memory.Page
		}
		if e = decode(&r); e == nil {
			result, e = store.Entries(ctx, r.Name, r.Search, r.Page)
		}
	case "links", "traverse":
		var r struct {
			ID string `json:"id"`
			memory.GraphOptions
		}
		if e = decode(&r); e == nil {
			if request.Command == "links" {
				result, e = store.Links(ctx, r.ID, r.GraphOptions)
			} else {
				result, e = store.Traverse(ctx, r.ID, r.GraphOptions)
			}
		}
	case "sync":
		result, e = store.Sync(ctx, false)
	case "check":
		result, e = store.Sync(ctx, true)
	case "rebuild":
		result, e = store.Rebuild(ctx)
	case "stats":
		result, e = store.Stats(ctx)
	default:
		e = errors.New("unknown memory command")
	}
	if e != nil {
		return failure(e)
	}
	if e = json.NewEncoder(os.Stdout).Encode(result); e != nil {
		return failure(e)
	}
	return 0
}
func failure(e error) int {
	code := "error"
	status := 1
	if errors.Is(e, memory.ErrNotFound) {
		code = "not_found"
		status = 3
	}
	if errors.Is(e, memory.ErrConflict) {
		code = "conflict"
		status = 4
	}
	output := map[string]any{"error": code, "message": e.Error()}
	var collection *memory.CollectionError
	if errors.As(e, &collection) {
		output["diagnostics"] = collection.Diagnostics
	}
	_ = json.NewEncoder(os.Stderr).Encode(output)
	return status
}
