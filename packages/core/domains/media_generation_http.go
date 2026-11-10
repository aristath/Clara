package domains

import (
	"errors"
	"net/http"
	"os"
	"strings"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func generationPath(path string) bool {
	item := strings.TrimPrefix(path, "/api/media/")
	return path == "/api/media-generations" || strings.HasPrefix(path, "/api/media-generations/") || strings.HasPrefix(path, "/api/media/") && strings.Contains(item, "/") && strings.HasSuffix(item, "/regenerate")
}

func (h *Handler) generationHTTP(w http.ResponseWriter, r *http.Request, user string) (status int, value any, err error) {
	if r.Method == "POST" {
		h.executionAdmission.RLock()
		defer h.executionAdmission.RUnlock()
		if h.executionDraining.Load() {
			return 503, nil, failure{503, "Generation admission is paused while accepted work drains"}
		}
	}
	defer func() {
		if err == nil {
			return
		}
		var problem failure
		if errors.As(err, &problem) {
			return
		}
		var unavailable *conversations.JobStorageError
		var filesystem *os.PathError
		if errors.As(err, &unavailable) || errors.As(err, &filesystem) || errors.Is(err, conversations.ErrJobShutdown) || errors.Is(err, conversations.ErrJobDetached) {
			status = 503
		}
		err = failure{status, err.Error()}
	}()
	path, id := r.URL.Path, ""
	dispatch := path
	if item, ok := mediaItemID(path, "/api/media-generations/"); ok {
		id, dispatch = item, "/api/media-generations/[id]"
	} else if item, ok := mediaItemID(strings.TrimSuffix(path, "/regenerate"), "/api/media/"); ok && strings.HasSuffix(path, "/regenerate") {
		id, dispatch = item, "/api/media/[id]/regenerate"
	}
	input := j.New("user", user)
	status = 200
	switch r.Method + " " + dispatch {
	case "GET /api/media-generations":
		w.Header().Set("Cache-Control", "no-store")
		if r.URL.Query().Get("catalog") != "1" {
			jobs, err := h.generationJobs(r.Context(), user)
			return 200, j.New("jobs", jobs), err
		}
		input.Merge(j.New("op", "catalog", "callId", uuid()))
	case "GET /api/media-generations/[id]", "DELETE /api/media-generations/[id]":
		job, err := h.generationJob(r.Context(), user, id)
		if err != nil {
			if err.Error() == "Creation not found" || err.Error() == "Creation is no longer pending" {
				err = failure{404, "Creation not found"}
			}
			return 404, nil, err
		}
		if r.Method == "GET" {
			w.Header().Set("Cache-Control", "no-store")
			return 200, job, nil
		}
		input.Merge(j.New("command", "media-stop", "id", id))
	case "POST /api/media-generations", "POST /api/media/[id]/regenerate":
		request, err := body(r)
		if err != nil {
			return 400, nil, err
		}
		if dispatch == "/api/media-generations" {
			input.Merge(j.New("command", "media-create", "request", request))
		} else {
			input.Merge(j.New("command", "media-regenerate", "id", id, "requestId", request.Get("requestId")))
		}
		status = 202
	default:
		return 404, nil, failure{404, "Not found"}
	}

	x, err := h.bindChatExecution(r.Context(), user, input)
	if err != nil {
		return 503, nil, err
	}
	input.Set("executionHost", x.node)
	if input.Get("op") == "catalog" {
		value, err = h.generationCatalog(r.Context(), user, input)
		if err != nil {
			return 500, nil, err
		}
		return 200, value, nil
	}
	// An accepted mutation has the execution owner's lifetime. Losing its HTTP
	// observer must not cancel admission, cancellation or publication.
	value, err = x.generationOperation(x.host.ObservationContext(), user, input)
	if err != nil {
		return 400, nil, err
	}
	return status, value, nil
}
