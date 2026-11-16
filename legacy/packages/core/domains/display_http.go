package domains

import (
	"context"
	"crypto/subtle"
	"net/http"
	"path/filepath"
	"sort"
	"strings"

	media "github.com/aristath/go-media"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	workspace "github.com/aristath/go-workspace-files"
)

func displayPath(path string) bool {
	return path == "/api/display" || path == "/api/display/open" || path == "/api/display/gallery"
}

func (h *Handler) authorizePhone(r *http.Request) error {
	// Direct speech can observe the original shared source in the surviving
	// executor before Core has handled a phone request of its own.
	if h.effect != nil {
		value, err := h.callback(r.Context(), "domainObservations", h.defaultUser, nil)
		if err != nil {
			return failure{503, err.Error()}
		}
		if source := objectValue(objectValue(value).Get("source")); source != nil {
			if err := h.observeSource(source); err != nil {
				return failure{503, err.Error()}
			}
		}
	}
	if _, err := h.sharedSource(nil); err != nil {
		return failure{503, err.Error()}
	}
	config, err := readDisplayConfiguration(h.root)
	if err != nil {
		return failure{400, err.Error()}
	}
	if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+stringValue(config.Get("token")))) != 1 {
		return failure{401, "Phone authentication required"}
	}
	return nil
}

func (h *Handler) displayHTTP(w http.ResponseWriter, r *http.Request, user string) (int, any, error, bool) {
	switch r.Method + " " + r.URL.Path {
	case "GET /api/display", "POST /api/display":
		name, args := "display_status", j.New()
		if r.Method == "POST" {
			if h.executionDraining.Load() {
				return 0, nil, failure{503, "Display admissions are paused while accepted work drains"}, false
			}
			body, err := body(r)
			if err != nil {
				return 0, nil, err, false
			}
			switch body.Get("action") {
			case "display":
				name = "display_set"
			case "attention":
				name = "display_attention"
			default:
				return 0, nil, failure{400, "action must be display or attention"}, false
			}
			args = body.Without("action")
		}
		frame := j.New("domain", "display-application", "op", "perform", "name", name, "args", args, "user", user, "callId", uuid())
		value, err := h.runRetainedAudioRequest(r.Context(), user, frame)
		if err != nil {
			if name == "display_status" {
				return 200, offlineDisplay(err.Error()), nil, false
			}
			return 0, nil, failure{400, err.Error()}, false
		}
		return 200, value, nil, false
	case "GET /api/display/gallery":
		if err := h.authorizePhone(r); err != nil {
			return 0, nil, err, false
		}
		return h.displayGallery(w, r)
	case "POST /api/display/open":
		if err := h.authorizePhone(r); err != nil {
			return 0, nil, err, false
		}
		if h.executionDraining.Load() {
			return 0, nil, failure{503, "Display admissions are paused while accepted work drains"}, false
		}
		decodedBody, err := readBody(r)
		if err != nil {
			return 0, nil, err, false
		}
		input := objectValue(decodedBody)
		source, err := h.sharedSource(nil)
		if err != nil {
			return 0, nil, failure{503, err.Error()}, false
		}
		data, err := storage.ReadRegularFile(filepath.Join(source.Shared.Path, "phone-display-link.json"))
		if err != nil {
			return 0, nil, failure{400, err.Error()}, false
		}
		value, err := j.Decode(data)
		if err != nil {
			return 0, nil, failure{400, err.Error()}, false
		}
		link := objectValue(value)
		h.rememberPhoneLink(j.New())
		currentLink, valid := link.Get("link").(string)
		if !valid || currentLink == "" || input.Get("link_id") != currentLink {
			return 0, nil, failure{409, "This attention request is no longer current"}, false
		}
		if reply := h.publicDisplayChat(stringValue(link.Get("id"))); reply != nil {
			if reply.Get("storage") == true || stringValue(reply.Get("historyError")) != "" {
				return 0, nil, failure{503, stringValue(reply.Get("error"))}, false
			}
			return 0, nil, failure{404, "Conversation is unavailable"}, false
		}
		value, err = h.runAudioApplication(r.Context(), h.defaultUser, j.New("kind", "display-open", "chatId", link.Get("id"), "linkId", link.Get("link")))
		if err != nil {
			if failed, ok := err.(failure); ok && failed.status == 409 {
				return 0, nil, err, false
			}
			return 0, nil, failure{400, err.Error()}, false
		}
		return 200, value, nil, false
	}
	status, value, err := notFound()
	return status, value, err, false
}

func (h *Handler) displayGallery(w http.ResponseWriter, r *http.Request) (int, any, error, bool) {
	value, err := h.mediaRun(r.Context(), h.defaultUser, "visible", nil)
	if err != nil {
		return 0, nil, err, false
	}
	rows, _ := value.([]media.VisibleRecord)
	images := []media.Record{}
	for _, row := range rows {
		item := row.Record
		if displayGalleryImage(item) {
			images = append(images, item)
		}
	}
	order, err := workspace.NewLocaleOrder()
	if err != nil {
		return 0, nil, err, false
	}
	defer order.Close()
	sort.SliceStable(images, func(i, k int) bool {
		a, b := images[i], images[k]
		first, second := contextNumber(orderedMedia(a["createdAt"])), contextNumber(orderedMedia(b["createdAt"]))
		if first != second {
			return first > second
		}
		return order.CompareString(stringValue(a["id"]), stringValue(b["id"])) < 0
	})
	if err := order.Err(); err != nil {
		return 0, nil, err, false
	}
	if len(images) > 5 {
		images = images[:5]
	}
	if r.URL.Query().Has("asset_id") {
		id := r.URL.Query().Get("asset_id")
		for _, image := range images {
			if image["id"] == id {
				if reference, ok := image["imageApp"].(media.Record); ok {
					if err := h.rememberObservations(context.WithoutCancel(r.Context())); err != nil {
						return 0, nil, failure{503, err.Error()}, false
					}
					err := h.streamImageApp(w, r, reference, media.Record{"filename": "display-image.png"}, false)
					return 0, nil, err, err == nil
				}
				source, err := h.media.OpenSource(r.Context(), h.mediaScope(h.defaultUser), id)
				if err != nil {
					return 0, nil, err, false
				}
				if source == nil {
					return 0, nil, failure{404, "Asset file not found"}, false
				}
				defer source.Close()
				if !displayGalleryImage(source.Record) {
					return 0, nil, failure{404, "Image is not in the current safe slideshow"}, false
				}
				if err := h.rememberObservations(context.WithoutCancel(r.Context())); err != nil {
					return 0, nil, failure{503, err.Error()}, false
				}
				err = streamMediaFile(w, r, media.Record{"mimeType": image["mimeType"], "filename": "display-image"}, source.File, false)
				if err != nil {
					panic(http.ErrAbortHandler)
				}
				return 0, nil, nil, true
			}
		}
		return 0, nil, failure{404, "Image is not in the current safe slideshow"}, false
	}
	items := []any{}
	for _, image := range images {
		items = append(items, j.New("id", image["id"], "sha256", image["sha256"], "mimeType", image["mimeType"]))
	}
	w.Header().Set("Cache-Control", "no-store")
	return 200, j.New("items", items, "interval_seconds", 10), nil, false
}

func displayGalleryImage(item media.Record) bool {
	provenance := objectValue(orderedMedia(item["provenance"]))
	tool := stringValue(provenance.Get("tool"))
	return strings.HasPrefix(stringValue(item["mimeType"]), "image/") &&
		(item["source"] == "generated" || item["source"] == "tool" && (strings.HasPrefix(tool, "generate_") || tool == "edit_image"))
}
