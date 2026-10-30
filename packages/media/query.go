package media

import (
	"errors"
	"slices"
	"sort"
	"strings"
	"unicode/utf16"

	"golang.org/x/text/cases"
	"golang.org/x/text/language"
	"golang.org/x/text/unicode/norm"
)

type VisibleRecord struct {
	Record Record `json:"record"`
	Owner  string `json:"owner"`
	Shared bool   `json:"shared"`
}

func expression(r Record) bool {
	p := object(r["provenance"])
	tool := text(p["tool"])
	mime := text(r["mimeType"])
	return text(r["source"]) == "tool" && (strings.HasPrefix(tool, "generate_") || tool == "edit_image" || tool == "media_stitch_videos") && (strings.HasPrefix(mime, "image/") || strings.HasPrefix(mime, "audio/") || strings.HasPrefix(mime, "video/"))
}
func (e *Engine) Visible(q Record, id string) ([]VisibleRecord, error) {
	out := []VisibleRecord{}
	seen := map[string]bool{}
	read := func(directory, owner string, shared bool) error {
		if directory == "" {
			return nil
		}
		c := e.Catalog(directory)
		var rows []Record
		if id != "" {
			r, err := c.Get(id)
			if err != nil {
				return err
			}
			if r != nil {
				rows = []Record{r}
			}
		} else {
			var err error
			rows, err = c.List(number(q["now"]))
			if err != nil {
				return err
			}
		}
		for _, r := range rows {
			key := text(r["id"])
			if !seen[key] && (!shared || expression(r)) {
				seen[key] = true
				out = append(out, VisibleRecord{r, owner, shared})
			}
		}
		return nil
	}
	if err := read(text(q["directory"]), text(q["owner"]), false); err != nil {
		return nil, err
	}
	if id != "" && len(out) != 0 {
		return out, nil
	}
	if err := read(text(q["sharedDirectory"]), text(q["sharedOwner"]), true); err != nil {
		return nil, err
	}
	return out, nil
}
func normalize(s string) string {
	return strings.ReplaceAll(cases.Lower(language.Und).String(norm.NFKC.String(s)), "ς", "σ")
}
func Labels(value any, field string) ([]string, error) {
	if !isStrings(value) {
		return nil, errors.New(field + " must be an array of nonempty strings")
	}
	out := []string{}
	seen := map[string]bool{}
	for _, s := range stringsIn(value) {
		s = trim(s)
		if s == "" {
			return nil, errors.New(field + " must be an array of nonempty strings")
		}
		if !seen[s] {
			out = append(out, s)
			seen[s] = true
		}
	}
	return out, nil
}
func normalizedLabels(value any) []string {
	out := []string{}
	for _, s := range stringsIn(value) {
		out = append(out, normalize(s))
	}
	return out
}
func lessUTF16(a, b string) bool {
	x, y := utf16.Encode([]rune(a)), utf16.Encode([]rune(b))
	for i := 0; i < min(len(x), len(y)); i++ {
		if x[i] != y[i] {
			return x[i] < y[i]
		}
	}
	return len(x) < len(y)
}

type libraryItem struct {
	Record  Record   `json:"record,omitempty"`
	Owner   string   `json:"owner,omitempty"`
	Shared  bool     `json:"shared,omitempty"`
	Asset   Record   `json:"asset,omitempty"`
	Matched []string `json:"matched_keywords,omitempty"`
	Count   *int     `json:"match_count,omitempty"`
}

func (e *Engine) Library(q Record) (Record, error) {
	opts := object(q["options"])
	keywords, err := optionLabels(opts, "keywords")
	if err != nil {
		return nil, err
	}
	normalized := []string{}
	for _, k := range keywords {
		s := normalize(k)
		if !slices.Contains(normalized, s) {
			normalized = append(normalized, s)
		}
	}
	keywords = normalized
	tags, err := optionLabels(opts, "tags")
	if err != nil {
		return nil, err
	}
	for i := range tags {
		tags[i] = normalize(tags[i])
	}
	people, err := optionLabels(opts, "people")
	if err != nil {
		return nil, err
	}
	for i := range people {
		people[i] = normalize(people[i])
	}
	search := normalize(trim(text(opts["search"])))
	kind, source := text(opts["kind"]), text(opts["source"])
	rows, err := e.Visible(q, "")
	if err != nil {
		return nil, err
	}
	items := []libraryItem{}
	add := func(r Record, item libraryItem) {
		if value, exists := opts["nsfw"]; exists {
			nsfw, valid := value.(bool)
			if !valid || boolean(r["nsfw"]) != nsfw {
				return
			}
		}
		var assetTags []string
		if len(tags) > 0 || len(keywords) > 0 {
			assetTags = normalizedLabels(r["tags"])
		}
		for _, s := range tags {
			if !slices.Contains(assetTags, s) {
				return
			}
		}
		if len(people) > 0 {
			assetPeople := normalizedLabels(r["people"])
			for _, s := range people {
				if !slices.Contains(assetPeople, s) {
					return
				}
			}
		}
		if search != "" {
			texts := append([]string{text(r["filename"]), text(r["description"])}, stringsIn(r["people"])...)
			texts = append(texts, stringsIn(r["tags"])...)
			found := false
			for _, s := range texts {
				if strings.Contains(normalize(s), search) {
					found = true
					break
				}
			}
			if !found {
				return
			}
		}
		mime := strings.ToLower(text(r["mimeType"]))
		if kind != "" && kind != "all" {
			if kind == "other" {
				if strings.HasPrefix(mime, "image/") || strings.HasPrefix(mime, "audio/") || strings.HasPrefix(mime, "video/") {
					return
				}
			} else if !strings.HasPrefix(mime, kind+"/") {
				return
			}
		}
		origin := text(r["source"])
		if source == "generated" && !slices.Contains([]string{"tool", "generated", "breathing"}, origin) {
			return
		}
		if source == "uploaded" && !slices.Contains([]string{"upload", "camera"}, origin) {
			return
		}
		if len(keywords) > 0 {
			item.Matched = []string{}
			for _, s := range keywords {
				if slices.Contains(assetTags, s) {
					item.Matched = append(item.Matched, s)
				}
			}
			count := len(item.Matched)
			if count == 0 {
				return
			}
			item.Count = &count
		}
		items = append(items, item)
	}
	for _, v := range rows {
		if text(v.Record["mimeType"]) != "audio/vnd.clara.speech+json" {
			add(v.Record, libraryItem{Record: v.Record, Owner: v.Owner, Shared: v.Shared})
		}
	}
	for _, p := range list(q["presets"]) {
		r := object(p)
		add(r, libraryItem{Asset: r})
	}
	record := func(i libraryItem) Record {
		if i.Record != nil {
			return i.Record
		}
		return i.Asset
	}
	score := func(i libraryItem) int {
		if i.Count == nil {
			return 0
		}
		return *i.Count
	}
	sort.SliceStable(items, func(i, j int) bool {
		a, b := items[i], items[j]
		if score(a) != score(b) {
			return score(a) > score(b)
		}
		ra, rb := record(a), record(b)
		if number(ra["createdAt"]) != number(rb["createdAt"]) {
			return number(ra["createdAt"]) > number(rb["createdAt"])
		}
		return lessUTF16(text(ra["id"]), text(rb["id"]))
	})
	size := float64(0)
	for _, item := range items {
		size += number(record(item)["sizeBytes"])
	}
	limit := 48
	if len(keywords) > 0 {
		limit = 10
	}
	if v, ok := opts["limit"]; ok {
		limit = int(number(v))
	}
	offset := int(number(opts["offset"]))
	start := sliceIndex(offset, len(items))
	end := sliceIndex(offset+limit, len(items))
	if end < start {
		end = start
	}
	return Record{"items": items[start:end], "total": len(items), "sizeBytes": size}, nil
}
func sliceIndex(i, n int) int {
	if i < 0 {
		return max(n+i, 0)
	}
	return min(i, n)
}
func (e *Engine) Tags(q Record) ([]string, error) {
	rows, err := e.Visible(q, "")
	if err != nil {
		return nil, err
	}
	filter := normalize(trim(text(q["tag"])))
	found := map[string]bool{}
	add := func(r Record) {
		tags := normalizedLabels(r["tags"])
		if slices.Contains(tags, filter) {
			for _, t := range tags {
				found[t] = true
			}
		}
	}
	for _, v := range rows {
		if text(v.Record["mimeType"]) != "audio/vnd.clara.speech+json" {
			add(v.Record)
		}
	}
	for _, p := range list(q["presets"]) {
		add(object(p))
	}
	out := []string{}
	for t := range found {
		out = append(out, t)
	}
	sort.Slice(out, func(i, j int) bool { return lessUTF16(out[i], out[j]) })
	return out, nil
}

func optionLabels(options Record, field string) ([]string, error) {
	value, exists := options[field]
	if !exists {
		return []string{}, nil
	}
	return Labels(value, field)
}
