package javascript

import (
	"context"
	"encoding/json"
	"os"
	"reflect"
	"sync"
	"testing"

	"github.com/aristath/go-storage/jsonvalue"
)

func TestActualOrchestratorPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/orchestrator-node.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Predecessor string
		Cases       []struct {
			Name, Source, Output string
			Files, Inputs, Cache map[string]string
			Logs                 []string
			Error                *string
			ToolReply            json.RawMessage
			ToolCalls            []struct {
				Name string
				Args json.RawMessage
			}
		}
	}
	if err = json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	if fixture.Predecessor != "0f30d6c1c16c2bb7eb8f4d83d64691bff7548547" || len(fixture.Cases) != 19 {
		t.Fatal("unexpected predecessor fixture")
	}
	for _, test := range fixture.Cases {
		t.Run(test.Name, func(t *testing.T) {
			options := script(t, test.Source, test.Files)
			options.Playbook = jsonvalue.New("id", "probe", "dir", options.CWD, "cwd", options.CWD, "runId", "probe-run")
			for key, value := range test.Inputs {
				options.Env[key] = value
			}
			logs := []string{}
			options.Output = func(stream, text string) {
				if stream == "console" {
					logs = append(logs, text)
				}
			}
			var lock sync.Mutex
			output := ""
			var toolCalls []Arguments
			options.Callback = func(ctx context.Context, call Call) (any, error) {
				if saved, ok := test.Cache[call.ID]; ok {
					lock.Lock()
					output = saved
					lock.Unlock()
					return saved, nil
				}
				args, err := call.Prepare(ctx)
				if err != nil {
					return nil, err
				}
				if call.Method == "toolResult" {
					lock.Lock()
					toolCalls = append(toolCalls, args)
					lock.Unlock()
					return jsonvalue.Decode(test.ToolReply)
				}
				if call.Method != "finish" {
					t.Errorf("unexpected helper %s", call.Method)
					return nil, nil
				}
				envelope := jsonvalue.New("type", "playbook-result")
				missing := len(args.Args) == 0
				for _, path := range args.Missing {
					if len(path) == 1 && path[0] == float64(0) {
						missing = true
					}
				}
				if !missing {
					envelope.Set("result", args.Args[0])
				}
				value := string(jsonvalue.Encode(envelope))
				lock.Lock()
				output = value
				lock.Unlock()
				return nil, nil
			}
			err := Run(context.Background(), options)
			if test.Error == nil && err != nil {
				t.Fatal(err)
			}
			if test.Error != nil && (err == nil || err.Error() != *test.Error) {
				t.Fatalf("error %v, want %q", err, *test.Error)
			}
			if output != test.Output || !reflect.DeepEqual(logs, test.Logs) {
				t.Fatalf("output %q logs %q, want %q %q", output, logs, test.Output, test.Logs)
			}
			if len(toolCalls) != len(test.ToolCalls) {
				t.Fatal("tool call count", len(toolCalls), len(test.ToolCalls))
			}
			for i, call := range toolCalls {
				expected, err := jsonvalue.Decode(test.ToolCalls[i].Args)
				if err != nil {
					t.Fatal(err)
				}
				if call.Args[0] != test.ToolCalls[i].Name || string(jsonvalue.Encode(call.Args[1])) != string(jsonvalue.Encode(expected)) {
					t.Fatal("tool arguments differ", call.Args, test.ToolCalls[i])
				}
			}
		})
	}
}
