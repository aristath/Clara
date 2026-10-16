use crate::ArticleMetrics;
use regex::Regex;
use scraper::{ElementRef, Html, Selector};
use std::collections::HashSet;

#[derive(Debug, Clone)]
pub struct ExtractedArticle {
    pub title: String,
    pub markdown: String,
    pub text: String,
    pub metrics: ArticleMetrics,
}

#[derive(Debug, Clone)]
struct Candidate {
    title: String,
    markdown: String,
    text: String,
    metrics: ArticleMetrics,
    score: f64,
}

/// Plain text and Markdown are already readable documents. Preserve their
/// contents, including code fences and whitespace, without HTML article gates.
pub fn extract_text(text: &str) -> Result<ExtractedArticle, String> {
    if text.trim().is_empty() {
        return Err("empty text document".into());
    }
    let title = text
        .lines()
        .next()
        .unwrap_or_default()
        .trim()
        .strip_prefix("# ")
        .unwrap_or_default()
        .trim()
        .to_string();
    let chars = text.chars().count();
    Ok(ExtractedArticle {
        title,
        markdown: text.to_string(),
        text: text.to_string(),
        metrics: ArticleMetrics {
            text_chars: chars,
            markdown_chars: chars,
            total_text_chars: chars,
            paragraph_count: text
                .split("\n\n")
                .filter(|part| !part.trim().is_empty())
                .count(),
            unique_word_count: unique_word_count(text),
            ..Default::default()
        },
    })
}

pub fn extract_article(html: &str) -> Result<ExtractedArticle, String> {
    let document = Html::parse_document(html);
    let title = first_text(&document, "meta[property='og:title']")
        .or_else(|| first_text(&document, "h1"))
        .or_else(|| first_text(&document, "title"))
        .unwrap_or_default();

    let selectors = ["article", "main", "[role='main']", "body"];
    let mut candidates = Vec::new();
    for selector in selectors {
        let selector = Selector::parse(selector).map_err(|err| err.to_string())?;
        for element in document.select(&selector) {
            if let Some(candidate) = candidate_from_element(html, &title, element) {
                candidates.push(candidate);
            }
        }
    }

    let Some(candidate) = candidates.into_iter().max_by(|a, b| {
        a.score
            .partial_cmp(&b.score)
            .unwrap_or(std::cmp::Ordering::Equal)
    }) else {
        return Err("no article-like content found".into());
    };

    if candidate.metrics.paragraph_count < 3 {
        return Err("insufficient paragraphs".into());
    }
    if candidate.metrics.text_chars < 800 {
        return Err("insufficient text".into());
    }
    if candidate.metrics.unique_word_count < 120 {
        return Err("insufficient unique words".into());
    }
    if candidate.metrics.link_text_ratio > 0.45 {
        return Err("excessive link text".into());
    }

    Ok(ExtractedArticle {
        title: candidate.title,
        markdown: candidate.markdown,
        text: candidate.text,
        metrics: candidate.metrics,
    })
}

fn candidate_from_element(
    html: &str,
    fallback_title: &str,
    element: ElementRef<'_>,
) -> Option<Candidate> {
    let block_selector = Selector::parse("h1,h2,h3,p,li,blockquote").ok()?;
    let link_selector = Selector::parse("a").ok()?;
    let mut blocks = Vec::new();
    let mut seen = HashSet::new();
    for block in element.select(&block_selector) {
        let text = normalize_text(&block.text().collect::<Vec<_>>().join(" "));
        if text.len() < 24 {
            continue;
        }
        let key = text.to_lowercase();
        if !seen.insert(key) {
            continue;
        }
        let name = block.value().name();
        let markdown = match name {
            "h1" => format!("# {}", clean_markdown_text(&text)),
            "h2" => format!("## {}", clean_markdown_text(&text)),
            "h3" => format!("### {}", clean_markdown_text(&text)),
            "li" => format!("- {}", clean_markdown_text(&text)),
            "blockquote" => format!("> {}", clean_markdown_text(&text)),
            _ => clean_markdown_text(&text),
        };
        blocks.push((name.to_string(), text, markdown));
    }

    if blocks.is_empty() {
        return None;
    }

    let title = blocks
        .iter()
        .find(|(name, _, _)| name == "h1")
        .map(|(_, text, _)| text.clone())
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| fallback_title.trim().to_string());
    let body_text = blocks
        .iter()
        .map(|(_, text, _)| text.as_str())
        .collect::<Vec<_>>()
        .join(" ");
    let markdown_body = blocks
        .iter()
        .map(|(_, _, markdown)| markdown.as_str())
        .collect::<Vec<_>>()
        .join("\n\n");
    let markdown = if title.is_empty() || markdown_body.starts_with("# ") {
        markdown_body
    } else {
        format!("# {}\n\n{}", clean_markdown_text(&title), markdown_body)
    };

    let link_text_chars: usize = element
        .select(&link_selector)
        .map(|link| {
            normalize_text(&link.text().collect::<Vec<_>>().join(" "))
                .chars()
                .count()
        })
        .sum();
    let total_text_chars = body_text.chars().count();
    let paragraph_count = blocks
        .iter()
        .filter(|(name, text, _)| {
            (name == "p" || name == "blockquote") && text.chars().count() >= 80
        })
        .count();
    let metrics = ArticleMetrics {
        html_bytes: html.len(),
        html_chars: html.chars().count(),
        text_chars: total_text_chars,
        markdown_chars: markdown.chars().count(),
        paragraph_count,
        unique_word_count: unique_word_count(&body_text),
        link_text_chars,
        total_text_chars,
        link_text_ratio: if total_text_chars == 0 {
            0.0
        } else {
            link_text_chars as f64 / total_text_chars as f64
        },
    };
    let score = metrics.text_chars as f64
        + (metrics.paragraph_count as f64 * 500.0)
        + (metrics.unique_word_count as f64 * 12.0)
        - (metrics.link_text_ratio * 5000.0);

    Some(Candidate {
        title,
        markdown: normalize_markdown(&markdown),
        text: body_text,
        metrics,
        score,
    })
}

fn first_text(document: &Html, selector: &str) -> Option<String> {
    let selector = Selector::parse(selector).ok()?;
    let element = document.select(&selector).next()?;
    let content = element
        .value()
        .attr("content")
        .map(str::to_string)
        .unwrap_or_else(|| element.text().collect::<Vec<_>>().join(" "));
    let text = normalize_text(&content);
    if text.is_empty() { None } else { Some(text) }
}

fn clean_markdown_text(value: &str) -> String {
    value.replace('[', "\\[").replace(']', "\\]")
}

fn normalize_markdown(value: &str) -> String {
    Regex::new(r"\n{3,}")
        .expect("valid regex")
        .replace_all(value.trim(), "\n\n")
        .to_string()
}

pub fn normalize_text(value: &str) -> String {
    Regex::new(r"\s+")
        .expect("valid regex")
        .replace_all(value, " ")
        .trim()
        .to_string()
}

fn unique_word_count(value: &str) -> usize {
    Regex::new(r"(?u)[\p{L}\p{N}][\p{L}\p{N}'-]{2,}")
        .expect("valid regex")
        .find_iter(&value.to_lowercase())
        .map(|item| item.as_str().to_string())
        .collect::<HashSet<_>>()
        .len()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn article_html() -> String {
        let unique_terms = (0..140)
            .map(|index| format!("term{index}"))
            .collect::<Vec<_>>()
            .join(" ");
        let paragraphs = [
            "This paragraph contains durable article content about supply chains, margins, customer demand, market structure, and operating leverage. It has enough distinct language to behave like an article paragraph rather than navigation chrome. The company faces a changing inventory cycle, uneven regional demand, and supplier constraints that could alter the next several quarters.",
            "Another paragraph discusses capital allocation, product cycles, pricing pressure, procurement choices, and regional exposure. It gives the extractor a second source paragraph with different words and article-like density. Management is balancing expansion plans with a more selective investment program while customers digest previous orders and renegotiate contract terms.",
            "A final paragraph covers regulation, competitive positioning, balance sheet resilience, customer concentration, and long-term demand. This keeps the sample realistic enough for the quality gates. Investors are watching whether the business can preserve returns while absorbing higher compliance costs, slower end-market growth, and more fragmented trade rules.",
        ];
        format!(
            r#"<!doctype html>
            <html>
              <head><title>Ignored Chrome Title</title></head>
              <body>
                <nav><a>Home</a><a>Pricing</a><a>Subscribe</a></nav>
                <article>
                  <h1>Quarterly Update</h1>
                  <p>{} {}</p>
                  <p>{}</p>
                  <p>{}</p>
                </article>
              </body>
            </html>"#,
            paragraphs[0], unique_terms, paragraphs[1], paragraphs[2]
        )
    }

    #[test]
    fn extracts_article_markdown() {
        let article = extract_article(&article_html()).unwrap();
        assert_eq!(article.title, "Quarterly Update");
        assert!(article.markdown.contains("# Quarterly Update"));
        assert!(article.markdown.contains("supply chains"));
        assert!(article.metrics.paragraph_count >= 3);
    }

    #[test]
    fn rejects_short_pages() {
        assert!(
            extract_article("<html><body><article><p>Too short.</p></article></body></html>")
                .is_err()
        );
    }
}
