package response

import (
	"strings"
	"testing"
)

func TestProtocolAcrossAllChunkBoundaries(t *testing.T) {
	call := `<tool_call><function=presence_write>{"text":"a state"}</function></tool_call>`
	runtime := "<clara_runtime>" + call + "</clara_runtime>"
	for _, block := range []string{runtime, `<clara_runtime attr="value">` + runtime + "</clara_runtime>", runtime[:len(runtime)-8]} {
		for size := 1; size < len(runtime); size++ {
			guard := Protocol{lineStart: true}
			var out strings.Builder
			for at := 0; at < len(block); at += size {
				out.WriteString(guard.Push(block[at:min(len(block), at+size)], false))
			}
			out.WriteString(guard.Push("", true))
			if out.Len() != 0 {
				t.Fatalf("size=%d output=%q", size, out.String())
			}
		}
	}
	for _, wrapper := range []string{"`", `"`, "'", "```xml\n", "~~~xml\n", "> "} {
		end := wrapper
		if strings.HasPrefix(wrapper, "```") || strings.HasPrefix(wrapper, "~~~") {
			end = "\n" + wrapper[:3]
		} else if wrapper == "> " {
			end = ""
		}
		for _, body := range []string{call, runtime} {
			if wrapper == `"` {
				body = strings.ReplaceAll(body, `"`, `\"`)
			}
			value := wrapper + body + end
			guard := Protocol{lineStart: true}
			output := ""
			for _, ch := range value {
				output += guard.Push(string(ch), false)
			}
			output += guard.Push("", true)
			if output != value || len(XML(ExecutableProtocol(value))) != 0 {
				t.Fatalf("literal %q: output=%q executable=%q", wrapper, output, ExecutableProtocol(value))
			}
		}
	}
	value := `<think>"An unfinished quote ` + runtime + "</think>" + runtime + "Visible."
	guard := Protocol{lineStart: true}
	if got := guard.Push(value, true); got != `<think>"An unfinished quote `+runtime+"</think>Visible." {
		t.Fatal(got)
	}
	value = "<think>" + call + "</think>\n`" + call + "`\n" + runtime + "\n" + call
	if len(XML(ExecutableProtocol(value))) != 1 {
		t.Fatal(ExecutableProtocol(value))
	}
	embedded := `<tool_call><function=presence_write>{"text":"` + call + " " + call + `"}</function></tool_call>`
	for _, body := range []string{embedded, "<clara_runtime>" + embedded + "</clara_runtime>"} {
		value := `"` + body + `"`
		guard := Protocol{lineStart: true}
		output := ""
		for _, ch := range value {
			output += guard.Push(string(ch), false)
		}
		if output+guard.Push("", true) != value || len(XML(ExecutableProtocol(value))) != 0 || len(XML(ExecutableProtocol(value+"\n"+call))) != 1 {
			t.Fatal(value)
		}
	}
}
