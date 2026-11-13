package chatcontext

import (
	"fmt"
	"math"
	"runtime"
	"sync"

	j "github.com/aristath/go-storage/jsonvalue"
	"github.com/ebitengine/purego"
)

type wordFunctions struct {
	open   func(int32, string, *uint16, int32, *int32) uintptr
	close  func(uintptr)
	next   func(uintptr) int32
	status func(uintptr) int32
}

var wordICU struct {
	sync.Mutex
	functions *wordFunctions
}

func wordBoundaries() (*wordFunctions, error) {
	wordICU.Lock()
	defer wordICU.Unlock()
	if wordICU.functions != nil {
		return wordICU.functions, nil
	}
	// The host's ICU 78 is the same word-break implementation as deployed Node24.
	// Core calls this directly on the host, independent of toolbox library versions.
	library, err := purego.Dlopen("libicuuc.so.78", purego.RTLD_NOW|purego.RTLD_LOCAL)
	if err != nil {
		return nil, fmt.Errorf("Context word boundaries unavailable: %w", err)
	}
	f := &wordFunctions{}
	for symbol, target := range map[string]any{"ubrk_open_78": &f.open, "ubrk_close_78": &f.close, "ubrk_next_78": &f.next, "ubrk_getRuleStatus_78": &f.status} {
		address, err := purego.Dlsym(library, symbol)
		if err != nil {
			_ = purego.Dlclose(library)
			return nil, fmt.Errorf("Context word boundaries unavailable: %w", err)
		}
		purego.RegisterFunc(target, address)
	}
	wordICU.functions = f
	return f, nil
}

// CompactWordCount preserves Intl.Segmenter's word-like boundaries and stops at
// the existing eligibility threshold; full word counts are never used by policy.
func CompactWordCount(segments []any) (int, error) {
	f, err := wordBoundaries()
	if err != nil {
		return 0, err
	}
	count := 0
	for _, raw := range segments {
		segment := object(raw)
		if segment.Get("type") != "text" {
			continue
		}
		units := j.CodeUnits(text(segment.Get("text")))
		if len(units) == 0 {
			continue
		}
		if len(units) > math.MaxInt32 {
			return count, fmt.Errorf("Context text exceeds ICU's signed 32-bit string length")
		}
		err := func() error {
			var pinned runtime.Pinner
			pinned.Pin(&units[0])
			defer pinned.Unpin()
			var status int32
			iterator := f.open(1, "en_US", &units[0], int32(len(units)), &status)
			if iterator != 0 {
				defer f.close(iterator)
			}
			if iterator == 0 || status > 0 {
				return fmt.Errorf("Context word boundaries unavailable: ICU error %d", status)
			}
			for f.next(iterator) != -1 {
				if f.status(iterator) >= 100 {
					count++
					if count >= CompactWordThreshold {
						break
					}
				}
			}
			return nil
		}()
		if err != nil || count >= CompactWordThreshold {
			return count, err
		}
	}
	return count, nil
}
