package sounds

import (
	"bytes"
	"context"
	"fmt"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

func scope(t *testing.T) *j.Object {
	t.Helper()
	root := t.TempDir()
	library := filepath.Join(root, "library")
	mustTest(t, os.MkdirAll(filepath.Join(library, "expressions"), 0700))
	for _, filename := range []string{"v1-laugh-short-01.opus", "v1-laugh-short-02.opus"} {
		data, err := os.ReadFile(filepath.Join("../../data/female-sounds/expressions", filename))
		mustTest(t, err)
		mustTest(t, os.WriteFile(filepath.Join(library, "expressions", filename), data, 0600))
	}
	return j.New("userDir", filepath.Join(root, "profile"), "libraryRoot", library)
}
func mustTest(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
func call(t *testing.T, q *j.Object, op string, args ...any) *j.Object {
	t.Helper()
	reply := Run(context.Background(), q.Copy().Merge(j.New("op", op)).Merge(j.New(args...)))
	if reply.Has("error") {
		t.Fatalf("%s: %v", op, reply.Get("error"))
	}
	return reply
}
func catalogInput(t *testing.T) any { return j.Clone(obj(fixture(t).Get("io")).Get("input")) }
func plan(t *testing.T, q *j.Object) *j.Object {
	return obj(call(t, q, "prepare-save", "value", catalogInput(t)).Get("result"))
}
func TestPublicationFailuresAndWorkerIndependentReplay(t *testing.T) {
	for _, phase := range []string{"file", "directory"} {
		t.Run(phase, func(t *testing.T) {
			q := scope(t)
			p := plan(t, q)
			s := newStore(q)
			flushes := 0
			s.write = func(path string, data []byte, _ bool) (bool, error) {
				return storage.AtomicWrite(path, data, storage.Rename, func(file *os.File) error {
					flushes++
					if phase == "file" && flushes == 1 || phase == "directory" && flushes == 2 {
						return syscall.ENOSPC
					}
					return file.Sync()
				})
			}
			_, published, err := s.publish(p)
			if err == nil || published != (phase == "directory") {
				t.Fatalf("unexpected boundary: %v %v", published, err)
			}
			path := filepath.Join(str(q.Get("userDir")), "sound-library.json")
			_, statErr := os.Stat(path)
			if (statErr == nil) != published {
				t.Fatal("publication outcome disagrees with visible record")
			}
			saved, applied, err := newStore(q).publish(p)
			mustTest(t, err)
			if !applied || !j.DeepEqual(saved, p.Get("result")) {
				t.Fatal("replacement worker lost fixed publication")
			}
			before, err := os.Stat(path)
			mustTest(t, err)
			_, _, err = newStore(q).publish(p)
			mustTest(t, err)
			after, err := os.Stat(path)
			mustTest(t, err)
			if before.ModTime() != after.ModTime() {
				t.Fatal("replay rewrote already published catalog")
			}
		})
	}
}
func TestCompetingPublicationPreservesNewerCatalogAndInventory(t *testing.T) {
	q := scope(t)
	first := plan(t, q)
	second := obj(j.Clone(first))
	changed := strings.Replace(str(second.Get("after")), "A public loop", "A newer public loop", 1)
	second.Set("after", changed)
	call(t, q, "publish", "plan", first)
	_, applied, err := newStore(q).publish(second)
	if applied || err == nil || !strings.Contains(err.Error(), "changed") {
		t.Fatal("stale publication overwrote another edit")
	}
	fresh := scope(t)
	pending := plan(t, fresh)
	mustTest(t, os.WriteFile(filepath.Join(str(fresh.Get("libraryRoot")), "new.opus"), []byte("new inventory entry"), 0600))
	_, applied, err = newStore(fresh).publish(pending)
	if applied || err == nil || !strings.Contains(err.Error(), "recordings changed") {
		t.Fatal("changed inventory was accepted")
	}
}
func TestKnownCatalogAndDirectoryCannotBecomeFreshDefaults(t *testing.T) {
	q := scope(t)
	p := plan(t, q)
	published := call(t, q, "publish", "plan", p)
	q.Set("state", published.Get("state"))
	path := filepath.Join(str(q.Get("userDir")), "sound-library.json")
	mustTest(t, os.Remove(path))
	reply := Run(context.Background(), q.Copy().Merge(j.New("op", "load")))
	if !strings.Contains(str(reply.Get("error")), "unavailable") {
		t.Fatal("lost catalog became fresh defaults")
	}
	mustTest(t, os.WriteFile(path, []byte(str(p.Get("after"))), 0600))
	original := str(q.Get("userDir")) + "-original"
	mustTest(t, os.Rename(str(q.Get("userDir")), original))
	mustTest(t, os.Mkdir(str(q.Get("userDir")), 0700))
	reply = Run(context.Background(), q.Copy().Merge(j.New("op", "load")))
	if !strings.Contains(str(reply.Get("error")), "directory changed") {
		t.Fatalf("replacement profile admitted: %s", j.Encode(reply))
	}
	mustTest(t, os.Remove(str(q.Get("userDir"))))
	mustTest(t, os.Rename(original, str(q.Get("userDir"))))
	call(t, q, "load")
}
func TestRetainedPlanDoesNotForgetObservedPublication(t *testing.T) {
	q := scope(t)
	p := plan(t, q)
	reply := call(t, q, "publish", "plan", p)
	q.Set("state", reply.Get("state"))
	path := filepath.Join(str(q.Get("userDir")), "sound-library.json")
	mustTest(t, os.Remove(path))
	result := Run(context.Background(), q.Copy().Merge(j.New("op", "publish", "plan", p)))
	if !strings.Contains(str(result.Get("error")), "unavailable") {
		t.Fatal("retained first-save plan recreated an observed missing record")
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("missing record was silently replaced")
	}
}

func TestLibraryReplacementAndMalformedProfilesStayIsolated(t *testing.T) {
	q := scope(t)
	loaded := call(t, q, "load")
	q.Set("libraryState", loaded.Get("library"))
	root := str(q.Get("libraryRoot"))
	mustTest(t, os.Rename(root, root+"-original"))
	mustTest(t, os.Mkdir(root, 0700))
	reply := Run(context.Background(), q.Copy().Merge(j.New("op", "load")))
	if !strings.Contains(str(reply.Get("error")), "directory changed") {
		t.Fatal("replaced library became empty inventory")
	}
	mustTest(t, os.Remove(root))
	mustTest(t, os.Rename(root+"-original", root))
	mustTest(t, os.Mkdir(str(q.Get("userDir")), 0700))
	path := filepath.Join(str(q.Get("userDir")), "sound-library.json")
	mustTest(t, os.WriteFile(path, []byte("damaged"), 0600))
	reply = Run(context.Background(), q.Copy().Merge(j.New("op", "load")))
	if !reply.Has("error") {
		t.Fatal("malformed catalog accepted")
	}
	other := q.Copy().Merge(j.New("userDir", str(q.Get("userDir"))+"-other"))
	call(t, other, "load")
	bytes, err := os.ReadFile(path)
	mustTest(t, err)
	if string(bytes) != "damaged" {
		t.Fatal("read repaired by overwriting damaged data")
	}
}
func TestUnknownCatalogMetadataSurvivesEdits(t *testing.T) {
	q := scope(t)
	p := plan(t, q)
	call(t, q, "publish", "plan", p)
	value, err := j.Decode([]byte(str(p.Get("after"))))
	mustTest(t, err)
	raw := obj(value)
	raw.Set("future", j.New("keep", false))
	for _, v := range obj(raw.Get("labels")).Values() {
		obj(v).Set("futureLabel", 0)
	}
	obj(arr(raw.Get("presets"))[0]).Set("futurePreset", "")
	path := filepath.Join(str(q.Get("userDir")), "sound-library.json")
	mustTest(t, os.WriteFile(path, j.Encode(raw), 0600))
	catalog := call(t, q, "load").Get("result")
	next := call(t, q, "prepare-save", "value", catalog).Get("result")
	call(t, q, "publish", "plan", next)
	data, err := os.ReadFile(path)
	mustTest(t, err)
	v, err := j.Decode(data)
	mustTest(t, err)
	out := obj(v)
	if !j.DeepEqual(out.Get("future"), raw.Get("future")) || obj(arr(out.Get("presets"))[0]).Get("futurePreset") != "" {
		t.Fatal("future metadata discarded")
	}
	for _, v := range obj(out.Get("labels")).Values() {
		if obj(v).Get("futureLabel") != float64(0) {
			t.Fatal("label metadata discarded")
		}
	}
	info, err := os.Stat(path)
	mustTest(t, err)
	if info.Mode().Perm() != 0600 {
		t.Fatal("catalog publication lost private permissions")
	}
}
func TestPrivateLoopManifestAndPublicationReplay(t *testing.T) {
	q := scope(t)
	input := catalogInput(t)
	call(t, q, "publish", "plan", call(t, q, "prepare-save", "value", input).Get("result"))
	prepared := obj(call(t, q, "prepare-default", "filename", "sfx:public").Get("result"))
	p := obj(prepared.Get("plan"))
	result := obj(call(t, q, "publish-loop", "plan", p).Get("result"))
	data, err := os.ReadFile(str(result.Get("path")))
	mustTest(t, err)
	value, err := j.Decode(data)
	mustTest(t, err)
	manifest := obj(value)
	if !obj(manifest.Get("presets")).Has("private") || len(arr(obj(manifest.Get("recordings")).Get("laugh"))) != 2 {
		t.Fatal("loop omitted private branch or takes")
	}
	if filepath.Base(str(result.Get("path"))) != digest(bytes.TrimSuffix(data, []byte("\n")))+".loop.json" {
		t.Fatal("loop cache identity differs from manifest")
	}
	call(t, q, "publish-loop", "plan", p)
}
func TestRenderingBoundsAndTemporaryFileLifecycle(t *testing.T) {
	q := scope(t)
	f := obj(fixture(t).Get("rendered"))
	catalog := f.Get("catalog")
	hash := digest([]byte(str(q.Get("userDir"))))
	performanceID := hash[:8] + "-" + hash[8:12] + "-" + hash[12:16] + "-" + hash[16:20] + "-" + hash[20:32]
	prepare := func(sequence string) *j.Object {
		return obj(call(t, q, "prepare-render", "catalog", catalog, "sequence", sequence, "choices", []any{float64(0)}, "performanceId", performanceID).Get("result"))
	}
	p := prepare("laugh")
	path := performancePath(p)
	t.Cleanup(func() { _ = os.Remove(path) })
	result := obj(call(t, q, "render-file", "plan", p).Get("result"))
	if result.Get("path") != path {
		t.Fatal("unexpected performance path")
	}
	info, err := os.Stat(path)
	mustTest(t, err)
	if info.Mode().Perm() != 0600 {
		t.Fatal("performance is not private")
	}
	call(t, q, "render-file", "plan", p)
	call(t, q, "discard-performance", "plan", p)
	call(t, q, "discard-performance", "plan", p)
	if _, err = os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("temporary performance left behind")
	}
	bounded := prepare("laugh pause-999999999s")
	reply := Run(context.Background(), q.Copy().Merge(j.New("op", "render", "plan", bounded)))
	if !strings.Contains(str(reply.Get("error")), "three minutes") {
		t.Fatalf("huge pause not bounded: %s", j.Encode(reply))
	}
}
func TestSavedAudioIsIndependentAndRejectsAliases(t *testing.T) {
	q := scope(t)
	directory := filepath.Join(str(q.Get("userDir")), "breathing-presets")
	mustTest(t, os.MkdirAll(directory, 0700))
	mustTest(t, os.WriteFile(filepath.Join(directory, "old.wav"), []byte("legacy audio"), 0600))
	mustTest(t, os.WriteFile(filepath.Join(str(q.Get("userDir")), "sound-library.json"), []byte("damaged"), 0600))
	call(t, q, "prepare-default", "filename", "old.wav")
	mustTest(t, os.Symlink(filepath.Join(directory, "old.wav"), filepath.Join(directory, "alias.wav")))
	reply := Run(context.Background(), q.Copy().Merge(j.New("op", "prepare-default", "filename", "alias.wav")))
	if !strings.Contains(str(reply.Get("error")), "unavailable") {
		t.Fatal("saved audio alias accepted")
	}
}
func TestCatalogSpecialFileDoesNotBlock(t *testing.T) {
	q := scope(t)
	mustTest(t, os.MkdirAll(str(q.Get("userDir")), 0700))
	mustTest(t, syscall.Mkfifo(filepath.Join(str(q.Get("userDir")), "sound-library.json"), 0600))
	reply := Run(context.Background(), q.Copy().Merge(j.New("op", "context")))
	if !strings.Contains(str(reply.Get("error")), "regular file") {
		t.Fatal("special catalog accepted")
	}
}

func TestDerivedAudioPublicationReportsItsVisibleOutcome(t *testing.T) {
	for _, kind := range []string{"loop", "performance"} {
		t.Run(kind, func(t *testing.T) {
			q := scope(t)
			p := plan(t, q)
			call(t, q, "publish", "plan", p)
			s := newStore(q)
			flushes := 0
			write := func(path string, data []byte, publish func(string, string) error) (bool, error) {
				return storage.AtomicWrite(path, data, publish, func(file *os.File) error {
					flushes++
					if flushes == 2 {
						return syscall.ENOSPC
					}
					return file.Sync()
				})
			}
			var prepared *j.Object
			var path string
			var published bool
			var err error
			if kind == "loop" {
				prepared = obj(call(t, q, "prepare-loop", "name", "public").Get("result"))
				path = str(prepared.Get("path"))
				s.write = func(path string, data []byte, _ bool) (bool, error) { return write(path, data, storage.Rename) }
				_, published, err = s.publishLoop(prepared)
			} else {
				hash := digest([]byte(str(q.Get("userDir"))))
				id := hash[:8] + "-" + hash[8:12] + "-" + hash[12:16] + "-" + hash[16:20] + "-" + hash[20:32]
				catalog := obj(fixture(t).Get("rendered")).Get("catalog")
				prepared = obj(call(t, q, "prepare-render", "sequence", "laugh", "catalog", catalog, "performanceId", id, "choices", []any{float64(0)}).Get("result"))
				path = performancePath(prepared)
				t.Cleanup(func() { _ = os.Remove(path) })
				s.create = func(path string, data []byte, _ os.FileMode) (bool, error) { return write(path, data, storage.Link) }
				_, published, err = s.renderFile(context.Background(), prepared)
			}
			if !published || err == nil {
				t.Fatalf("lost applied result: published=%v error=%v", published, err)
			}
			original, e := os.Stat(path)
			mustTest(t, e)
			if kind == "loop" {
				call(t, q, "publish-loop", "plan", prepared)
			} else {
				call(t, q, "render-file", "plan", prepared)
			}
			confirmed, e := os.Stat(path)
			mustTest(t, e)
			if original.ModTime() != confirmed.ModTime() {
				t.Fatal("derived artifact replay rewrote published file")
			}
			if kind == "performance" {
				call(t, q, "discard-performance", "plan", prepared)
			}
		})
	}
}
func TestMalformedPreparedPauseReturnsAnError(t *testing.T) {
	q := scope(t)
	catalog := obj(fixture(t).Get("rendered")).Get("catalog")
	p := obj(call(t, q, "prepare-render", "catalog", catalog, "sequence", "laugh", "choices", []any{float64(0)}).Get("result"))
	p.Set("sequence", "pause--1ms laugh")
	reply := Run(context.Background(), q.Copy().Merge(j.New("op", "render", "plan", p)))
	if !strings.Contains(str(reply.Get("error")), "Invalid pause") {
		t.Fatal("malformed plan did not return an actionable error")
	}
}

func TestRepeatedPresetGraphStaysCompressedUntilRendering(t *testing.T) {
	q := scope(t)
	catalog := obj(j.Clone(obj(fixture(t).Get("rendered")).Get("catalog")))
	presets := []any{j.New("name", "part-0", "sequence", "laugh", "enabled", true, "loop", true)}
	for i := 1; i <= 30; i++ {
		child := fmt.Sprintf("part-%d", i-1)
		presets = append(presets, j.New("name", fmt.Sprintf("part-%d", i), "sequence", child+" "+child, "enabled", true, "loop", true))
	}
	catalog.Set("presets", presets)
	prepared := obj(call(t, q, "prepare-render", "catalog", catalog, "sequence", "part-30").Get("result"))
	if len(j.Encode(prepared)) > 100000 {
		t.Fatal("prepared graph expanded instead of retaining the vocabulary")
	}
	loop := obj(call(t, q, "prepare-loop", "catalog", catalog, "name", "part-30").Get("result"))
	if len(str(loop.Get("after"))) > 100000 {
		t.Fatal("loop preparation expanded the playback graph")
	}
	reply := Run(context.Background(), q.Copy().Merge(j.New("op", "render", "plan", prepared)))
	if !strings.Contains(str(reply.Get("error")), "three minutes") {
		t.Fatalf("expanded render did not stop at the foreground limit: %s", j.Encode(reply))
	}
}

func TestPreparedRandomDrawsSurviveWorkerReplacement(t *testing.T) {
	q := scope(t)
	catalog := obj(fixture(t).Get("rendered")).Get("catalog")
	prepared := call(t, q, "prepare-render", "catalog", catalog, "sequence", "laugh laugh laugh laugh").Get("result")
	first := call(t, q, "render", "plan", prepared).Get("result")
	second := call(t, q, "render", "plan", prepared).Get("result")
	if !j.DeepEqual(first, second) {
		t.Fatal("replacement worker changed the prepared audio or timeline")
	}
}

func TestSoundConfirmationDoesNotMistakeUnsavedDefaultsForPublication(t *testing.T) {
	q := scope(t)
	catalog := call(t, q, "load").Get("result")
	reply := call(t, q, "confirm-catalog", "value", catalog)
	result := obj(reply.Get("result"))
	if result.Get("matched") != false {
		t.Fatal("unpublished defaults became a saved outcome", string(j.Encode(result)))
	}
	if _, err := os.Stat(filepath.Join(str(q.Get("userDir")), "sound-library.json")); !os.IsNotExist(err) {
		t.Fatal("confirmation initialized a missing catalog", err)
	}
}
