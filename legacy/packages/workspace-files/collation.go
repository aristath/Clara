package workspacefiles

import (
	"fmt"
	"sync"
	"unsafe"

	j "github.com/aristath/go-storage/jsonvalue"
	"github.com/ebitengine/purego"
)

// ICU 78 is the deployed Node 24 collation dependency. Loading the host library
// directly keeps Go independent of the toolbox's older ICU and build headers.
// No replacement character weights or application collation tables are needed.
type icuFunctions struct {
	open      func(string, *int32) uintptr
	close     func(uintptr)
	compare   func(uintptr, *uint16, int32, *uint16, int32) int32
	attribute func(uintptr, int32, int32, *int32)
}

var icu struct {
	sync.Mutex
	functions *icuFunctions
}

type localeOrder struct {
	functions *icuFunctions
	collator  uintptr
	status    int32
}

// NewLocaleOrder shares the deployed JavaScript locale ordering with native callers.
func NewLocaleOrder() (*localeOrder, error) {
	icu.Lock()
	defer icu.Unlock()
	if icu.functions == nil {
		library, err := purego.Dlopen("libicui18n.so.78", purego.RTLD_NOW|purego.RTLD_LOCAL)
		if err != nil {
			return nil, fmt.Errorf("Filename ordering unavailable: %w", err)
		}
		f := &icuFunctions{}
		for symbol, target := range map[string]any{"ucol_open_78": &f.open, "ucol_close_78": &f.close, "ucol_strcoll_78": &f.compare, "ucol_setAttribute_78": &f.attribute} {
			address, err := purego.Dlsym(library, symbol)
			if err != nil {
				_ = purego.Dlclose(library)
				return nil, fmt.Errorf("Filename ordering unavailable: %w", err)
			}
			purego.RegisterFunc(target, address)
		}
		// Keep the successful library handle loaded for this process. Failed loads
		// remain retryable so repairing the runtime dependency restores listings.
		icu.functions = f
	}
	order := &localeOrder{functions: icu.functions}
	order.collator = order.functions.open("en_US", &order.status)
	// Compare canonically equivalent names as localeCompare does:
	// UCOL_NORMALIZATION_MODE=4, UCOL_ON=17.
	if order.collator != 0 {
		order.functions.attribute(order.collator, 4, 17, &order.status)
	}
	if err := order.Err(); err != nil || order.collator == 0 {
		order.Close()
		return nil, fmt.Errorf("Filename ordering unavailable: ICU error %d", order.status)
	}
	return order, nil
}
func (o *localeOrder) Close() {
	if o.collator != 0 {
		o.functions.close(o.collator)
		o.collator = 0
	}
}
func (o *localeOrder) CompareString(left, right string) int {
	a, b := j.CodeUnits(left), j.CodeUnits(right)
	return int(o.functions.compare(o.collator, unsafe.SliceData(a), int32(len(a)), unsafe.SliceData(b), int32(len(b))))
}
func (o *localeOrder) Err() error {
	if o.status > 0 {
		return fmt.Errorf("Filename ordering unavailable: ICU error %d", o.status)
	}
	return nil
}
