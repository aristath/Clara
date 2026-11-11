package domains

import (
	"context"
	"errors"
	"fmt"
	"log"
	"path/filepath"

	chatcontext "github.com/aristath/go-chat-context"
	conversations "github.com/aristath/go-conversations"
	instructions "github.com/aristath/go-instructions"
	response "github.com/aristath/go-llm-response"
	j "github.com/aristath/go-storage/jsonvalue"
	workspace "github.com/aristath/go-workspace-files"
)

type chatExecutionContext struct {
	h                                                   *Handler
	ctx                                                 context.Context
	user, session, directory, workspace, agentID        string
	body, settings, classification, route, agent, skill *j.Object
	exposure                                            *chatExposure
	modelWindow                                         any
	temperature                                         any
	frame, workingState, assembled                      *j.Object
	initialOmissions                                    float64
}

func (h *Handler) chatInstruction(op, id string) (*j.Object, error) {
	q := instructions.Request{Op: op, ID: id, CoreRoot: filepath.Join(h.appRoot, "data"), OverlayRoot: h.root}
	var reply *j.Object
	if op == "resolve-agent" {
		reply = h.agentApplication(q)
	} else {
		reply = wireObject(h.instructions.Call(q))
	}
	if reply.Has("error") {
		return nil, errors.New(stringValue(reply.Get("error")))
	}
	return reply, nil
}

// Context preparation composes existing owners; it opens no second store or MCP
// pool. The caller supplies a stable lease identity across transport recovery.
func (h *Handler) prepareChatContext(ctx context.Context, user string, body *j.Object, lease string) (result *chatExecutionContext, err error) {
	if err = h.restoreObservations(ctx); err != nil {
		return nil, err
	}
	if _, err = h.sourceRoot(nil); err != nil {
		return nil, err
	}
	loaded := h.setting(user, "load", nil)
	if loaded.Has("error") {
		return nil, errors.New(stringValue(loaded.Get("error")))
	}
	expanded := workspace.Expand(j.New("op", "expandSettings", "value", loaded.Get("result"), "root", h.root, "home", filepath.Dir(h.root), "workspace", filepath.Join(h.root, "users", user), "playbooks", filepath.Join(h.root, "playbooks")))
	if expanded.Has("error") {
		return nil, errors.New(stringValue(expanded.Get("error")))
	}
	c := &chatExecutionContext{h: h, ctx: ctx, user: user, session: stringValue(body.Get("sessionId")), directory: filepath.Join(h.root, "users", user, "chats"), body: body, settings: objectValue(expanded.Get("result"))}
	var session *j.Object
	if c.session != "" {
		value, err := h.conversationRead(j.New("directory", c.directory, "sessionId", c.session, "userId", user), "store-session")
		if err != nil {
			return nil, err
		}
		session = objectValue(value)
	}
	meta, _ := j.Decode([]byte(stringValue(session.Get("meta"))))
	metadata := objectValue(meta)
	c.classification = conversations.ContextMetadata(metadata)
	worker, autonomy := objectValue(c.classification.Get("worker")), objectValue(c.classification.Get("autonomy"))
	c.route, err = response.ModelRoute(j.New("settings", c.settings, "kind", "chat", "profile", c.classification.Get("profile"), "brain", metadata.Get("chat_brain"),
		"background", autonomy != nil || c.classification.Get("innerThought") == true || c.classification.Get("privateWorker") == true,
		"worker", worker != nil, "selectedEffort", metadata.Get("reasoning_effort"), "newThought", body.Has("newThoughtMessageId"), "connection", response.SubconsciousConnection(c.settings)))
	if err != nil {
		return nil, err
	}
	c.settings.Merge(objectValue(c.route.Get("overrides")))
	if worker != nil && objectValue(worker.Get("system")).Get("ownerUserId") != user {
		return nil, errors.New("Worker session ownership mismatch")
	}
	c.agentID = stringValue(body.Get("agentId"))
	if body.Get("agentId") == nil {
		c.agentID = stringValue(objectValue(worker.Get("system")).Get("agent"))
	}
	if c.agentID != "" {
		reply, err := h.chatInstruction("resolve-agent", c.agentID)
		if err != nil {
			return nil, err
		}
		c.agent = objectValue(reply.Get("result"))
		if c.agent == nil {
			return nil, fmt.Errorf("Agent '%s' not found", c.agentID)
		}
	}
	skillID := stringValue(body.Get("skillId"))
	explicitSkill := skillID != ""
	if !explicitSkill {
		skillID = chatSlashSkill(values(body.Get("messages")))
	}
	if skillID != "" {
		normalized, err := instructions.SanitizeID(skillID)
		if err != nil {
			return nil, err
		}
		reply, err := h.chatInstruction("load-skill", normalized)
		if err != nil {
			return nil, err
		}
		c.skill = objectValue(reply.Get("result"))
		if c.skill == nil || c.skill.Get("disabled") == true {
			c.skill = nil
			if explicitSkill {
				return nil, fmt.Errorf("Skill '%s' not found", normalized)
			}
		} else {
			c.skill = c.skill.Copy().Merge(j.New("id", normalized))
		}
	}
	c.temperature = response.ModelTemperature(body.Get("temperature"), c.agent.Get("temperature"))
	c.modelWindow, err = response.Metadata(ctx, "metadata-context", j.New("client", response.ModelConnection(c.settings.Get("llmBaseUrl"), c.settings.Get("llmApiKey"), "normal"), "model", c.settings.Get("defaultModel")))
	if err != nil {
		return nil, err
	}
	skills, err := h.chatInstruction("list-skills", "")
	if err != nil {
		return nil, err
	}
	c.workspace = stringValue(objectValue(worker.Get("system")).Get("workspace"))
	if c.workspace == "" {
		c.workspace = stringValue(c.settings.Get("workspace"))
	}
	if c.workspace == "" {
		c.workspace = filepath.Join(h.root, "users", user)
	}
	scope := j.New("profile", c.classification.Get("profile"), "settings", c.settings)
	toolContext := j.New("profile", scope.Get("profile"), "reasoningLevels", c.route.Get("reasoningLevels"), "agentRunner", true)
	if c.session != "" {
		scope.Set("sessionId", c.session)
		toolContext.Set("sessionId", c.session)
	}
	if len(values(skills.Get("result"))) > 0 {
		toolContext.Set("skills", skills.Get("result"))
	}
	for _, pair := range [][2]string{{"jobId", "parentJobId"}, {"iteration", "parentIteration"}} {
		if value := objectValue(worker.Get("system")).Get(pair[0]); value != nil {
			toolContext.Set(pair[1], value)
		}
	}
	c.exposure = &chatExposure{h: h, ctx: ctx, user: user, lease: lease, settings: c.settings, scope: scope, toolContext: toolContext}
	defer func() {
		if err != nil {
			if cleanup := c.exposure.close(); cleanup != nil {
				log.Printf("MCP context lease release deferred: %v", cleanup)
			}
		}
	}()
	if _, err = h.chatMCP(ctx, user, "acquire", j.New("id", lease, "configs", c.settings.Get("mcpServers"))); err != nil {
		return nil, err
	}
	if err = c.refresh(0, body.Has("newThoughtMessageId")); err != nil {
		return nil, err
	}
	tools, err := c.exposure.definitions("visible")
	if err != nil {
		return nil, err
	}
	entries := []any{}
	for _, message := range values(body.Get("messages")) {
		entries = append(entries, j.New("message", message))
	}
	c.assembled, err = h.assembleChatContext(ctx, user, j.New("directory", c.directory, "sessionId", body.Get("sessionId"), "entries", entries, "frame", c.frame,
		"settings", c.settings, "modelContextWindow", c.modelWindow, "maxTokens", body.Get("maxTokens"), "tools", tools, "retrieveMemories", body.Get("retrieveMemories")).Merge(chatThoughtInput(body)))
	if err != nil {
		return nil, err
	}
	c.initialOmissions = contextNumber(c.assembled.Get("omittedMessages"))
	c.frame = objectValue(c.assembled.Get("frame"))
	return c, nil
}

func chatThoughtInput(body *j.Object) *j.Object {
	input := j.New()
	if body.Has("newThoughtMessageId") {
		input.Set("newThoughtMessageId", body.Get("newThoughtMessageId"))
	}
	return input
}

func (c *chatExecutionContext) refresh(omitted float64, newThought bool) error {
	working, err := c.h.contextWorkingMemory(c.user, j.New("directory", c.directory, "sessionId", c.session, "scope", c.exposure.scope, "maxBytes", chatcontext.ResultContextBudget(chatcontext.PlanningWindow(c.settings.Get("contextSize"), c.modelWindow)), "state", c.workingState))
	if err != nil {
		return err
	}
	state := objectValue(working)
	c.workingState = objectValue(state.Get("state"))
	visible, err := c.exposure.definitions("visible")
	if err != nil {
		return err
	}
	available, err := c.exposure.definitions("catalog")
	if err != nil {
		return err
	}
	frame, err := c.h.systemContext(c.ctx, c.user, j.New("kind", "chat", "directory", c.directory, "sessionId", c.session, "settings", c.settings, "workspace", c.workspace,
		"newThought", newThought, "followUp", newThought && c.body.Get("followUp") == true, "agent", c.agent, "forcedSkill", c.skill,
		"additionalSystemPrompt", objectValue(objectValue(c.classification.Get("worker")).Get("system")).Get("systemPrompt"), "workingMemory", state.Get("value"),
		"omittedMessages", c.initialOmissions+omitted, "permissionScope", c.exposure.scope, "visibleTools", toolDefinitionNames(visible), "availableTools", toolDefinitionNames(available), "discoveryToolNames", []any{"tools_list"}, "mcpHandles", c.exposure.handles, "mcpGuides", c.exposure.contextGuides(visible), "toolSchemas", visible, "reasoningEffort", c.route.Get("effectiveReasoningEffort")))
	if err == nil {
		frame.Set("tokenRequest", j.New("model", c.settings.Get("defaultModel"), "reasoningEffort", c.route.Get("effectiveReasoningEffort"), "newThought", newThought))
		c.frame = frame
	}
	return err
}
