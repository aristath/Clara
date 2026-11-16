package conversations

import "testing"

func TestFilePageBoundaries(t *testing.T) {
	for _, c := range []struct {
		name, text, page        string
		offset, maximum, budget float64
		end, total              float64
		next                    any
	}{
		{"unicode page", "A🌿αB", "🌿α", 1, 2, 1030, 3, 4, float64(3)},
		{"unicode byte budget", "A🌿αB", "🌿", 1, 2, 1029, 2, 4, float64(2)},
		{"end of file", "A🌿αB", "", 4, 2, 1024, 4, 4, nil},
		{"past end of file", "A🌿αB", "", 99, 2, 1024, 99, 4, nil},
		{"empty file", "", "", 0, 1, 1024, 0, 0, nil},
		{"unpaired surrogate", fromUnits([]uint16{0xd800, 'a', 0xdfff}), fromUnits([]uint16{0xd800}), 0, 3, 1027, 1, 3, float64(1)},
		{"invalid UTF-8", string([]byte{0xff, 'a'}), string([]byte{0xff}), 0, 2, 1027, 1, 2, float64(1)},
	} {
		t.Run(c.name, func(t *testing.T) {
			got, err := FilePage(c.text, c.offset, c.maximum, c.budget)
			if err != nil {
				t.Fatal(err)
			}
			want := New("text", c.page, "offset", c.offset, "endOffset", c.end, "totalCharacters", c.total, "nextOffset", c.next)
			if string(Encode(got)) != string(Encode(want)) {
				t.Fatalf("got %s; want %s", Encode(got), Encode(want))
			}
		})
	}
}

func TestFilePageErrors(t *testing.T) {
	for _, c := range []struct {
		text                    string
		offset, maximum, budget float64
		message                 string
	}{
		{"text", -1, 1, 2000, "Invalid file page"},
		{"text", 0.5, 1, 2000, "Invalid file page"},
		{"text", 0, 0, 2000, "Invalid file page"},
		{"text", 0, 16001, 2000, "Invalid file page"},
		{"αa", 0, 2, 1025, "File read budget is too small"},
		{"a", 0, 1, 1024, "File read budget is too small"},
	} {
		_, err := FilePage(c.text, c.offset, c.maximum, c.budget)
		if err == nil || err.Error() != c.message {
			t.Fatalf("page %q at %v: got %v; want %s", c.text, c.offset, err, c.message)
		}
	}
}
