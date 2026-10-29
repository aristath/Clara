package conversations

import "fmt"

func short(v any, n int) any {
	if s, ok := v.(string); ok {
		b := []byte{}
		for len(s) > 0 && n > 0 {
			r, size := wtfRune(s)
			s = s[size:]
			b = appendRune(b, r)
			n--
		}
		return string(b)
	}
	return nil
}
func JobSummary(args, result *Object) *Object {
	assets := []any{}
	for _, v := range arr(result.Get("attachments")) {
		ref := obj(v)
		if !truth(ref.Get("speech")) && len(assets) < 8 {
			assets = append(assets, sliceUTF16(str(ref.Get("assetId")), 0, 200))
		}
	}
	artifacts := []any{}
	for i, v := range arr(result.Get("artifacts")) {
		if i >= 8 {
			break
		}
		ref := obj(v)
		a := New()
		for _, field := range []string{"id", "path", "url"} {
			limit := 512
			if field == "id" {
				limit = 200
			}
			if s := short(ref.Get(field), limit); s != nil {
				a.Set(field, s)
			}
		}
		artifacts = append(artifacts, a)
	}
	return New("argumentsPreview", sliceUTF16(string(Encode(args)), 0, 160), "outcomePreview", short(result.Get("text"), 256), "ok", fallback(result.Get("ok"), nil), "filename", short(args.Get("filename"), 200), "path", short(args.Get("path"), 512), "assetIds", assets, "artifacts", artifacts)
}
func SerializeAction(id string, action *Object) (string, error) {
	meta := obj(action.Get("meta")).Copy()
	if meta.Get("id") != id {
		return "", fmt.Errorf("Action identity does not match its record")
	}
	payloads := obj(action.Get("payloads")).Copy()
	input, output := obj(payloads.Get("args.json")), obj(payloads.Get("result.json"))
	result := obj(output.Get("value"))
	hasText := isString(result.Get("text"))
	text := ""
	if hasText {
		text = str(result.Get("text"))
		result = result.Copy()
	}
	if truth(meta.Get("owner")) && truth(meta.Get("summary")) {
		args := obj(input.Get("value"))
		if args == nil {
			args = New()
		}
		derived := JobSummary(args, result)
		overrides := New()
		summary := obj(meta.Get("summary"))
		for _, k := range summary.Keys() {
			if string(Encode(summary.Get(k))) != string(Encode(derived.Get(k))) {
				overrides.Set(k, summary.Get(k))
			}
		}
		if len(overrides.Keys()) > 0 {
			meta.Set("summary", overrides)
		} else {
			meta.Del("summary")
		}
	}
	if truth(meta.Get("owner")) {
		for _, k := range []string{"resources", "dependencies", "external", "event", "deliveredAt"} {
			v := any(nil)
			if k == "resources" || k == "dependencies" || k == "external" {
				v = []any{}
			}
			if meta.Has(k) && string(Encode(meta.Get(k))) == string(Encode(v)) {
				meta.Del(k)
			}
		}
		owner := obj(meta.Get("owner"))
		if meta.Get("callKey") == propertyString(owner, "runId")+":"+propertyString(meta, "callId") {
			meta.Del("callKey")
		}
	}
	if hasText {
		result.Del("text")
	}
	payloads.Del("args.json")
	payloads.Del("result.json")
	if input != nil {
		meta.Set("input", input.Get("value"))
		if truth(input.Get("revision")) {
			meta.Set("input_revision", input.Get("revision"))
		}
	}
	if output != nil {
		meta.Set("outcome", result)
		if output.Get("revision") != meta.Get("resultRevision") {
			meta.Set("outcome_revision", output.Get("revision"))
		}
		if hasText {
			meta.Set("outcome_text", true)
		}
	}
	if len(payloads.Keys()) > 0 {
		meta.Set("checkpoints", payloads)
	}
	return section("action", meta, text), nil
}
func ParseAction(info *Object, body string) (*Object, error) {
	meta := info.Without("input", "input_revision", "outcome", "outcome_revision", "outcome_text", "checkpoints")
	if !isString(meta.Get("id")) {
		return nil, fmt.Errorf("Missing action identity")
	}
	if truth(meta.Get("owner")) {
		for _, k := range []string{"resources", "dependencies", "external"} {
			if meta.Get(k) == nil {
				meta.Set(k, []any{})
			}
		}
		for _, k := range []string{"event", "deliveredAt"} {
			if !meta.Has(k) {
				meta.Set(k, nil)
			}
		}
		if meta.Get("mode") == nil {
			meta.Set("mode", "wait")
		}
		if meta.Get("callKey") == nil {
			meta.Set("callKey", propertyString(obj(meta.Get("owner")), "runId")+":"+propertyString(meta, "callId"))
		}
	}
	payloads := obj(info.Get("checkpoints"))
	if info.Get("checkpoints") == nil {
		payloads = New()
	}
	if payloads == nil {
		return nil, fmt.Errorf("Invalid action checkpoints")
	}
	if info.Has("input") {
		if obj(info.Get("input")) == nil {
			return nil, fmt.Errorf("Invalid action input")
		}
		rev := info.Get("input_revision")
		if !info.Has("input_revision") {
			rev = float64(0)
		}
		payloads.Set("args.json", New("revision", rev, "value", info.Get("input")))
	}
	if info.Has("outcome") {
		result := obj(info.Get("outcome"))
		if result == nil {
			return nil, fmt.Errorf("Invalid action outcome")
		}
		result = result.Copy()
		if truth(info.Get("outcome_text")) {
			result.Set("text", body)
		}
		payloads.Set("result.json", New("revision", fallback(info.Get("outcome_revision"), fallback(meta.Get("resultRevision"), float64(0))), "value", result))
	}
	if body != "" && !truth(info.Get("outcome_text")) {
		return nil, fmt.Errorf("Outcome prose without result metadata")
	}
	if truth(meta.Get("owner")) {
		args := obj(info.Get("input"))
		if args == nil {
			args = New()
		}
		meta.Set("summary", JobSummary(args, obj(obj(payloads.Get("result.json")).Get("value"))).Merge(obj(meta.Get("summary"))))
	}
	return New("meta", meta, "payloads", payloads), nil
}
