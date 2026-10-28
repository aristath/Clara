package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"sync"

	"github.com/aristath/go-epicure"
)

type message struct {
	ID        int64           `json:"id"`
	Cancel    *int64          `json:"cancel,omitempty"`
	Operation string          `json:"operation"`
	Args      json.RawMessage `json:"args"`
}
type response struct {
	ID     int64          `json:"id"`
	Result epicure.Object `json:"result,omitempty"`
	Error  string         `json:"error,omitempty"`
}

// One local child keeps immutable models loaded. Every input line is a request
// or cancellation; responses carry the request ID and may arrive out of order.
func run(configPath string, input io.Reader, output io.Writer) error {
	config, err := epicure.LoadConfig(configPath)
	if err != nil {
		return err
	}
	engine, err := epicure.Open(config)
	if err != nil {
		return err
	}
	var active sync.Mutex
	var writes sync.Mutex
	var work sync.WaitGroup
	send := func(reply response) error {
		data, err := json.Marshal(reply)
		if err != nil || int64(len(data))+1 > config.Limits.MaxResponseBytes {
			reply = response{ID: reply.ID, Error: "cooking response exceeds configured byte safeguard"}
			if err != nil {
				reply.Error = err.Error()
			}
			data, _ = json.Marshal(reply)
		}
		writes.Lock()
		defer writes.Unlock()
		_, err = output.Write(append(data, '\n'))
		return err
	}
	cancellations := map[int64]context.CancelFunc{}
	defer func() {
		active.Lock()
		for _, cancel := range cancellations {
			cancel()
		}
		active.Unlock()
		work.Wait()
	}()
	scanner := bufio.NewScanner(input)
	scanner.Buffer(make([]byte, 64<<10), int(config.Limits.MaxRequestBytes)+1)
	for scanner.Scan() {
		line := scanner.Bytes()
		if int64(len(line)) > config.Limits.MaxRequestBytes {
			return fmt.Errorf("cooking request exceeds configured byte safeguard")
		}
		var request message
		decoder := json.NewDecoder(bytes.NewReader(line))
		decoder.DisallowUnknownFields()
		if err = decoder.Decode(&request); err != nil {
			return fmt.Errorf("decode cooking request: %w", err)
		}
		if err = decoder.Decode(new(any)); err != io.EOF {
			return fmt.Errorf("expected one request per line")
		}
		if request.Cancel != nil {
			active.Lock()
			if cancel := cancellations[*request.Cancel]; cancel != nil {
				cancel()
			}
			active.Unlock()
			continue
		}
		var args epicure.Arguments
		if len(request.Args) == 0 {
			request.Args = json.RawMessage(`{}`)
		}
		arguments := json.NewDecoder(bytes.NewReader(request.Args))
		arguments.DisallowUnknownFields()
		if err := arguments.Decode(&args); err != nil {
			if err = send(response{ID: request.ID, Error: "decode cooking arguments: " + err.Error()}); err != nil {
				return err
			}
			continue
		}
		ctx, cancel := context.WithCancel(context.Background())
		active.Lock()
		if _, exists := cancellations[request.ID]; exists {
			active.Unlock()
			cancel()
			return fmt.Errorf("duplicate request ID %d", request.ID)
		}
		if len(cancellations) >= config.Limits.MaxConcurrentQueries {
			active.Unlock()
			cancel()
			if err := send(response{ID: request.ID, Error: "cooking engine is busy (maxConcurrentQueries reached)"}); err != nil {
				return err
			}
			continue
		}
		cancellations[request.ID] = cancel
		active.Unlock()
		work.Add(1)
		go func(request message) {
			defer work.Done()
			defer cancel()
			result, queryErr := engine.Query(ctx, epicure.Request{Operation: request.Operation, Args: args})
			reply := response{ID: request.ID, Result: result}
			if queryErr != nil {
				reply.Result = nil
				reply.Error = queryErr.Error()
			}
			if err := send(reply); err != nil {
				fmt.Fprintln(os.Stderr, err)
			}
			active.Lock()
			delete(cancellations, request.ID)
			active.Unlock()
		}(request)
	}
	if err = scanner.Err(); err != nil {
		return fmt.Errorf("read cooking request: %w", err)
	}
	// EOF means the owner is done sending requests, not that submitted work is cancelled.
	work.Wait()
	return nil
}
func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: epicure CONFIG.json")
		os.Exit(1)
	}
	if err := run(os.Args[1], os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
