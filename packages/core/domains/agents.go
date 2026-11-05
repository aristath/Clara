package domains

import (
	"strconv"
	"strings"

	instructions "github.com/aristath/go-instructions"
	j "github.com/aristath/go-storage/jsonvalue"
)

func agentTemperature(agent *j.Object) {
	if value, ok := agent.Get("temperature").(string); ok {
		if number, err := strconv.ParseFloat(value, 64); err == nil {
			agent.Set("temperature", number)
		}
	}
}

func (h *Handler) agentApplication(q instructions.Request) *j.Object {
	reply := wireObject(h.instructions.Call(q))
	if reply.Get("error") != nil || reply.Get("result") == nil {
		return reply
	}
	if q.Op == "list-agents" {
		for _, value := range reply.Get("result").([]any) {
			agentTemperature(value.(*j.Object))
		}
		return reply
	}
	agent := reply.Get("result").(*j.Object)
	agentTemperature(agent)
	var prompt strings.Builder
	prompt.WriteString(stringValue(agent.Get("body")))
	for _, value := range agent.Get("skillBlocks").([]any) {
		block := value.(*j.Object)
		text, err := h.llmString("agents.skill_block", map[string]any{"skill_name": block.Get("name"), "content": block.Get("content")})
		if err != nil {
			return j.New("error", err.Error())
		}
		prompt.WriteString(text)
	}
	agent.Del("body")
	agent.Del("skillBlocks")
	agent.Set("systemPrompt", prompt.String())
	return reply
}
