package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestInputClosureStopsTheOwnedServerProcess(t *testing.T) {
	for _, failed := range []bool{false, true} {
		t.Run(map[bool]string{false: "EOF", true: "read error"}[failed], func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			input, writer := io.Pipe()
			output, receiver := io.Pipe()
			defer writer.Close()
			defer output.Close()
			go func() { <-ctx.Done(); _ = writer.CloseWithError(ctx.Err()) }()
			done := make(chan error, 1)
			go func() { err := run(ctx, input, receiver); _ = receiver.Close(); done <- err }()
			encoder := json.NewEncoder(writer)
			decoder := json.NewDecoder(bufio.NewReader(output))
			request := func(id int, body map[string]any) json.RawMessage {
				t.Helper()
				if err := encoder.Encode(map[string]any{"id": id, "request": body}); err != nil {
					t.Fatal(err)
				}
				var reply struct {
					ID    int `json:"id"`
					Reply struct {
						Value struct {
							Value json.RawMessage `json:"value"`
							Error string          `json:"error"`
						} `json:"value"`
					} `json:"reply"`
				}
				if err := decoder.Decode(&reply); err != nil {
					t.Fatal(err)
				}
				if reply.ID != id || reply.Reply.Value.Error != "" {
					t.Fatalf("Unexpected reply: %+v", reply)
				}
				return reply.Reply.Value.Value
			}
			node, err := exec.LookPath("node")
			if err != nil {
				t.Fatal(err)
			}
			fixture, err := filepath.Abs("../../testdata/server.mjs")
			if err != nil {
				t.Fatal(err)
			}
			root := t.TempDir()
			ownerFile := filepath.Join(root, "owner.json")
			request(1, map[string]any{"op": "acquire", "id": "lease", "configs": []any{map[string]any{"name": "fixture", "command": node, "args": []string{fixture, filepath.Join(root, "calls.jsonl"), "--owner=" + ownerFile}}}})
			var snapshot struct {
				Handles []json.RawMessage `json:"handles"`
			}
			if err := json.Unmarshal(request(2, map[string]any{"op": "initial", "id": "lease"}), &snapshot); err != nil || len(snapshot.Handles) != 1 {
				t.Fatal("Fixture server did not connect", err)
			}
			data, err := os.ReadFile(ownerFile)
			if err != nil {
				t.Fatal(err)
			}
			var processes struct {
				Child int `json:"child"`
			}
			if err = json.Unmarshal(data, &processes); err != nil || processes.Child <= 1 {
				t.Fatal("Child identity missing", err)
			}
			if failed {
				_ = writer.CloseWithError(errors.New("fixture read error"))
			} else {
				_ = writer.Close()
			}
			select {
			case err := <-done:
				if !failed && err != nil || failed && (err == nil || err.Error() != "fixture read error") {
					t.Fatal(err)
				}
			case <-ctx.Done():
				t.Fatal("Owner did not stop after EOF")
			}
			if err = syscall.Kill(processes.Child, 0); !errors.Is(err, syscall.ESRCH) {
				t.Fatal("MCP subprocess survived its owner's input closing", err)
			}
		})
	}
}
