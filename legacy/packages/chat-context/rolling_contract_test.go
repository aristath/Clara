package chatcontext

import (
	"fmt"
	"math"
	"strings"
	"testing"
)

func TestRollingKeepsWholeVisionExchangeProtectedInputsAndLargeArchiveTail(t *testing.T) {
	vision := New("role", "user", "content", []any{New("type", "text", "text", "Tool image observation (not a new user instruction): preview"), New("type", "image_url", "image_url", New("url", "data:image/png;base64,bytes"))})
	messages := []any{New("role", "system", "content", "Instructions"), New("role", "assistant", "content", nil, "tool_calls", []any{New("id", "call-1", "type", "function", "function", New("name", "inspect", "arguments", "{}"))}), New("role", "tool", "tool_call_id", "call-1", "content", strings.Repeat("word ", 1000)), vision, New("role", "user", "content", "Latest instruction")}
	before := js(messages)
	selected, err := Rolling(messages, New("tokenLimit", 1000))
	if err != nil || js(selected.Get("indices")) != "[0,4]" || number(selected.Get("omittedMessages")) != 3 || js(messages) != before {
		t.Fatal("vision/tool exchange split or archive changed", js(selected), err)
	}
	messages = []any{New("role", "user", "content", strings.Repeat("Older word ", 1000)), New("role", "user", "content", "A correction"), New("role", "assistant", "content", "The accepted job has already completed"), New("role", "user", "content", "Latest")}
	selected, err = Rolling(messages, New("tokenLimit", 1000, "protectedIndices", []any{float64(1), float64(2)}))
	if err != nil || js(selected.Get("indices")) != "[1,2,3]" {
		t.Fatal("delivered steering or accepted checkpoint evicted", js(selected), err)
	}
	examples := "Example: `<think>literal</think>`\n```js\nconst tag = '<think>';\n```\n<think>Actual reasoning</think>Visible reply<THINK>unfinished"
	messages = []any{New("role", "assistant", "content", examples), New("role", "user", "content", "Next")}
	selected, err = Rolling(messages, New("tokenLimit", 4000))
	wire := js(selected.Get("messages"))
	if err != nil || !strings.Contains(wire, "`<think>literal</think>`") || !strings.Contains(wire, "const tag = '<think>'") || strings.Contains(wire, "Actual reasoning") || strings.Contains(wire, "unfinished") || object(messages[0]).Get("content") != examples {
		t.Fatal("reasoning cleanup consumed literal code or changed archive", wire, err)
	}
	messages = []any{}
	for index := range 5000 {
		role := "user"
		if index%2 != 0 {
			role = "assistant"
		}
		messages = append(messages, New("role", role, "content", fmt.Sprint("Historical exchange ", index, ": ", strings.Repeat("word ", 30))))
	}
	messages = append(messages, New("role", "assistant", "content", "<think>Only deliberation</think>"), New("role", "user", "content", "Current request"))
	selected, err = Rolling(messages, New("tokenLimit", 1000))
	indices := array(selected.Get("indices"))
	if err != nil || len(indices) == 0 || number(indices[len(indices)-1]) != 5001 || number(selected.Get("omittedMessages")) <= 4900 || number(selected.Get("safetyTokens")) >= 1000 {
		t.Fatal("large archive lost bounded recent tail", js(selected), err)
	}
	for _, index := range indices {
		if number(index) == 5000 {
			t.Fatal("blank reasoning-only row replayed")
		}
	}
	for _, options := range []*Object{New("tokenLimit", math.NaN()), New("tokenLimit", 1000, "tools", []any{New("type", "function", "function", New("name", "large", "description", strings.Repeat("word ", 1000), "parameters", New("type", "object")))})} {
		if _, err := Rolling([]any{New("role", "user", "content", "Latest")}, options); err == nil {
			t.Fatal("invalid budget or essential schema overflow accepted")
		}
	}
	messages = []any{New("role", "system", "content", "SOUL"), New("role", "assistant", "content", strings.Repeat("Old words ", 100)), New("role", "system", "name", "clara_runtime", "content", strings.Repeat("Old observation ", 500)), New("role", "user", "content", "Current question"), New("role", "system", "name", "clara_control", "content", "Resume own thoughts")}
	selected, err = Rolling(messages, New("tokenLimit", 300))
	if err != nil || js(selected.Get("indices")) != "[0,3,4]" || number(selected.Get("safetyTokens")) >= 300 {
		t.Fatal("historical observation escaped source budget or current control lost", js(selected), err)
	}
}
