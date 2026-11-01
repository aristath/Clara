package shortcodes

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"github.com/aristath/go-storage/records"
	"golang.org/x/text/collate"
	"golang.org/x/text/language"
	"sort"
	"strings"
)

func PlanAction(invocation, run *Object, requestIndex, generationAttempt any) *Object {
	identity := j.String(run.Get("id")) + ":" + j.String(run.Get("assistantMessageId")) + ":" + j.String(requestIndex) + ":" + j.String(invocation.Get("offset"))
	if truth(generationAttempt) {
		identity += ":retry:" + j.String(generationAttempt)
	}
	id := "sc_" + records.Digest(identity)[:32]
	recipe := object(invocation.Get("recipe"))
	props := object(invocation.Get("props"))
	target := TargetInvocation(recipe, props, text(invocation.Get("content")))
	shortcode := j.New("name", recipe.Get("name"), "revision", invocation.Get("revision"), "raw", invocation.Get("raw"), "visible", truth(recipe.Get("show_content")) && !truth(props.Get(text(recipe.Get("hide_content_prop")))), "notes", invocation.Get("notes"))
	if ActionNeedsResult(text(recipe.Get("tool_call")), truth(recipe.Get("continue_on_result"))) {
		shortcode.Set("continue_on_result", true)
	}
	return j.New("type", "tool_call", "id", id, "name", target.Get("name"), "args", target.Get("args"), "shortcode", shortcode)
}
func outcomeContent(s string) any {
	offset := strings.LastIndex(s, "\n[data]\n")
	if offset < 0 {
		return s
	}
	value, err := j.Decode([]byte(s[offset+8:]))
	if err != nil {
		return s
	}
	order := collate.New(language.English)
	var meaningful func(any) any
	meaningful = func(v any) any {
		if a, ok := v.([]any); ok {
			out := []any{}
			for _, x := range a {
				out = append(out, meaningful(x))
			}
			return out
		}
		if o := object(v); o != nil {
			keys := o.Keys()
			sort.SliceStable(keys, func(i, k int) bool { return order.CompareString(keys[i], keys[k]) < 0 })
			out := j.New()
			for _, key := range keys {
				if !contains([]string{"replayed", "createdAt", "created_at", "updatedAt", "updated_at"}, key) {
					out.Set(key, meaningful(o.Get(key)))
				}
			}
			return out
		}
		return v
	}
	return []any{s[:offset], meaningful(value)}
}
func CompleteAction(target *Object, status, result string, needsResult bool) *Object {
	return j.New("continue", ContinueAfterResult(status, needsResult), "continuationKey", records.Digest(string(j.Encode([]any{target.Get("name"), target.Get("args"), status, outcomeContent(result)}))))
}
