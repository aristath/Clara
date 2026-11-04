package conversations

import (
	"fmt"
	"math"
	"sort"

	j "github.com/aristath/go-storage/jsonvalue"
	"golang.org/x/text/collate"
	"golang.org/x/text/language"
)

type reviewReaction struct {
	session       string
	chat, message *Object
}

func (a *autonomyRequest) reviewDirectories() error {
	paths, err := roots(str(a.q.Get("directory")))
	if err != nil {
		return stateStorage(err)
	}
	for _, path := range paths {
		if err := a.directory(path); err != nil {
			return stateStorage(err)
		}
	}
	return nil
}

func (a *autonomyRequest) reviewFiles() ([]any, error) {
	directory := str(a.q.Get("directory"))
	if err := a.reviewDirectories(); err != nil {
		return nil, err
	}
	files, err := scanFiles(directory)
	if err != nil {
		return nil, stateStorage(err)
	}
	order := collate.New(language.Und)
	sort.SliceStable(files, func(i, k int) bool {
		return order.CompareString(str(obj(files[i]).Get("id")), str(obj(files[k]).Get("id"))) < 0
	})
	return files, nil
}

// Missing reviewed/discovered files are unavailable; existing deletion tombstones
// remain authoritative. Reuse the canonical reader and directory observation.
func (a *autonomyRequest) reviewChat(session string) (*Object, error) {
	directory := str(a.q.Get("directory"))
	if err := a.reviewDirectories(); err != nil {
		return nil, err
	}
	row, err := a.stateRead(directory, session)
	if err != nil || row != nil {
		return row, err
	}
	raw, err := Read(directory, session)
	if err != nil {
		return nil, stateStorage(err)
	}
	if raw == nil {
		return nil, stateStorage(fmt.Errorf("Reviewed conversation %s is unavailable; restore it before retrying", session))
	}
	if truth(obj(obj(obj(raw.Get("chat")).Get("metadata")).Get("meta")).Get("deleted")) {
		return nil, nil
	}
	return raw, nil
}

func reviewInteger(q *Object, key string, fallback float64) float64 {
	if !q.Has(key) {
		return fallback
	}
	value, ok := j.Number(q.Get(key)).(float64)
	if !ok || math.IsNaN(value) || math.IsInf(value, 0) {
		return fallback
	}
	return math.Max(0, math.Floor(value))
}

func reviewTime(message *Object) float64 {
	if message.Get("reaction_created_at") != nil {
		return num(message.Get("reaction_created_at"))
	}
	return num(message.Get("created_at"))
}

func (a *autonomyRequest) selectReviewReactions() (any, error) {
	q, operation := a.q, str(a.q.Get("operation"))
	files, err := a.reviewFiles()
	if err != nil {
		return nil, err
	}
	count, candidates := 0, []reviewReaction{}
	var unavailable error
	for _, file := range files {
		session := str(obj(file).Get("id"))
		row, err := a.reviewChat(session)
		if err != nil {
			unavailable = err
			continue
		}
		if row == nil {
			continue
		}
		chat := obj(row.Get("chat"))
		for _, value := range arr(chat.Get("messages")) {
			message := obj(value)
			if truth(message.Get("reaction")) && !truth(message.Get("reaction_processed")) {
				count++
				if operation != "count" {
					candidates = append(candidates, reviewReaction{session, chat, message})
				}
			}
		}
	}
	threshold := reviewInteger(q, "threshold", 100)
	if unavailable != nil && (operation != "prepare" || float64(count) < threshold) {
		return nil, unavailable
	}
	if operation == "count" {
		result := []any{}
		if float64(count) >= threshold {
			result = append(result, New("count", count))
		}
		return mutationResult(result, []any{}), nil
	}
	limit := float64(len(candidates))
	if operation == "prepare" {
		limit = 200
		if float64(count) < threshold {
			candidates = nil
		}
	}
	limit = reviewInteger(q, "limit", limit)
	sort.SliceStable(candidates, func(i, k int) bool { return reviewTime(candidates[i].message) > reviewTime(candidates[k].message) })
	rows, observed := []any{}, []any{}
	for index, candidate := range candidates {
		if float64(index) >= limit {
			break
		}
		message := candidate.message
		context := []any{}
		for _, value := range arr(candidate.chat.Get("messages")) {
			neighbor := obj(value)
			if num(neighbor.Get("id")) >= num(message.Get("id"))-5 && num(neighbor.Get("id")) <= num(message.Get("id"))+5 {
				context = append(context, New("role", neighbor.Get("role"), "content", string(Encode(neighbor.Get("content")))))
			}
		}
		content := string(Encode(message.Get("content")))
		rows = append(rows, New("user_id", q.Get("userId"), "message_id", message.Get("id"), "type", message.Get("reaction"), "message_content", content, "context_window", context))
		if operation == "prepare" {
			observed = append(observed, New("user_id", q.Get("userId"), "session_id", candidate.session, "message_id", message.Get("id"), "type", message.Get("reaction"), "source", autonomyHash(content), "at", message.Get("reaction_created_at")))
		}
	}
	if operation == "prepare" {
		result := mutationResult(New("reactions", rows, "observed", observed), []any{})
		if unavailable != nil {
			result.Set("warnings", []any{unavailable.Error()})
		}
		return result, nil
	}
	return mutationResult(rows, []any{}), nil
}

func reviewedReaction(message, observation *Object, prepared bool) bool {
	if !truth(message.Get("reaction")) || !strictEqual(observation.Get("type"), message.Get("reaction")) {
		return false
	}
	content := string(Encode(message.Get("content")))
	if !prepared {
		return observation.Get("message_content") == content
	}
	return observation.Get("source") == autonomyHash(content) && j.DeepEqual(observation.Get("at"), message.Get("reaction_created_at"))
}

// The CLI retains its public row format. Resolve it once into the same sparse,
// native-authored observations used by an in-process review before accepting writes.
func (a *autonomyRequest) prepareReviewAcknowledgement() (any, error) {
	q := a.q
	rows, ok := q.Get("rows").([]any)
	if !ok {
		return nil, fmt.Errorf("mark expects the fetched reactions JSON array on stdin")
	}
	ids := map[string][]*Object{}
	for _, value := range rows {
		row := obj(value)
		if row.Get("user_id") == q.Get("userId") && safeInt(row.Get("message_id")) {
			id := j.String(row.Get("message_id"))
			ids[id] = append(ids[id], row)
		}
	}
	observed := []any{}
	if len(ids) == 0 {
		return mutationResult(New("observed", observed), []any{}), nil
	}
	files, err := a.reviewFiles()
	if err != nil {
		return nil, err
	}
	var unavailable error
	for _, file := range files {
		session := str(obj(file).Get("id"))
		row, err := a.reviewChat(session)
		if err != nil {
			unavailable = err
			continue
		}
		for _, value := range arr(obj(row.Get("chat")).Get("messages")) {
			message := obj(value)
			id := j.String(message.Get("id"))
			for _, requested := range ids[id] {
				if !truth(message.Get("reaction_processed")) && reviewedReaction(message, requested, false) {
					content := string(Encode(message.Get("content")))
					observed = append(observed, New("user_id", q.Get("userId"), "session_id", session, "message_id", message.Get("id"), "type", message.Get("reaction"), "source", autonomyHash(content), "at", message.Get("reaction_created_at")))
					break
				}
			}
			delete(ids, id)
		}
		if len(ids) == 0 {
			break
		}
	}
	if unavailable != nil && len(ids) > 0 {
		return nil, unavailable
	}
	return mutationResult(New("observed", observed), []any{}), nil
}

func (a *autonomyRequest) acknowledgeReviewReactions() (any, error) {
	q, directory := a.q, str(a.q.Get("directory"))
	rows, ok := q.Get("observed").([]any)
	if !ok {
		return nil, fmt.Errorf("Reviewed reaction observations are required")
	}
	groups := map[string][]*Object{}
	for _, value := range rows {
		row := obj(value)
		if row.Get("user_id") != q.Get("userId") || !safeInt(row.Get("message_id")) {
			continue
		}
		session := str(row.Get("session_id"))
		groups[session] = append(groups[session], row)
	}
	sessions := []string{}
	for session := range groups {
		sessions = append(sessions, session)
	}
	sort.Strings(sessions)
	updated, changed := 0, []any{}
	var unavailable error
	for _, session := range sessions {
		saved, err := a.reviewChat(session)
		if err != nil {
			unavailable = err
			continue
		}
		if saved == nil {
			continue
		}
		notified := false
		for _, observation := range groups[session] {
			message := messageByID(obj(saved.Get("chat")), observation.Get("message_id"))
			if message == nil || !reviewedReaction(message, observation, true) {
				continue
			}
			if truth(message.Get("reaction_processed")) {
				if truth(q.Get("recovering")) {
					if err := a.stateConfirm(directory, saved); err != nil {
						unavailable = err
						break
					}
					updated++
					notified = true
				}
				continue
			}
			chat := obj(clone(saved.Get("chat")))
			messageByID(chat, observation.Get("message_id")).Set("reaction_processed", true)
			obj(chat.Get("metadata")).Set("updated_at", q.Get("now"))
			if err := a.mutationSave(directory, saved, chat); err != nil {
				unavailable = err
				break
			}
			updated++
			notified = true
			// Retain logical publication/revision behavior while grouping discovery
			// and acknowledgement in one native request per review.
			saved, err = a.reviewChat(session)
			if err != nil || saved == nil {
				unavailable = stateStorage(fmt.Errorf("Reviewed conversation became unavailable: %v", err))
				break
			}
		}
		if notified {
			changed = append(changed, session)
		}
	}
	return mutationResult(New("ok", true, "updated", updated), changed), unavailable
}

func (a *autonomyRequest) reactionReview() (any, error) {
	if str(a.q.Get("userId")) == "" {
		return nil, fmt.Errorf("Reaction review requires the owning profile")
	}
	switch a.q.Get("operation") {
	case "observe":
		if err := a.reviewDirectories(); err != nil {
			return nil, err
		}
		return mutationResult(New("directories", clone(a.guard.Get("directories")), "files", New()), []any{}), nil
	case "count", "list", "prepare":
		return a.selectReviewReactions()
	case "prepare-ack":
		return a.prepareReviewAcknowledgement()
	case "ack":
		return a.acknowledgeReviewReactions()
	}
	return nil, fmt.Errorf("Unknown reaction review operation")
}
