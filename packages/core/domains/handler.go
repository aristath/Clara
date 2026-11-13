// Package domains hosts the existing native-backed application APIs.
package domains

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	agenda "github.com/aristath/go-agenda"
	conversations "github.com/aristath/go-conversations"
	identity "github.com/aristath/go-identity"
	instructions "github.com/aristath/go-instructions"
	media "github.com/aristath/go-media"
	playbooks "github.com/aristath/go-playbook-runtime"
	settings "github.com/aristath/go-settings"
	j "github.com/aristath/go-storage/jsonvalue"
	telemetry "github.com/aristath/go-system-telemetry"
	workspace "github.com/aristath/go-workspace-files"
	"golang.org/x/text/encoding/unicode"
)

type Handler struct {
	services                   sync.Once
	serviceStartMu             sync.Mutex
	servicesStopped            atomic.Bool
	serviceStartCancel         context.CancelFunc
	serviceStartContext        context.Context
	serviceStarts              sync.WaitGroup
	codecMu                    sync.Mutex
	codecs                     map[string]*mediaCodecCall
	codecHandles               map[string]context.CancelCauseFunc
	soulMu                     sync.Mutex
	soul                       *soulRuntime
	soulRequestMu              sync.Mutex
	voiceMu                    sync.Mutex
	voiceFocusMu               sync.Mutex
	voiceCommandMu             sync.Mutex
	voiceConfigureMu           sync.Mutex
	voiceWake                  chan struct{}
	voiceError                 string
	audioQuiescing             atomic.Bool
	thinkingMu                 sync.Mutex
	thinking                   *thinkingRuntime
	executionAdmission         sync.RWMutex
	executionDraining          atomic.Bool
	executionClosing           atomic.Bool
	executionDrainHost         string
	playbookInventoryMu        sync.Mutex
	playbookInventory          *j.Object
	playbookQueueMu            sync.Mutex
	playbookQueue              *nativePlaybookQueue
	recallWarming              map[string]*chatWarm
	recallStopped              bool
	chatMu                     sync.Mutex
	chatOwner                  string
	chatRuns                   map[string]*chatInvocation
	playbookStreamMu           sync.Mutex
	playbookStreams            map[string]*playbookStream
	playbookRunMu              sync.Mutex
	playbookRuns               map[string]*nativePlaybookRun
	playbookRunWake            chan struct{}
	agentWorkMu                sync.Mutex
	agentWork                  map[string]*j.Object
	agentWorkSeq               uint64
	chatQueueMu                sync.Mutex
	chatQueue                  *chatQueue
	chatQueueVersion           atomic.Uint64
	liveRuns                   *conversations.LiveRuns
	liveRestoreMu              sync.Mutex
	liveHostMu                 sync.Mutex
	chatBound                  string
	liveRestored               bool
	activity                   *activityBus
	definitions                *playbooks.Engine
	executionMu                sync.Mutex
	execution                  *executionRuntime
	executionProfiles          func(context.Context) ([]any, error)
	executionMirrored          uint64
	mediaActive                atomic.Int64
	started                    time.Time
	telemetry                  *telemetry.Server
	heartbeat                  activityHeartbeat
	metricsMu                  sync.Mutex
	metricsSample              any
	metricsActivity            bool
	backgroundModels           atomic.Int64
	toolSequence               atomic.Uint64
	compactionMu               sync.Mutex
	compactor                  *chatCompactor
	compactionVersion          atomic.Uint64
	mediaStateMu               sync.Mutex
	soundWrites                sync.Map
	videoSubmissionMu          sync.Mutex
	mediaDeleteMu              sync.Mutex
	mediaDeletes               map[string]*mediaDeletionCall
	mediaCleanupMu             sync.Mutex
	mediaCleanupCancel         context.CancelFunc
	mediaCleanupDone           chan struct{}
	mediaCleanupEnabled        atomic.Bool
	mediaCleanupRestored       atomic.Bool
	historyCleanupMu           sync.Mutex
	historyCleanupCancel       context.CancelFunc
	historyCleanupDone         chan struct{}
	historyCleanupStopped      bool
	mediaOwner                 string
	mediaVersion               uint64
	mediaStateJSON             string
	media                      *media.Owner
	modelMediaMu               sync.Mutex
	modelMedia                 []modelMediaURL
	streamEffect               func(context.Context, string, string, any) (*http.Response, error)
	agendaStateMu              sync.Mutex
	automationMu               sync.Mutex
	automationService          *automationService
	calendarSyncMu             sync.Mutex
	calendarSync               *calendarSyncService
	calendarSyncGuard          *j.Object
	automationTodoMu           sync.Mutex
	agendaOwner                string
	agendaVersion              uint64
	agendaStateJSON            string
	agenda                     *agenda.Engine
	cooking                    cookingOwner
	pendingMu                  sync.Mutex
	pending                    map[string]*pendingWrite
	watching                   bool
	done                       context.Context
	cancel                     context.CancelFunc
	restoreMu                  sync.Mutex
	restored                   bool
	mirrorMu                   sync.Mutex
	mirrored                   string
	sourceMu                   sync.Mutex
	source                     *applicationSource
	templateMu                 sync.Mutex
	deviceEdits                sync.Mutex
	root, appRoot, defaultUser string
	effect                     func(context.Context, string, string, any) (any, error)
	conversations              conversations.Owner
	settings                   settings.Owner
	identity                   identity.Owner
	instructions               instructions.Owner
	workspace                  workspace.Owner
	strings                    llmStrings
	recallMu                   sync.Mutex
	recallActive               map[string]chan struct{}
	recalls                    []contextRecall
	notificationAuth           conversations.PushAuthentication
	notificationConfig         *j.Object
	notificationDone           chan struct{}
	notificationMirrored       string
}

func (h *Handler) SetStreamEffect(effect func(context.Context, string, string, any) (*http.Response, error)) {
	h.streamEffect = effect
}

func New(root, appRoot, defaultUser string, effect func(context.Context, string, string, any) (any, error)) *Handler {
	ctx, cancel := context.WithCancel(context.Background())
	h := &Handler{definitions: playbooks.NewEngine(), started: time.Now(), telemetry: telemetry.NewServer(ctx), mediaOwner: fmt.Sprintf("media:%d:%s", time.Now().UnixNano(), rand.Text()), media: media.NewOwner(), agendaOwner: fmt.Sprintf("agenda:%d:%s", time.Now().UnixNano(), rand.Text()), agenda: agenda.NewEngine(filepath.Join(appRoot, ".bin/calendar")), root: root, appRoot: appRoot, defaultUser: defaultUser, effect: effect, done: ctx, cancel: cancel}
	h.recallStopped = true
	h.activity = newActivityBus()
	h.chatOwner = "chat:" + rand.Text()
	h.chatRuns = map[string]*chatInvocation{}
	h.liveRuns = conversations.NewLiveRuns(&h.conversations, conversations.LiveRunEffects{Retain: h.retainLiveRun, Changed: h.liveRunChanged})
	h.agenda.Automations.Integration = h.automationAction
	h.agenda.Automations.Reconcile = h.reconcileAutomation
	h.agenda.Automations.Retain = h.retainAutomationPublication
	return h
}

type failure struct {
	status  int
	message string
}

func (e failure) Error() string { return e.message }

func jsonResponse(w http.ResponseWriter, status int, value any) {
	if file, ok := value.(chatExport); ok {
		file.write(w)
		return
	}
	if page, ok := value.(sessionListResponse); ok {
		more := "false"
		if page.more {
			more = "true"
		}
		w.Header().Set("X-Clara-Has-More", more)
		value = page.rows
	}
	data, err := json.Marshal(value)
	if err != nil {
		status, data = 500, []byte(`{"message":"Internal Server Error"}`)
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(data)
}

func body(r *http.Request) (*j.Object, error) {
	value, err := readBody(r)
	if err != nil {
		return nil, err
	}
	object, ok := value.(*j.Object)
	if !ok {
		return nil, failure{400, "JSON body must be an object"}
	}
	return object, nil
}

func readRequestBytes(r *http.Request) ([]byte, error) {
	data, err := io.ReadAll(r.Body)
	if err != nil {
		var limit *http.MaxBytesError
		if errors.As(err, &limit) {
			return nil, failure{413, "Payload Too Large"}
		}
		return nil, err
	}
	return data, nil
}

func readBody(r *http.Request) (any, error) {
	data, err := readRequestBytes(r)
	if err != nil {
		return nil, err
	}
	data, _ = unicode.UTF8BOM.NewDecoder().Bytes(data)
	value, err := j.Decode(data)
	if err != nil {
		return nil, failure{400, "Invalid JSON"}
	}
	return value, nil
}

func decode(value any, target any) error { return json.Unmarshal(j.Encode(value), target) }

func stringValue(value any) string {
	text, _ := value.(string)
	return text
}

func requireText(value any, name string) (string, error) {
	text, ok := value.(string)
	if !ok {
		return "", failure{400, name + " must be a string"}
	}
	return text, nil
}

func nativeError(replyError string, status int) error {
	if replyError == "" {
		return nil
	}
	return failure{status, replyError}
}

// Serve returns false only for routes owned elsewhere. An attempted operation
// always finishes here, including errors; it can never fall through to Node.
// The application auth middleware supplies user and owner-request provenance.
// It also supplies the application-normalized URI path, preserving escaped
// separators until a dynamic segment is decoded below.
func (h *Handler) Serve(w http.ResponseWriter, r *http.Request, user string, ownerRequest bool) bool {
	path := r.URL.Path
	if path == "/api/desktop" || path == "/api/desktop/ws" {
		h.desktopHTTP(w, r, user)
		return true
	}
	if r.Method == "POST" && (path == "/api/chat/queue" || path == "/api/chat/steer") && h.executionDraining.Load() {
		if user == "" {
			jsonResponse(w, 401, j.New("message", "Login required"))
		} else {
			jsonResponse(w, 503, j.New("message", "Chat admission is paused while accepted work drains"))
		}
		return true
	}
	if path == "/api/live/ws" {
		h.liveSocketHTTP(w, r, user)
		return true
	}
	if liveHTTPPath(r) {
		h.liveHTTP(w, r, user, ownerRequest)
		return true
	}
	if generationPath(path) || mediaPath(path) || strings.HasPrefix(path, "/_clara/media/") {
		h.mediaActive.Add(1)
		defer h.mediaActive.Add(-1)
	}
	if path == "/_clara/media/upload" || path == "/_clara/media/file" {
		if !ownerRequest {
			jsonResponse(w, 401, j.New("message", "Login required"))
			return true
		}
		if path == "/_clara/media/file" {
			h.mediaFileHTTP(w, r)
		} else {
			h.mediaUploadHTTP(w, r)
		}
		return true
	}
	postChat := r.Method+" "+path == "POST /api/chat"
	if path == "/api/health" {
		// Health includes the native speech owner and remains available without
		// the legacy application process.
		if user == "" {
			jsonResponse(w, 401, j.New("message", "Login required"))
			return true
		}
		if err := h.restoreObservations(r.Context()); err != nil {
			jsonResponse(w, 503, j.New("message", err.Error()))
			return true
		}
		switch r.Method + " " + path {
		case "GET /api/health", "HEAD /api/health":
		default:
			jsonResponse(w, 404, j.New("message", "Not found"))
			return true
		}
		value, err := h.health(r.Context(), user)
		if err == nil {
			err = h.rememberObservations(context.WithoutCancel(r.Context()))
		}
		if err != nil {
			jsonResponse(w, 503, j.New("message", err.Error()))
		} else {
			jsonResponse(w, 200, value)
		}
		return true
	}
	owned := chatQueuePath(path) || playbookEditorPath(path) || path == "/api/chat-embeddings/index" || inspectorPath(path) || inspectionPath(path) || displayPath(path) || audioPath(path) || automationPath(path) || playbookApplicationPath(path) || generationPath(path) || postChat || notificationPath(path) || path == "/api/diagnostics" || path == "/api/system/metrics" || memoryPath(path) || sessionContextPath(path) || mediaPath(path) || conversationRoutePath(path) || path == "/_clara/cooking" || path == "/_clara/cooking/tool" || agendaPath(path) || path == "/_clara/domains" || path == "/_clara/domains/file" || path == "/api/agents" || path == "/api/skills" || strings.HasPrefix(path, "/api/skills/") || path == "/api/identity" || path == "/api/identity/versions" || path == "/api/identity/restore" || path == "/api/settings" || strings.HasPrefix(path, "/api/settings/") || path == "/api/files" || strings.HasPrefix(path, "/api/files/")

	if !owned {
		return false
	}
	if path == "/_clara/cooking" || path == "/_clara/cooking/tool" {
		if !ownerRequest {
			jsonResponse(w, 401, j.New("message", "Login required"))
			return true
		}
		h.cookingHTTP(w, r, path == "/_clara/cooking/tool")
		return true
	}
	if path == "/_clara/domains" || path == "/_clara/domains/file" {
		if !ownerRequest {
			jsonResponse(w, 401, j.New("message", "Login required"))
			return true
		}
		if path == "/_clara/domains/file" {
			h.privateFile(w, r)
			return true
		}
		if r.Method != "POST" {
			jsonResponse(w, 405, j.New("error", "Method not allowed"))
			return true
		}
		input, err := body(r)
		if err != nil {
			jsonResponse(w, 400, j.New("error", err.Error()))
			return true
		}
		conversation, _ := input.Get("request").(*j.Object)
		if input.Get("domain") == "media-processing" || input.Get("domain") == "media-codec" || input.Get("domain") == "audio-publication" || input.Get("domain") == "tool" || retainedWrite(input) || input.Get("domain") == "conversations" && conversation.Get("executionHost") == "" {
			if err := h.restoreObservations(r.Context()); err != nil {
				jsonResponse(w, 503, j.New("error", err.Error()))
				return true
			}
		}

		admitted := false
		if r.Header.Get("X-Clara-Agenda-Admission") == "1" {
			admit := func() {
				if admitted {
					return
				}
				admitted = true
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(200)
				_ = http.NewResponseController(w).Flush()
			}
			r = r.WithContext(context.WithValue(r.Context(), agendaAdmissionKey{}, admit))
		}
		var reply *j.Object
		if input.Get("domain") == "configure" {
			reply = h.Configure(context.WithoutCancel(r.Context()), input)
		} else {
			reply = h.privateRequest(r.Context(), input)
		}
		safe, numbers := j.EncodeSpecialNumbers(reply)
		safe.(*j.Object).Set("numbers", numbers)
		if admitted {
			_, _ = w.Write(j.Encode(j.New("value", safe)))
		} else {
			jsonResponse(w, 200, j.New("value", safe))
		}
		return true
	}
	if user == "" {
		jsonResponse(w, 401, j.New("message", "Login required"))
		return true
	}
	if r.Method == "HEAD" {
		r = r.Clone(r.Context())
		r.Method = "GET"
	}
	if err := h.restoreObservations(r.Context()); err != nil {
		jsonResponse(w, 503, j.New("message", err.Error()))
		return true
	}
	if _, err := h.sourceRoot(nil); err != nil {
		jsonResponse(w, 503, j.New("message", err.Error()))
		return true
	}
	if path != "/api/chat/attachments" && (r.Method == "POST" || r.Method == "PUT" || r.Method == "PATCH" || r.Method == "DELETE") {
		const limit = 50 * 1024 * 1024
		if r.ContentLength > limit {
			jsonResponse(w, 413, j.New("message", "Payload Too Large"))
			return true
		}
		r.Body = http.MaxBytesReader(w, r.Body, limit)
	}
	if r.Method+" "+path == "GET /api/files/raw" {
		if err := h.rememberObservations(context.WithoutCancel(r.Context())); err != nil {
			jsonResponse(w, 503, j.New("message", err.Error()))
			return true
		}
		h.rawFile(w, r, user)
		return true
	}
	if inspectorPath(path) || path == "/api/system/gpu-power" || sessionContextPath(path) || path == "/api/system/metrics" || strings.HasPrefix(path, "/api/sessions/") && strings.HasSuffix(path, "/compaction") {
		w.Header().Set("Cache-Control", "no-store")
	}
	var status int
	var value any
	var err error
	if displayPath(path) {
		var streamed bool
		status, value, err, streamed = h.displayHTTP(w, r, user)
		if streamed {
			return true
		}
	} else if audioPath(path) {
		var streamed bool
		status, value, err, streamed = h.audioHTTP(w, r, user)
		if streamed {
			return true
		}
	} else if memoryPath(path) {
		status, value, err = h.memoryHTTP(r, user)
	} else if sessionContextPath(path) {
		status, value, err = h.sessionContextHTTP(r, user)
	} else if playbookApplicationPath(path) {
		var streamed bool
		status, value, err, streamed = h.playbookHTTP(w, r, user)
		if streamed {
			return true
		}
	} else if generationPath(path) {
		status, value, err = h.generationHTTP(w, r, user)
	} else if mediaPath(path) {
		var streamed bool
		status, value, err, streamed = h.mediaHTTP(w, r, user)
		if streamed {
			return true
		}
	} else if postChat {
		err = h.postChatHTTP(w, r, user)
		if err == nil {
			return true
		}
	} else {
		status, value, err = h.route(r, user)
	}
	if err == nil && notificationPath(path) && (r.Method == "GET" || r.Method == "POST") {
		w.Header().Set("Cache-Control", "no-store")
	}

	if mirrorError := h.rememberObservations(context.WithoutCancel(r.Context())); mirrorError != nil {
		status, value, err = 503, nil, failure{503, mirrorError.Error()}
	}
	if err != nil {
		var problem failure
		if errors.As(err, &problem) {
			status = problem.status
		} else {
			status = 500
			err = errors.New("Internal Server Error")
		}
		value = j.New("message", err.Error())
	}
	if err == nil && playbookApplicationPath(path) && value == nil && (status == 204 || status == 404) {
		w.WriteHeader(status)
		return true
	}
	jsonResponse(w, status, value)
	return true
}

func (h *Handler) route(r *http.Request, user string) (int, any, error) {
	if chatQueuePath(r.URL.Path) {
		return h.chatQueueHTTP(r, user)
	}
	if playbookEditorPath(r.URL.Path) {
		return h.playbookEditorHTTP(r, user)
	}
	if r.URL.Path == "/api/chat-embeddings/index" {
		if r.Method+" "+r.URL.Path != "POST /api/chat-embeddings/index" {
			return notFound()
		}
		return 0, nil, failure{410, "Chat history is searched directly from Markdown files; embedding indexes are no longer used"}
	}
	if inspectorPath(r.URL.Path) {
		return h.inspectorHTTP(r)
	}
	if inspectionPath(r.URL.Path) {
		return h.inspectionHTTP(r, user)
	}
	if automationPath(r.URL.Path) {
		return h.automationHTTP(r, user)
	}
	if notificationPath(r.URL.Path) {
		return h.notificationRoute(r, user)
	}
	if conversationRoutePath(r.URL.Path) {
		return h.conversationRoute(r, user)
	}
	path := r.URL.Path
	if segment, found := strings.CutPrefix(path, "/api/skills/"); found && segment != "" && !strings.Contains(segment, "/") {
		path = "/api/skills/[id]"
	}
	if agendaPath(path) {
		return h.agendaHTTP(r, user)
	}
	switch r.Method + " " + path {
	case "GET /api/diagnostics":
		value, err := h.diagnostics(r.Context(), user)
		return 200, value, err
	case "GET /api/system/metrics":
		value, err := h.systemMetrics(r.Context(), user)
		return 200, value, err
	case "GET /api/agents", "GET /api/skills", "POST /api/skills", "GET /api/skills/[id]", "PUT /api/skills/[id]", "DELETE /api/skills/[id]":
		return h.instructionRoute(r)
	case "GET /api/identity", "PUT /api/identity", "GET /api/identity/versions", "POST /api/identity/restore":
		return h.identityRoute(r, user)
	case "GET /api/settings", "POST /api/settings/device", "POST /api/settings/device/normalize", "POST /api/settings/user-preferences", "GET /api/settings/model-templates", "POST /api/settings/model-templates", "GET /api/settings/compaction/models":
		return h.settingsRoute(r, user)
	case "GET /api/files", "POST /api/files", "GET /api/files/content", "PUT /api/files/content", "POST /api/files/upload":
		return h.fileRoute(r, user)
	default:
		return notFound()
	}
}

func (h *Handler) instruction(q instructions.Request) (any, error) {
	q.CoreRoot, q.OverlayRoot = filepath.Join(h.appRoot, "data"), h.root
	if q.Op == "list-agents" || q.Op == "resolve-agent" {
		reply := h.agentApplication(q)
		return reply.Get("result"), nativeError(stringValue(reply.Get("error")), 500)
	}
	reply := h.instructions.Call(q)
	status := 500
	if reply.InputError {
		status = 400
	}
	return reply.Result, nativeError(reply.Error, status)
}

func (h *Handler) identityRequest(user string) identity.Request {
	return identity.Request{UsersRoot: filepath.Join(h.root, "users"), User: user, DefaultUser: h.defaultUser}
}

func identityResult(reply identity.Reply) (any, error) {
	status := 500
	switch reply.Code {
	case "IDENTITY_CONFLICT":
		status = 409
	case "IDENTITY_INPUT", "SOUL_VALIDATION":
		status = 400
	}
	return reply.Result, nativeError(reply.Error, status)
}

func notFound() (int, any, error) { return 404, nil, failure{404, "Not found"} }

func skillInput(value *j.Object, id, fallback string) (map[string]any, error) {
	input := map[string]any{}
	for _, field := range []string{"name", "description", "content"} {
		text := ""
		if value.Get(field) != nil {
			var err error
			text, err = requireText(value.Get(field), field)
			if err != nil {
				return nil, err
			}
		}
		if strings.TrimSpace(text) == "" {
			if field == "name" {
				text = id
			} else if field == "content" {
				text = fallback
			}
		}
		input[field] = strings.TrimSpace(text)
	}
	disabled := value.Get("disabled")
	if disabled != nil {
		if _, ok := disabled.(bool); !ok {
			return nil, failure{400, "disabled must be a boolean"}
		}
	}
	input["disabled"] = disabled == true
	return input, nil
}

func (h *Handler) instructionRoute(r *http.Request) (int, any, error) {
	path := r.URL.Path
	if path == "/api/agents" {
		if r.Method != "GET" {
			return notFound()
		}
		value, err := h.instruction(instructions.Request{Op: "list-agents"})
		return 200, value, err
	}
	if path == "/api/skills" {
		switch r.Method {
		case "GET":
			value, err := h.instruction(instructions.Request{Op: "skill-records"})
			return 200, value, err
		case "POST":
			value, err := body(r)
			if err != nil {
				return 0, nil, err
			}
			name := "skill"
			for _, key := range []string{"name", "id"} {
				if value.Get(key) != nil {
					text, err := requireText(value.Get(key), key)
					if err != nil {
						return 0, nil, err
					}
					if strings.TrimSpace(text) != "" {
						name = strings.TrimSpace(text)
					}
				}
			}
			records, err := h.instruction(instructions.Request{Op: "skill-records"})
			if err != nil {
				return 0, nil, err
			}
			ids := []string{}
			for _, skill := range records.([]map[string]any) {
				id, ok := skill["id"].(string)
				if !ok {
					id, _ = skill["name"].(string)
				}
				ids = append(ids, id)
			}
			id, err := instructions.UniqueID(name, ids)
			if err != nil {
				return 0, nil, err
			}
			input, err := skillInput(value, id, "# New Skill\n\nDescribe when and how to use this skill.")
			if err != nil {
				return 0, nil, err
			}
			saved, err := h.instruction(instructions.Request{Op: "save-skill", ID: id, Input: input})
			return 201, saved, err
		default:
			return notFound()
		}
	}
	segment := strings.TrimPrefix(path, "/api/skills/")
	if segment == "" || strings.Contains(segment, "/") {
		return notFound()
	}
	if decoded, err := url.PathUnescape(segment); err == nil && utf8.ValidString(decoded) {
		segment = decoded
	}
	id, err := instructions.SanitizeID(segment)
	if err != nil {
		return 0, nil, err
	}
	switch r.Method {
	case "GET":
		records, err := h.instruction(instructions.Request{Op: "skill-records"})
		if err != nil {
			return 0, nil, err
		}
		for _, skill := range records.([]map[string]any) {
			if skill["id"] == id {
				return 200, skill, nil
			}
		}
		return 0, nil, failure{404, "Skill not found"}
	case "PUT":
		value, err := body(r)
		if err != nil {
			return 0, nil, err
		}
		input, err := skillInput(value, id, "")
		if err != nil {
			return 0, nil, err
		}
		saved, err := h.instruction(instructions.Request{Op: "save-skill", ID: id, Input: input})
		return 200, saved, err
	case "DELETE":
		op := "delete-skill"
		if r.URL.Query().Get("reset") == "1" {
			op = "reset-skill"
		}
		value, err := h.instruction(instructions.Request{Op: op, ID: id})
		return 200, value, err
	default:
		return notFound()
	}
}

func (h *Handler) identityRoute(r *http.Request, user string) (int, any, error) {
	q := h.identityRequest(user)
	path := r.URL.Path
	if r.Method == "GET" && path == "/api/identity" {
		q.Op = "snapshot"
		value, err := identityRead(q)
		return 200, value, err
	}
	if r.Method == "GET" && path == "/api/identity/versions" {
		q.Target = r.URL.Query().Get("target")
		if q.Target != "soul" && q.Target != "user" {
			return 0, nil, failure{400, "target must be 'soul' or 'user'"}
		}
		q.Op = "list"
		versions, err := identityRead(q)
		if err != nil {
			return 0, nil, err
		}
		q.Op = "next"
		next, err := identityResult(identity.Run(q))
		return 200, map[string]any{"versions": versions, "nextVersion": next}, err
	}
	if path == "/api/identity" && r.Method == "PUT" {
		value, err := body(r)
		if err != nil {
			return 0, nil, err
		}
		mutations := []identity.Request{}
		expected, _ := value.Get("expectedVersions").(*j.Object)
		for _, target := range []string{"soul", "user"} {
			if !value.Has(target) {
				continue
			}
			starting := expected.Get(target)
			if !nonnegativeInteger(starting) {
				return 0, nil, failure{409, "Reload identity before saving; a starting version is required"}
			}
			mutation := identity.Request{Action: "save", Target: target, Content: value.Get(target), Expected: starting}
			if target == "soul" {
				if _, text := mutation.Content.(string); !text {
					mutation.Action = "save-definition"
					if err := decode(mutation.Content, &mutation.Definition); err != nil {
						return 0, nil, err
					}
				}
			} else if _, text := mutation.Content.(string); !text {
				return 0, nil, failure{400, "Provide a SOUL definition and/or USER text"}
			}
			mutations = append(mutations, mutation)
		}
		if len(mutations) == 0 {
			return 0, nil, failure{400, "Provide a SOUL definition and/or USER text"}
		}
		result, err := identityResult(h.mutateIdentity(r.Context(), q, mutations))
		if err != nil {
			return 0, nil, err
		}
		versions := j.New()
		for i, revision := range result.([]any) {
			versions.Set(mutations[i].Target, revision.(*identity.Revision).Version)
		}
		return 200, j.New("ok", true, "versions", versions), nil
	}
	if path == "/api/identity/restore" && r.Method == "POST" {
		value, err := body(r)
		if err != nil {
			return 0, nil, err
		}
		target := stringValue(value.Get("target"))
		if target != "soul" && target != "user" {
			return 0, nil, failure{400, "target must be 'soul' or 'user'"}
		}
		if !nonnegativeInteger(value.Get("version")) || j.Number(value.Get("version")) == float64(0) {
			return 0, nil, failure{400, "version must be a positive integer"}
		}
		if !nonnegativeInteger(value.Get("expectedVersion")) {
			return 0, nil, failure{409, "Reload identity before restoring; a starting version is required"}
		}
		_, err = identityResult(h.mutateIdentity(r.Context(), q, []identity.Request{{Action: "restore", Target: target, Version: value.Get("version"), Expected: value.Get("expectedVersion")}}))
		return 200, j.New("ok", true), err
	}
	return notFound()
}

func nonnegativeInteger(value any) bool {
	if value == nil {
		return false
	}
	switch value.(type) {
	case string:
		if strings.TrimSpace(value.(string)) == "" {
			return false
		}
	case float64:
	default:
		return false
	}
	value = j.Number(value)
	n, ok := value.(float64)
	return ok && n >= 0 && n <= 9007199254740991 && n == float64(int64(n))
}

func agendaPath(path string) bool {
	return path == "/api/events" || strings.HasPrefix(path, "/api/events/") || path == "/api/todos" || strings.HasPrefix(path, "/api/todos/") || path == "/api/calendar" || path == "/api/calendar/preview" || path == "/api/calendar/normalize" || path == "/api/calendar/sync"
}

func uuid() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6], b[8] = (b[6]&15)|64, (b[8]&63)|128
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[:4], b[4:6], b[6:8], b[8:10], b[10:])
}
