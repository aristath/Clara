package chatcontext

import (
	"errors"
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"math"
)

func Run(q *Object) *Object {
	args := array(q.Get("args"))
	arg := func(i int) any {
		if i < len(args) {
			return args[i]
		}
		return nil
	}
	var value any
	var err error
	switch text(q.Get("op")) {
	case "image-catalog-values":
		value = ImageCatalogValues(object(arg(0)), truth(arg(1)))
	case "system-context-render", "system-context-project":
		snapshot := arg(0)
		if q.Get("op") == "system-context-project" {
			snapshot = arg(2)
		}
		var frame *SystemContextFrame
		frame, err = NewSystemContextFrame(object(snapshot))
		if err == nil {
			if q.Get("op") == "system-context-project" {
				value, err = frame.Project(array(arg(0)), object(arg(1)))
			} else {
				omitted := number(arg(2))
				if !finite(omitted) {
					omitted = 0
				}
				value = frame.Render(text(arg(1)), omitted, truth(arg(3)))
			}
		}
	case "context-template-load":
		var template *ContextTemplate
		template, err = LoadContextTemplate(text(arg(0)), text(arg(1)), text(arg(2)))
		if err == nil {
			value = New("text", template.Text, "source", template.Source)
		}
	case "context-template-compile", "context-template-render":
		var template *ContextTemplate
		template, err = CompileContextTemplate(text(arg(0)), object(arg(1)))
		if err == nil && q.Get("op") == "context-template-render" {
			value = template.Render(object(arg(2)), text(arg(3)))
		}
	case "message-projection":
		value = ProjectMessages(object(arg(0)))
	case "estimate":
		value = Estimate(array(arg(0)), array(arg(1)), text(arg(2)))
	case "margin":
		value = Margin(number(arg(0)))
	case "output-limit":
		value = normalizedMaxTokens(arg(0))
	case "reserve":
		value = Reserve(number(arg(0)), arg(1))
	case "window":
		value = Window(arg(0), arg(1))
	case "planning-window":
		value = PlanningWindow(arg(0), arg(1))
	case "breakdown":
		value = Breakdown(array(arg(0)), array(arg(1)))
	case "assert-budget":
		err = AssertBudget(array(arg(0)), array(arg(1)), number(arg(2)), number(arg(3)))
	case "context-size-error":
		value = ContextSizeError(text(arg(0)))
	case "rolling":
		value, err = Rolling(array(arg(0)), object(arg(1)))
	case "recollection":
		value = Recollection(arg(0), object(arg(1)))
	case "archived":
		value = archived(object(arg(0)))
	case "native-reasoning":
		value = NativeReasoning(object(arg(0)))
	case "project-reference":
		value = ProjectReference(object(arg(0)), object(arg(1)))
	case "source-observation":
		value = SourceObservation(object(arg(0)), text(arg(1)), arg(2))
	case "compact-source":
		value = CompactSource(object(arg(0)))
	case "fingerprint":
		value = Fingerprint(object(arg(0)))
	case "recall-text":
		value = RecallText(object(arg(0)))
	case "recall-source":
		value = RecallSource(object(arg(0)))

	case "compact-segments":
		value = CompactSegments(object(arg(0)), truth(arg(1)))
	case "compact-segments-batch":
		values := []any{}
		for _, v := range array(arg(0)) {
			values = append(values, CompactSegments(object(v), false))
		}
		value = values
	case "clean-compact":
		value = CleanCompactOutput(text(arg(0)))
	case "compactable":
		value = number(arg(0)) >= compactWordThreshold
	case "compact-word-threshold":
		value = compactWordThreshold
	case "compact-finish":
		value = FinishCompaction(object(arg(0)), object(arg(1)), number(arg(2)), array(arg(3)), array(arg(4)))
	case "compact-read":
		value = ReadCompactRecord(object(arg(0)), object(arg(1)), arg(2))
	case "compact-views":
		value = CompactViews(array(arg(0)), array(arg(1)), array(arg(2)), number(arg(3)), arg(4))
	case "oversized-calls":
		value = OversizedCalls(array(arg(0)), number(arg(1)))
	case "preview-text":
		value = previewText(text(arg(0)), number(arg(1)))
	case "bounded-result":
		value = BoundedResult(text(arg(0)), arg(1), number(arg(2)))
	case "project-tool-result":
		value = ProjectToolResult(object(arg(0)), text(arg(1)), number(arg(2)))
	case "result-context-budget":
		value = ResultContextBudget(number(arg(0)))
	case "bound-tools":
		value = BoundTools(array(arg(0)), object(arg(1)), number(arg(2)))
	case "completion-budget":
		input := object(arg(0))
		value = math.Max(1, math.Min(normalizedMaxTokens(input.Get("maxTokens")), CompletionAvailable(input)))
	case "budget-model-request":
		request, input := object(arg(0)), object(arg(1))
		available := CompletionAvailable(input.Copy().Merge(New("messages", request.Get("messages"), "tools", request.Get("tools"))))
		if available < 1 {
			err = errors.New("Model context budget exceeded: the request leaves no room for a response")
		} else {
			value = math.Min(normalizedMaxTokens(input.Get("maxTokens")), available)
		}
	default:
		err = fmt.Errorf("Unknown chat context operation %s", text(q.Get("op")))
	}
	reply := New("result", value)
	if err != nil {
		reply.Set("error", err.Error())
	}
	return reply
}

func Handle(input []byte) (output []byte) {
	var id any
	encode := func(reply *Object) []byte {
		safe, numbers := j.EncodeSpecialNumbers(reply)
		object(safe).Set("numbers", numbers)
		return j.Encode(New("id", id, "reply", New("value", safe)))
	}
	defer func() {
		if failure := recover(); failure != nil {
			output = encode(New("error", fmt.Sprint(failure)))
		}
	}()
	v, err := j.Decode(input)
	if err != nil {
		return encode(New("error", err.Error()))
	}
	envelope := object(v)
	id = envelope.Get("id")
	q := object(envelope.Get("request"))
	restored, err := j.DecodeSpecialNumbers(q, array(q.Get("numbers")))
	if err != nil {
		return encode(New("error", err.Error()))
	}
	return encode(Run(object(restored)))
}
