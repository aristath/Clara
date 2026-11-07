package domains

import j "github.com/aristath/go-storage/jsonvalue"

// A nil reply asks for the tool's contract before dispatch. A concrete reply
// only needs terminal projection when it actually started a workflow.
func rawWorkflowResultMode(name string, reply *j.Object) string {
	if reply != nil && stringValue(objectValue(objectValue(reply.Get("result")).Get("data")).Get("workflow_id")) == "" {
		return ""
	}
	switch name {
	case "consult_magi", "spawn_clara_agent":
		return "text"
	case "foreach", "repeat":
		return "result"
	}
	return ""
}

func rawWorkflowResult(mode string, result *j.Object) *j.Object {
	if mode == "text" {
		if result.Get("ok") != true {
			return j.New("error", result.Get("text"))
		}
		return j.New("result", result.Get("text"))
	}
	return j.New("result", result)
}
