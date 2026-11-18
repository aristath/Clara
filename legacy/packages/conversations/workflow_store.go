package conversations

import (
	"fmt"
	"slices"

	j "github.com/aristath/go-storage/jsonvalue"
)

func workflowCheckpoint(index any, part string) string {
	return "iterations/" + string(Encode(index)) + "/" + part + ".json"
}
func (s *jobStore) workflowIteration(id string, index any) (*Object, error) {
	row, err := s.files.read(id, workflowCheckpoint(index, "meta"))
	if err != nil || row.Get("value") == nil {
		return nil, err
	}
	meta := obj(row.Get("value"))
	if meta == nil || j.Number(meta.Get("index")) != index || (!jobPending(meta) && !jobTerminal(meta)) {
		return nil, jobStorage("Invalid workflow checkpoint")
	}
	meta = meta.Copy()
	meta.Set("index", index)
	updated := j.Number(meta.Get("updatedAt"))
	if meta.Get("updatedAt") == nil || !followUpFinite(updated) || (jobTerminal(meta) && meta.Get("hasResult") != true) {
		return nil, jobStorage("Workflow checkpoint outcome or completion time is unavailable; restore its saved record")
	}
	meta.Set("updatedAt", updated)
	if meta.Get("queueId") != nil {
		queueID := j.Number(meta.Get("queueId"))
		if !safeInt(queueID) || num(queueID) < 1 {
			return nil, jobStorage("Workflow queue identity is unreadable; restore its saved checkpoint")
		}
		meta.Set("queueId", queueID)
	}
	return meta, nil
}
func (s *jobStore) workflowResult(id string, index any) (any, error) {
	row, err := s.files.read(id, workflowCheckpoint(index, "result"))
	return row.Get("value"), err
}
func workflowSliceIndex(value, length int) int {
	if value < 0 {
		return max(0, length+value)
	}
	return min(value, length)
}
func (s *jobStore) workflowRows(id string, offset, limit int, preview bool) ([]any, error) {
	ids, err := s.files.iterationIDs(id)
	if err != nil {
		return nil, err
	}
	start, end := workflowSliceIndex(offset, len(ids)), len(ids)
	if limit >= 0 {
		end = workflowSliceIndex(offset+limit, len(ids))
	}
	rows := []any{}
	for _, index := range ids[start:max(start, end)] {
		row, err := s.workflowIteration(id, index)
		if err != nil {
			return nil, err
		}
		if row == nil {
			return nil, jobStorage("Workflow checkpoint unavailable")
		}
		result := row.Get("resultPreview")
		if !preview {
			result = nil
			if truth(row.Get("hasResult")) {
				result, err = s.workflowResult(id, index)
				if err != nil {
					return nil, err
				}
				if obj(result) == nil {
					return nil, jobStorage("Workflow result unavailable")
				}
			}
		}
		row.Del("resultPreview")
		row.Del("hasResult")
		row.Set("result", result)
		rows = append(rows, row)
	}
	return rows, nil
}
func (s *jobStore) workflowEnsure(id string, index any) error {
	if !safeInt(index) || num(index) < 0 {
		return fmt.Errorf("Invalid workflow iteration")
	}
	row, err := s.workflowIteration(id, index)
	if err != nil || row != nil {
		return err
	}
	return s.saveCheckpoint(id, New(workflowCheckpoint(index, "meta"), New("index", index, "status", "queued", "childId", nil, "sessionId", nil, "queueId", nil, "hasResult", false, "resultPreview", nil, "updatedAt", s.files.now)))
}
func (s *jobStore) workflowLink(id string, index any, link *Object) error {
	row, err := s.workflowIteration(id, index)
	if err != nil || row.Get("status") != "queued" {
		return err
	}
	row.Set("status", "running")
	for _, field := range []string{"childId", "sessionId", "queueId"} {
		row.Set(field, link.Get(field))
	}
	row.Set("updatedAt", s.files.now)
	return s.saveCheckpoint(id, New(workflowCheckpoint(index, "meta"), row))
}
func (s *jobStore) workflowFinish(id string, index any, status string, result *Object) error {
	row, err := s.workflowIteration(id, index)
	if err != nil || !slices.Contains([]string{"queued", "running"}, str(row.Get("status"))) {
		return err
	}
	preview := result
	if len(j.CodeUnits(string(Encode(result)))) > 512 {
		preview = New("ok", result.Get("ok"), "text", j.SliceUTF16(str(result.Get("text")), 0, 64), "data", New("output_omitted", true, "result_id", "loop:"+id+":"+string(Encode(index))+":result"))
	}
	row.Set("status", status)
	row.Set("updatedAt", s.files.now)
	row.Set("hasResult", true)
	row.Set("resultPreview", preview)
	return s.saveCheckpoint(id, New(workflowCheckpoint(index, "meta"), row, workflowCheckpoint(index, "result"), result))
}
func (s *jobStore) workflowStore(q *Object) (any, error) {
	id, index := str(q.Get("id")), j.Number(q.Get("index"))
	switch q.Get("command") {
	case "count":
		ids, err := s.files.iterationIDs(id)
		return len(ids), err
	case "list", "contextPage":
		return s.workflowRows(id, int(num(q.Get("offset"))), int(num(q.Get("limit"))), q.Get("command") == "contextPage")
	case "getResult":
		return s.workflowResult(id, index)
	}
	return nil, fmt.Errorf("Unknown workflow checkpoint operation")
}
