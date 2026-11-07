package transcript

import (
	"bytes"
	"context"
	"embed"
	"fmt"
	"strings"
	"unicode"

	"github.com/signintech/gopdf"
	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/extension"
	extast "github.com/yuin/goldmark/extension/ast"
	"github.com/yuin/goldmark/text"
)

// Fonts are bundled and subset into each PDF; export never downloads resources.
//
//go:embed fonts/*.ttf
var fonts embed.FS

const bodySize = 20.0
const margin = 24.0
const lineHeight = 29.0

type glyph struct {
	font, text string
	width      float64
}
type glyphKey struct {
	font string
	size float64
	rune rune
}
type document struct {
	ctx   context.Context
	pdf   gopdf.GoPdf
	y     float64
	cache map[glyphKey]glyph
}

func PDF(ctx context.Context, title string, messages []Message) ([]byte, error) {
	d := document{ctx: ctx, cache: make(map[glyphKey]glyph)}
	d.pdf.Start(gopdf.Config{PageSize: *gopdf.PageSizeA5, Unit: gopdf.UnitPT})
	for _, font := range []struct{ name, file string }{{"body", "Inter-Regular.ttf"}, {"bold", "Inter-Bold.ttf"}, {"code", "LiberationMono-Regular.ttf"}, {"emoji", "NotoEmoji-Regular.ttf"}} {
		data, err := fonts.ReadFile("fonts/" + font.file)
		if err != nil {
			return nil, err
		}
		if err := d.pdf.AddTTFFontByReader(font.name, bytes.NewReader(data)); err != nil {
			return nil, err
		}
	}
	d.pdf.SetInfo(gopdf.PdfInfo{Title: Title(title), Creator: "Clara"})
	d.page()
	if err := d.paragraph(Title(title), "bold", 24, 0, false); err != nil {
		return nil, err
	}
	parser := goldmark.New(goldmark.WithExtensions(extension.GFM)).Parser()
	for _, message := range messages {
		d.y += 14
		d.ensure(2 * lineHeight)
		if err := d.paragraph(Speaker(message.Role), "bold", bodySize, 0, false); err != nil {
			return nil, err
		}
		source := []byte(strings.ReplaceAll(message.Text, "\r\n", "\n"))
		root := parser.Parse(text.NewReader(source))
		err := ast.Walk(root, func(node ast.Node, entering bool) (ast.WalkStatus, error) {
			if !entering {
				return ast.WalkContinue, nil
			}
			font, value, code := "body", "", false
			switch node.Kind() {
			case ast.KindParagraph, ast.KindTextBlock:
				value = inlineText(node, source)
			case ast.KindHeading:
				value, font = inlineText(node, source), "bold"
			case ast.KindFencedCodeBlock, ast.KindCodeBlock:
				value, font, code = strings.TrimSuffix(string(node.Lines().Value(source)), "\n"), "code", true
			case extast.KindTableHeader, extast.KindTableRow:
				cells := []string{}
				for cell := node.FirstChild(); cell != nil; cell = cell.NextSibling() {
					cells = append(cells, inlineText(cell, source))
				}
				value = strings.Join(cells, " | ")
				if node.Kind() == extast.KindTableHeader {
					font = "bold"
				}
			case ast.KindHTMLBlock:
				value = string(node.Lines().Value(source))
			default:
				return ast.WalkContinue, nil
			}
			indent := 0.0
			for parent := node.Parent(); parent != nil; parent = parent.Parent() {
				if parent.Kind() == ast.KindListItem || parent.Kind() == ast.KindBlockquote {
					indent += 14
				}
			}
			if item, ok := node.Parent().(*ast.ListItem); ok && node.PreviousSibling() == nil {
				prefix := "• "
				if list, ok := item.Parent().(*ast.List); ok && list.IsOrdered() {
					index := list.Start
					for prev := item.PreviousSibling(); prev != nil; prev = prev.PreviousSibling() {
						index++
					}
					prefix = fmt.Sprintf("%d. ", index)
				}
				value = prefix + value
			}
			return ast.WalkSkipChildren, d.paragraph(value, font, bodySize, indent, code)
		})
		if err != nil {
			return nil, err
		}
	}
	total := d.pdf.GetNumberOfPages()
	for page := 1; page <= total; page++ {
		if err := d.pdf.SetPage(page); err != nil {
			return nil, err
		}
		if err := d.pdf.SetFont("body", "", 12); err != nil {
			return nil, err
		}
		d.pdf.SetTextColor(100, 100, 100)
		d.pdf.SetXY(margin, gopdf.PageSizeA5.H-14)
		if err := d.pdf.Text(fmt.Sprintf("%d / %d", page, total)); err != nil {
			return nil, err
		}
	}
	var out bytes.Buffer
	_, err := d.pdf.WriteTo(&out)
	return out.Bytes(), err
}

func inlineText(node ast.Node, source []byte) string {
	var out strings.Builder
	_ = ast.Walk(node, func(current ast.Node, entering bool) (ast.WalkStatus, error) {
		switch value := current.(type) {
		case *ast.Image:
			if entering {
				out.WriteString("[Image attached]")
			}
			return ast.WalkSkipChildren, nil
		case *ast.Text:
			if entering {
				out.Write(value.Segment.Value(source))
				if value.HardLineBreak() {
					out.WriteByte('\n')
				} else if value.SoftLineBreak() {
					out.WriteByte(' ')
				}
			}
		case *ast.String:
			if entering {
				out.Write(value.Value)
			}
		case *ast.RawHTML:
			if entering {
				for i := 0; i < value.Segments.Len(); i++ {
					segment := value.Segments.At(i)
					out.Write(segment.Value(source))
				}
			}
		case *ast.AutoLink:
			if entering {
				out.Write(value.Label(source))
			}
		case *ast.Link:
			if !entering {
				out.WriteString(" (" + string(value.Destination) + ")")
			}
		}
		return ast.WalkContinue, nil
	})
	return out.String()
}

func (d *document) page() { d.pdf.AddPage(); d.y = margin }
func (d *document) ensure(height float64) {
	if d.y+height > gopdf.PageSizeA5.H-margin-16 {
		d.page()
	}
}

func (d *document) character(r rune, font string, size float64) (glyph, error) {
	key := glyphKey{font, size, r}
	if cached, ok := d.cache[key]; ok {
		return cached, nil
	}
	value := glyph{font: font, text: string(r)}
	if r == '\uFE0F' || r == '\u200D' {
		return glyph{font: font}, nil
	}
	if err := d.pdf.SetFont(font, "", size); err != nil {
		return value, err
	}
	found, err := d.pdf.IsCurrFontContainGlyph(r)
	if err != nil {
		return value, err
	}
	if !found {
		if err := d.pdf.SetFont("emoji", "", size); err != nil {
			return value, err
		}
		found, err = d.pdf.IsCurrFontContainGlyph(r)
		if err != nil {
			return value, err
		}
		if found {
			value.font = "emoji"
		} else {
			// Preserve unsupported characters visibly instead of silently dropping them.
			value.text = fmt.Sprintf("[U+%04X]", r)
			if err := d.pdf.SetFont(font, "", size); err != nil {
				return value, err
			}
		}
	}
	value.width, err = d.pdf.MeasureTextWidth(value.text)
	d.cache[key] = value
	return value, err
}

func (d *document) paragraph(value, font string, size, indent float64, code bool) error {
	indent = min(indent, gopdf.PageSizeA5.W/3)
	width := gopdf.PageSizeA5.W - 2*margin - indent
	for _, logical := range strings.Split(strings.ReplaceAll(value, "\t", "    "), "\n") {
		line := []glyph{}
		used, lastSpace := 0.0, -1
		flush := func(n int) error {
			if err := d.line(line[:n], size, indent, code); err != nil {
				return err
			}
			line = line[n:]
			used, lastSpace = 0, -1
			for i, g := range line {
				used += g.width
				if g.text == " " {
					lastSpace = i
				}
			}
			return nil
		}
		for _, r := range logical {
			g, err := d.character(r, font, size)
			if err != nil {
				return err
			}
			for used+g.width > width && len(line) > 0 {
				at := len(line)
				if !code && lastSpace > 0 {
					at = lastSpace + 1
				}
				if err := flush(at); err != nil {
					return err
				}
			}
			if !code && len(line) == 0 && unicode.IsSpace(r) {
				continue
			}
			line = append(line, g)
			used += g.width
			if unicode.IsSpace(r) {
				lastSpace = len(line) - 1
			}
		}
		if err := flush(len(line)); err != nil {
			return err
		}
	}
	d.y += 7
	return nil
}

func (d *document) line(line []glyph, size, indent float64, code bool) error {
	if err := d.ctx.Err(); err != nil {
		return err
	}
	d.ensure(lineHeight)
	x := margin + indent
	d.pdf.SetTextColor(30, 30, 30)
	if code {
		d.pdf.SetFillColor(243, 244, 246)
		d.pdf.RectFromUpperLeftWithStyle(x-3, d.y, gopdf.PageSizeA5.W-margin-x+6, lineHeight, "F")
	}
	for start := 0; start < len(line); {
		end, width := start, 0.0
		var run strings.Builder
		for end < len(line) && line[end].font == line[start].font {
			run.WriteString(line[end].text)
			width += line[end].width
			end++
		}
		if err := d.pdf.SetFont(line[start].font, "", size); err != nil {
			return err
		}
		d.pdf.SetXY(x, d.y+size)
		if run.Len() > 0 {
			if err := d.pdf.Text(run.String()); err != nil {
				return err
			}
		}
		x += width
		start = end
	}
	d.y += lineHeight
	return nil
}
