package main

import (
	"bytes"
	"strings"
	"testing"
)

func TestBrowserLibrariesRejectInstalledStoresAndSettingsWrites(t *testing.T) {
	for _, test := range []struct{ domain, request string }{
		{"workspace", `{"root":"/home/aristath/.clara","userId":"user-1","op":"list"}`},
		{"instructions", `{"coreRoot":"/home/aristath/clara/data","overlayRoot":"/home/aristath/.clara","op":"prepare-write"}`},
		{"settings", `{"op":"write-device","devicePath":"/home/aristath/.clara/shared/settings.json","value":{}}`},
		{"sounds", `{"op":"load","libraryRoot":"/home/aristath/.clara/users/user-1"}`},
	} {
		var output bytes.Buffer
		if err := runLibrary(test.domain, strings.NewReader(`{"id":1,"request":`+test.request+`}`), &output); err == nil {
			t.Fatalf("fixture accepted installed storage: %s", test.domain)
		}
		if output.Len() != 0 {
			t.Fatal("rejected request returned a success", output.String())
		}
	}
}
