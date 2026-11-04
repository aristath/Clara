package main

import (
	"context"
	"encoding/json"
	"io"
	"sync"

	media "github.com/aristath/go-media"
	process "github.com/aristath/go-process-runtime"
)

func runProcessing(parent context.Context, input io.Reader, output io.Writer) error {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	if closer, ok := input.(io.Closer); ok {
		go func() { <-ctx.Done(); closer.Close() }()
	}
	decoder := json.NewDecoder(input)
	var q media.Record
	if err := decoder.Decode(&q); err != nil {
		return err
	}
	controls := make(chan process.Control)
	go func() {
		defer cancel()
		for {
			var control process.Control
			if decoder.Decode(&control) != nil || control.Type == "cancel" {
				return
			}
			select {
			case controls <- control:
			case <-ctx.Done():
				return
			}
		}
	}()
	var writing sync.Mutex
	encoder := json.NewEncoder(output)
	emit := func(event process.Event) bool {
		writing.Lock()
		defer writing.Unlock()
		if encoder.Encode(event) != nil {
			cancel()
			return false
		}
		return true
	}
	value, err := media.NewEngine().Process(ctx, q, controls, emit)
	writing.Lock()
	defer writing.Unlock()
	return encoder.Encode(map[string]any{"type": "result", "result": json.RawMessage(media.Reply(value, err))})
}
