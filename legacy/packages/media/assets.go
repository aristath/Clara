package media

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"github.com/aristath/go-media/filetype"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"golang.org/x/text/collate"
	"golang.org/x/text/language"
	"io"
	"os"
	"path/filepath"
	"sort"
	"syscall"
	"time"
	"unicode/utf8"
)

type AssetNotFoundError struct{ ID string }

func (e *AssetNotFoundError) Error() string { return fmt.Sprintf("Asset '%s' not found", e.ID) }
func (e *AssetNotFoundError) Unwrap() error { return os.ErrNotExist }

func Extension(mime string) string { return filetype.Extension(mime) }
func Sniff(data []byte) any {
	if len(data) >= 4 && bytes.Equal(data[:4], []byte{0x89, 'P', 'N', 'G'}) {
		return "image/png"
	}
	if len(data) >= 3 && bytes.Equal(data[:3], []byte{0xff, 0xd8, 0xff}) {
		return "image/jpeg"
	}
	if len(data) >= 6 && (string(data[:6]) == "GIF87a" || string(data[:6]) == "GIF89a") {
		return "image/gif"
	}
	if len(data) >= 12 && string(data[:4]) == "RIFF" && string(data[8:12]) == "WEBP" {
		return "image/webp"
	}
	if len(data) >= 12 && string(data[4:8]) == "ftyp" {
		for i := 8; i+4 <= min(len(data), 64); i += 4 {
			switch string(data[i : i+4]) {
			case "avif", "avis":
				return "image/avif"
			case "heic", "heix", "hevc", "hevx":
				return "image/heic"
			case "mif1", "msf1":
				return "image/heif"
			}
		}
	}
	return nil
}
func Dimensions(data []byte, mime string) Record {
	empty := Record{"width": nil, "height": nil}
	dims := func(w, h uint32) Record { return Record{"width": float64(w), "height": float64(h)} }
	switch mime {
	case "image/png":
		if len(data) >= 24 {
			return dims(binary.BigEndian.Uint32(data[16:]), binary.BigEndian.Uint32(data[20:]))
		}
	case "image/gif":
		if len(data) >= 10 {
			return dims(uint32(binary.LittleEndian.Uint16(data[6:])), uint32(binary.LittleEndian.Uint16(data[8:])))
		}
	case "image/jpeg":
		for offset := 2; offset+4 <= len(data); {
			if data[offset] != 0xff {
				break
			}
			marker := data[offset+1]
			length := int(binary.BigEndian.Uint16(data[offset+2:]))
			if marker >= 0xc0 && marker <= 0xc3 && offset+8 < len(data) {
				return dims(uint32(binary.BigEndian.Uint16(data[offset+7:])), uint32(binary.BigEndian.Uint16(data[offset+5:])))
			}
			offset += 2 + length
		}
	case "image/webp":
		for offset := 12; offset+8 <= len(data); {
			kind := string(data[offset : offset+4])
			size := int(binary.LittleEndian.Uint32(data[offset+4:]))
			start := offset + 8
			if size > len(data)-start {
				break
			}
			p := data[start : start+size]
			if kind == "VP8X" && size >= 10 {
				return dims(1+uint32(p[4])+(uint32(p[5])<<8)+(uint32(p[6])<<16), 1+uint32(p[7])+(uint32(p[8])<<8)+(uint32(p[9])<<16))
			}
			if kind == "VP8L" && size >= 5 && p[0] == 0x2f {
				bits := binary.LittleEndian.Uint32(p[1:])
				return dims(1+(bits&0x3fff), 1+((bits>>14)&0x3fff))
			}
			if kind == "VP8 " && size >= 10 && bytes.Equal(p[3:6], []byte{0x9d, 1, 0x2a}) {
				return dims(uint32(binary.LittleEndian.Uint16(p[6:])&0x3fff), uint32(binary.LittleEndian.Uint16(p[8:])&0x3fff))
			}
			offset = start + size + (size % 2)
		}
	}
	return empty
}

func trim(s string) string { return j.Trim(s) }
func Filename(value any) (string, error) {
	name, ok := value.(string)
	if !ok {
		return "", errors.New("filename must be a string")
	}
	name = trim(name)
	if !SafeName(name) || len(name) > 255 || !utf8.ValidString(name) {
		return "", errors.New("Filename must contain 1–255 bytes without path separators or control characters")
	}
	return name, nil
}

// Publish streams bytes to their final exclusive path and publishes metadata only
// after flushing them. It never removes bytes after metadata publication.
func (c *Catalog) Publish(input io.Reader, opts Record, now float64) (Record, error) {
	if err := c.preparePublication(opts); err != nil {
		return nil, err
	}
	root, err := c.openRoot()
	if err != nil {
		return nil, err
	}
	defer root.Close()
	return c.publish(root, input, opts, now, c.commitPublication)
}

func (c *Catalog) preparePublication(opts Record) error {
	if !SafeName(text(opts["id"])) {
		return errors.New("Invalid asset ID")
	}
	return c.prepareDirectory()
}

func (c *Catalog) prepareDirectory() error {
	if err := c.available(); err != nil {
		return err
	}
	if e := storage.MkdirAllDurable(c.Directory, 0700, syncFile); e != nil {
		return e
	}
	return c.available()
}

func (c *Catalog) publish(root *os.Root, input io.Reader, opts Record, now float64, commit func(Record, bool) error) (Record, error) {
	id := text(opts["id"])
	ext := Extension(text(opts["mimeType"]))
	if ext == "" {
		ext = filetype.ExtensionOf(text(opts["filename"]))
	}
	if ext == "" && boolean(opts["buffer"]) {
		ext = ".bin"
	}
	storageKey := id + ext
	path := filepath.Join(c.Directory, storageKey)
	f, e := storage.OpenFileInRoot(root, storageKey, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if e != nil {
		if os.IsExist(e) && boolean(opts["recover"]) {
			return c.recoverPublication(root, input, opts, now, path, storageKey, commit)
		}
		return nil, e
	}
	keep := false
	created, statErr := f.Stat()
	if statErr != nil {
		f.Close()
		return nil, statErr
	}
	defer func() {
		if !keep {
			if current, err := storage.LstatInRoot(root, storageKey); err == nil && os.SameFile(created, current) {
				_ = storage.RemoveInRoot(root, storageKey)
			}
		}
		_ = f.Close()
	}()
	hash := sha256.New()
	header := publicationHeader(opts)
	size, e := io.Copy(io.MultiWriter(f, hash, header), input)
	if e == nil {
		e = f.Sync()
	}
	if e != nil {
		return nil, e
	}
	r := assetRecord(opts, storageKey, Dimensions(header.data, text(opts["mimeType"])), size, hex.EncodeToString(hash.Sum(nil)), now)
	e = commit(r, false)
	var published *PublishedError
	keep = e == nil || errors.As(e, &published)
	if keep {
		if closeErr := f.Close(); e == nil && closeErr != nil {
			e = &PublishedError{closeErr}
		}
	}
	return r, e
}

func publicationHeader(opts Record) *headerWriter {
	header := &headerWriter{limit: 64 * 1024}
	if boolean(opts["buffer"]) {
		header.limit = int(^uint(0) >> 1)
	}
	switch text(opts["mimeType"]) {
	case "image/png":
		header.limit = 24
	case "image/gif":
		header.limit = 10
	case "image/jpeg", "image/webp":
		// Their dimension headers can follow metadata elsewhere in the file.
	default:
		header.limit = 0
	}
	return header
}

// Recover retained bytes without changing their ID or buffering a whole file.
// Missing/unreadable metadata never authorizes replacing an existing file.
func (c *Catalog) recoverPublication(root *os.Root, input io.Reader, opts Record, now float64, path, key string, commit func(Record, bool) error) (Record, error) {
	f, err := storage.OpenRegularFileInRoot(root, key)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	hash, header := sha256.New(), publicationHeader(opts)
	left, right := make([]byte, 32768), make([]byte, 32768)
	var size int64
	for {
		n, readErr := io.ReadFull(input, left)
		m, existingErr := io.ReadFull(f, right)
		if readErr != nil && readErr != io.EOF && readErr != io.ErrUnexpectedEOF {
			return nil, readErr
		}
		if existingErr != nil && existingErr != io.EOF && existingErr != io.ErrUnexpectedEOF {
			return nil, existingErr
		}
		if n < m || !bytes.Equal(left[:min(n, m)], right[:m]) {
			return nil, &os.PathError{Op: "recover retained media publication", Path: path, Err: syscall.EEXIST}
		}
		if n > m {
			// A killed owner can leave an uncommitted prefix. Append only after
			// every existing byte matches and no metadata has accepted the file.
			if _, err := storage.LstatInRoot(root, text(opts["id"])+".meta.json"); !os.IsNotExist(err) {
				if err == nil {
					err = syscall.EEXIST
				}
				return nil, &os.PathError{Op: "resume retained media publication", Path: path, Err: err}
			}
			writer, err := storage.OpenFileInRoot(root, key, os.O_WRONLY|os.O_APPEND|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0600)
			if err != nil {
				return nil, err
			}
			defer writer.Close()
			original, err := f.Stat()
			if err != nil {
				return nil, err
			}
			current, err := writer.Stat()
			if err != nil {
				return nil, err
			}
			if !current.Mode().IsRegular() || !os.SameFile(original, current) || current.Size() != size+int64(m) || current.Sys().(*syscall.Stat_t).Nlink != 1 {
				return nil, &os.PathError{Op: "resume retained media publication", Path: path, Err: syscall.EEXIST}
			}
			_, _ = hash.Write(left[:m])
			_, _ = header.Write(left[:m])
			tail := io.MultiReader(bytes.NewReader(left[m:n]), input)
			appended, err := io.Copy(io.MultiWriter(writer, hash, header), tail)
			if err != nil {
				return nil, err
			}
			size += int64(m) + appended
			if err := syncFile(writer); err != nil {
				return nil, err
			}
			if err := writer.Close(); err != nil {
				return nil, err
			}
			break
		}
		_, _ = hash.Write(left[:n])
		_, _ = header.Write(left[:n])
		size += int64(n)
		if readErr != nil {
			break
		}
	}
	err = syncFile(f)
	closeErr := f.Close()
	if err == nil {
		err = closeErr
	}
	if err != nil {
		return nil, err
	}
	id := text(opts["id"])
	metadata, err := storage.ReadRegularFileInRoot(root, id+".meta.json")
	var old Record
	if err == nil {
		old, err = ParseRecord(metadata, id)
	}
	if err != nil && !os.IsNotExist(err) {
		return nil, fmt.Errorf("Recover media publication %q: %w", id, err)
	}
	digest := hex.EncodeToString(hash.Sum(nil))
	if old != nil {
		provenance, _ := encode(old["provenance"])
		expected, _ := encode(opts["provenance"])
		if text(old["storageKey"]) != key || text(old["sha256"]) != digest || number(old["sizeBytes"]) != float64(size) || old["mimeType"] != opts["mimeType"] || old["source"] != opts["source"] || !bytes.Equal(provenance, expected) {
			return nil, fmt.Errorf("Media publication %q does not match the retained bytes and metadata", id)
		}
		return old, commit(old, true)
	}
	r := assetRecord(opts, key, Dimensions(header.data, text(opts["mimeType"])), size, digest, now)
	return r, commit(r, false)
}

func (c *Catalog) commitPublication(record Record, existing bool) error {
	if !existing {
		return c.Create(record)
	}
	if err := c.flush(); err != nil {
		return &PublishedError{err}
	}
	return nil
}

func assetRecord(opts Record, key string, dimensions Record, size int64, digest string, now float64) Record {
	source := opts["source"]
	if boolean(opts["stream"]) && source == nil {
		source = "upload"
	}
	if boolean(opts["stream"]) {
		now = float64(time.Now().UnixMilli())
	}
	r := Record{"id": opts["id"], "storageKey": key, "filename": opts["filename"], "mimeType": opts["mimeType"], "sizeBytes": size, "sha256": digest, "width": dimensions["width"], "height": dimensions["height"], "source": source, "createdAt": now, "description": "", "people": []any{}, "tags": []any{}, "provenance": opts["provenance"]}
	for _, key := range []string{"width", "height"} {
		if value, ok := opts[key]; ok {
			r[key] = value
		}
	}
	if owned, ok := opts["ownedAssetIds"]; ok {
		r["ownedAssetIds"] = owned
	}
	return r
}

type headerWriter struct {
	data  []byte
	limit int
}

func (h *headerWriter) Write(p []byte) (int, error) {
	n := min(len(p), h.limit-len(h.data))
	h.data = append(h.data, p[:n]...)
	return len(p), nil
}
func realPath(path string) (string, error) {
	p, e := storage.CanonicalPath(path)
	if e != nil {
		if os.IsNotExist(e) || errors.Is(e, os.ErrNotExist) || errors.Is(e, syscall.ENOTDIR) {
			return "", nil
		}
		return "", e
	}
	return filepath.Abs(p)
}
func (c *Catalog) Reuse(data []byte, opts Record, sourcePath string, now float64) (Record, error) {
	sum := sha256.Sum256(data)
	hash := hex.EncodeToString(sum[:])
	row, err := c.FindReusable(hash, int64(len(data)), text(opts["mimeType"]), sourcePath, now)
	if err != nil || row != nil {
		return row, err
	}
	return c.Publish(bytes.NewReader(data), opts, now)
}

// FindReusable shares the ordinary reuse policy with retained tool preparation.
// Choosing an existing identity before acknowledgement lets recovery read that
// same record without reopening a source which was already imported.
func (c *Catalog) FindReusable(hash string, size int64, mime, sourcePath string, now float64) (Record, error) {
	// Identity selection precedes publication and must see authored metadata
	// changes even within the ordinary library scan cache window.
	if err := c.refresh(now, false); err != nil {
		return nil, err
	}
	rows := c.visibleRecords()
	if sourcePath != "" {
		path, e := realPath(sourcePath)
		if e != nil {
			return nil, e
		}
		root, e := realPath(c.Directory)
		if e != nil {
			return nil, e
		}
		if path != "" && root != "" && filepath.Dir(path) == root {
			for _, r := range rows {
				if text(r["storageKey"]) == filepath.Base(path) && text(r["sha256"]) == hash && text(r["mimeType"]) == mime {
					return r, nil
				}
			}
		}
	}
	candidates := []Record{}
	for _, r := range rows {
		if text(r["sha256"]) == hash && text(r["mimeType"]) == mime {
			candidates = append(candidates, r)
		}
	}
	collator := collate.New(language.Und)
	sort.SliceStable(candidates, func(i, j int) bool {
		a, b := candidates[i], candidates[j]
		if number(a["createdAt"]) != number(b["createdAt"]) {
			return number(a["createdAt"]) < number(b["createdAt"])
		}
		return collator.CompareString(text(a["id"]), text(b["id"])) < 0
	})
	for _, r := range candidates {
		if validImageReference(r) && number(r["sizeBytes"]) == float64(size) {
			return r, nil
		}
		info, e := storage.Stat(filepath.Join(c.Directory, text(r["storageKey"])))
		if e == nil {
			if info.Mode().IsRegular() && info.Size() == size {
				return r, nil
			}
		} else if !os.IsNotExist(e) && !errors.Is(e, syscall.ENOTDIR) {
			return nil, e
		}
	}
	return nil, nil
}
