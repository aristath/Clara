package shortcodes

import (
	"errors"
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"sync"
	"syscall"
)

// Run executes domain requests. Application adapters supply live authorization
// and dispatch tools; this package only interprets their authorized snapshots.
func Run(q *Object) *Object {
	var value any
	var err error
	published := false
	args := array(q.Get("args"))
	arg := func(i int) any {
		if i < len(args) {
			return args[i]
		}
		return nil
	}
	op := text(q.Get("op"))
	s := Store{Directory: text(q.Get("directory"))}
	switch op {
	case "recipe-name":
		value, err = RecipeName(text(arg(0)))
	case "validate-recipe":
		value, err = ValidateRecipe(text(arg(0)), arg(1))
	case "property-accepts":
		value = PropertyAccepts(object(arg(0)), arg(1))
	case "resolve-properties":
		value = ResolveProperties(object(arg(0)), object(arg(1)))
	case "resolve-arguments":
		value = ResolveArguments(object(arg(0)), object(arg(1)), text(arg(2)))
	case "target-invocation":
		value = TargetInvocation(object(arg(0)), object(arg(1)), text(arg(2)))
	case "validate-target":
		err = ValidateTarget(object(arg(0)), array(arg(1)), truth(arg(2)), object(arg(3)))
	case "correction-name":
		value = InlineActionToolName(text(arg(0)))
	case "correction-plan":
		value = CorrectionPlan(object(arg(0)), text(arg(1)))
	case "action-needs-result":
		value = ActionNeedsResult(text(arg(0)), truth(arg(1)))
	case "continue-after-result":
		value = ContinueAfterResult(text(arg(0)), truth(arg(1)))
	case "strip-observations":
		value = WithoutRuntimeObservations(text(arg(0)))
	case "plan-action":
		value = PlanAction(object(arg(0)), object(arg(1)), arg(2), arg(3))
	case "complete-action":
		value = CompleteAction(object(arg(0)), text(arg(1)), text(arg(2)), truth(arg(3)))
	case "install":
		err = Install(s.Directory, text(q.Get("bundled")), text(arg(0)), text(arg(1)))
	case "read":
		value, err = s.Read(text(arg(0)))
	case "list":
		value = s.List()
	case "history":
		value, err = s.History(text(arg(0)))
	case "historical":
		value, err = s.Historical(text(arg(0)), text(arg(1)))
	case "prepare-save", "prepare-delete":
		var expected *string
		if q.Has("expected") {
			v := text(q.Get("expected"))
			expected = &v
		}
		value, err = s.Prepare(text(arg(0)), arg(1), expected, op == "prepare-delete")
	case "publish":
		value, published, err = Publish(object(q.Get("plan")))
	case "parser-step":
		value, err = parserStep(q)
	case "parser-close":
		closeParser(text(q.Get("parser")))
	default:
		err = fmt.Errorf("Unknown shortcode operation %s", op)
	}
	reply := j.New("result", value)
	if published {
		reply.Set("published", true)
	}
	if err != nil {
		reply.Set("error", err.Error())
		var errno syscall.Errno
		if errors.As(err, &errno) {
			reply.Set("errno", -int(errno))
		}
		var path *os.PathError
		var link *os.LinkError
		mutation := op == "publish" || op == "prepare-save" || op == "prepare-delete" || op == "install"
		if published || mutation && (errors.As(err, &path) || errors.As(err, &link) || errors.As(err, &errno)) {
			reply.Set("retryable", true)
		}
		if op == "publish" && err.Error() != "Recipe changed; read it again before editing" {
			reply.Set("retryable", true)
		}
	}
	return reply
}
func Handle(input []byte) (output []byte) {
	var id any
	encode := func(reply *Object) []byte { return j.Encode(j.New("id", id, "reply", j.New("value", reply))) }
	defer func() {
		if panicValue := recover(); panicValue != nil {
			output = encode(j.New("error", fmt.Sprint(panicValue)))
		}
	}()
	envelope, err := j.Decode(input)
	if err != nil {
		return encode(j.New("error", err.Error()))
	}
	id = object(envelope).Get("id")
	q := object(object(envelope).Get("request"))
	restored, err := j.DecodeSpecialNumbers(q, array(q.Get("numbers")))
	if err != nil {
		return encode(j.New("error", err.Error()))
	}
	reply := Run(object(restored))
	safe, numbers := j.EncodeSpecialNumbers(reply)
	object(safe).Set("numbers", numbers)
	return encode(object(safe))
}

type parserSession struct {
	mu       sync.Mutex
	parser   *Parser
	sequence int
	reply    *Object
}

var parsers = struct {
	sync.Mutex
	items map[string]*parserSession
}{items: map[string]*parserSession{}}

func parserStep(q *Object) (*Object, error) {
	id := text(q.Get("parser"))
	number, ok := q.Get("sequence").(float64)
	if id == "" || !ok || !j.SafeInteger(number) || number < 0 {
		return nil, errors.New("Parser identity and sequence are required")
	}
	sequence := int(number)
	parsers.Lock()
	session := parsers.items[id]
	if session == nil {
		if !q.Has("recipes") || sequence > 0 && !q.Has("history") {
			parsers.Unlock()
			return j.New("missing", true), nil
		}
		history := array(q.Get("history"))
		if len(history) != sequence {
			parsers.Unlock()
			return nil, errors.New("Parser replay sequence is incomplete")
		}
		session = &parserSession{}
		parsers.items[id] = session
	}
	parsers.Unlock()
	session.mu.Lock()
	defer session.mu.Unlock()
	if session.parser == nil {
		session.parser = NewParser(array(q.Get("recipes")))
		for _, step := range array(q.Get("history")) {
			if _, err := applyStep(session.parser, object(step)); err != nil {
				return nil, err
			}
			session.sequence++
		}
	}

	if sequence == session.sequence-1 {
		return session.reply, nil
	}
	if sequence != session.sequence {
		return nil, errors.New("Parser steps must remain ordered")
	}
	reply, err := applyStep(session.parser, object(q.Get("step")))
	if err != nil {
		return nil, err
	}
	if context := object(q.Get("execution")); context != nil {
		for _, raw := range array(reply.Get("events")) {
			event := object(raw)
			if event.Get("type") == "invoke" {
				event.Set("plan", PlanAction(object(event.Get("value")), object(context.Get("run")), context.Get("requestIndex"), context.Get("generationAttempt")))
			}
		}
	}
	session.sequence++
	session.reply = reply
	return reply, nil
}
func applyStep(p *Parser, step *Object) (*Object, error) {
	if step.Get("kind") == "finish" {
		return p.Finish(step.Get("normal") != false), nil
	}
	return p.Push(text(step.Get("text")))
}
func closeParser(id string) { parsers.Lock(); delete(parsers.items, id); parsers.Unlock() }
