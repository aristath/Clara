package conversations

import "fmt"

// Run is the synchronous request boundary used by Clara's existing synchronous
// storage interfaces. No format conversion or new storage artifacts are needed.
func Run(request *Object) (any, error) {
	switch str(request.Get("op")) {
	case "workflow":
		return workflowRequest(request), nil
	case "autonomy":
		return autonomy(request), nil
	case "job":
		return runJobRequest(request)
	case "context-sources":
		values := []any{}
		for _, v := range arr(request.Get("messages")) {
			values = append(values, MessageContextSource(request.Get("version"), obj(v)))
		}
		return values, nil
	case "job-parse":
		return parseJob(request.Get("value"))
	case "job-status":
		return jobResultStatus(obj(request.Get("result")), truth(request.Get("cancelRequested"))), nil
	case "parse":
		return Parse(str(request.Get("text")))
	case "serialize":
		return Serialize(obj(request.Get("chat")))
	case "metadata":
		return ParseMetadata(str(request.Get("text")))
	case "blocks":
		return Blocks(str(request.Get("text")))
	case "selected":
		return Selected(str(request.Get("text")), num(request.Get("id")))
	case "parse-action":
		return ParseAction(obj(request.Get("info")), str(request.Get("body")))
	case "serialize-action":
		return SerializeAction(str(request.Get("id")), obj(request.Get("action")))
	case "search-text":
		return SearchableText(obj(request.Get("content")), truth(request.Get("includeArchived")), str(request.Get("role"))), nil
	case "search":
		return Search(arr(request.Get("chats")), str(request.Get("query")), obj(request.Get("options"))), nil
	case "search-has-words":
		return wordsPattern.MatchString(lower(str(request.Get("query")))), nil
	case "raw":
		return Raw(str(request.Get("directory")), str(request.Get("id")))
	case "file-page":
		return FilePage(str(request.Get("text")), num(request.Get("offset")), num(request.Get("maximum")), num(request.Get("budget")))
	case "file-search":
		return FileSearch(str(request.Get("text")), str(request.Get("query")), int(num(request.Get("limit")))), nil
	default:
		return runStore(request)
	}
}
func Request(input []byte) (output []byte) {
	defer func() {
		if r := recover(); r != nil {
			output = Encode(New("error", fmt.Sprint(r)))
		}
	}()
	value, e := Decode(input)
	if e != nil {
		return Encode(New("error", e.Error()))
	}
	if obj(value) == nil {
		return Encode(New("error", "Expected conversation request"))
	}
	result, e := Run(obj(value))
	if e != nil {
		return Encode(New("error", e.Error()))
	}
	return Encode(New("value", result))
}
