package filetype

import "testing"

func TestExtensionsRetainDotfileBehavior(t *testing.T) {
	for name, want := range map[string]string{".gitignore": "", "..": "", "...": ".", "photo.JPG": ".jpg", "a.tar.gz": ".gz", ".hidden.json": ".json"} {
		if got := ExtensionOf(name); got != want {
			t.Errorf("%s: %s != %s", name, got, want)
		}
	}
}

func TestImageFactsIncludePhoneFormats(t *testing.T) {
	for _, row := range []struct{ name, mime, ext string }{{"photo.HEIC", "image/heic", ".heic"}, {"photo.heif", "image/heif", ".heif"}, {"photo.jpeg", "image/jpeg", ".jpg"}, {"photo.png", "image/png", ".png"}} {
		if MIME(row.name) != row.mime || Extension(row.mime) != row.ext {
			t.Fatal(row)
		}
	}
	if ExtensionOf(".env") != "" || MIME("unknown.bin") != "" {
		t.Fatal("changed unknown/dotfile behavior")
	}
}
