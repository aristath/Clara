use crate::extract::normalize_text;
use regex::Regex;
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone)]
struct Sentence {
    index: usize,
    text: String,
    score: f64,
}

pub fn summarize(text: &str, max_input_sentences: usize, max_summary_sentences: usize) -> String {
    let sentences = split_sentences(text)
        .into_iter()
        .filter(|sentence| {
            let len = sentence.chars().count();
            (24..=800).contains(&len)
        })
        .take(max_input_sentences.max(1))
        .collect::<Vec<_>>();
    if sentences.is_empty() {
        return String::new();
    }

    let frequencies = token_frequencies(&sentences);
    let mut scored = sentences
        .iter()
        .enumerate()
        .map(|(index, sentence)| Sentence {
            index,
            text: sentence.clone(),
            score: sentence_score(sentence, &frequencies),
        })
        .collect::<Vec<_>>();
    scored.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.index.cmp(&b.index))
    });
    scored.truncate(max_summary_sentences.max(1));
    scored.sort_by_key(|sentence| sentence.index);

    let bullets = scored
        .into_iter()
        .map(|sentence| format!("- {}", sentence.text))
        .collect::<Vec<_>>();
    format!("## Summary\n\n{}", bullets.join("\n"))
}

fn split_sentences(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut start = 0;
    for (index, ch) in text.char_indices() {
        if matches!(ch, '.' | '!' | '?' | '。' | '！' | '？') {
            let last_boundary = index + ch.len_utf8();
            let sentence = normalize_text(&text[start..last_boundary]);
            if !sentence.is_empty() {
                out.push(sentence);
            }
            start = last_boundary;
        }
    }
    if start < text.len() {
        let sentence = normalize_text(&text[start..]);
        if !sentence.is_empty() {
            out.push(sentence);
        }
    }
    out
}

fn token_frequencies(sentences: &[String]) -> HashMap<String, f64> {
    let mut counts = HashMap::new();
    for sentence in sentences {
        let mut seen_in_sentence = HashSet::new();
        for token in tokens(sentence) {
            if seen_in_sentence.insert(token.clone()) {
                *counts.entry(token).or_insert(0.0) += 1.0;
            }
        }
    }
    counts
}

fn sentence_score(sentence: &str, frequencies: &HashMap<String, f64>) -> f64 {
    let tokens = tokens(sentence);
    if tokens.is_empty() {
        return 0.0;
    }
    let score = tokens
        .iter()
        .map(|token| frequencies.get(token).copied().unwrap_or(0.0))
        .sum::<f64>();
    score / (tokens.len() as f64).sqrt()
}

fn tokens(value: &str) -> Vec<String> {
    Regex::new(r"(?u)[\p{L}\p{N}][\p{L}\p{N}'-]{2,}")
        .expect("valid regex")
        .find_iter(&value.to_lowercase())
        .map(|item| item.as_str().to_string())
        .filter(|token| !STOPWORDS.contains(&token.as_str()))
        .collect()
}

const STOPWORDS: &[&str] = &[
    "the", "and", "for", "that", "with", "this", "from", "into", "are", "was", "were", "will",
    "have", "has", "had", "but", "not", "you", "your", "their", "they", "its", "can", "about",
    "than", "then", "there", "these", "those", "been", "also", "which", "while", "when", "where",
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn returns_markdown_bullets_in_article_order() {
        let text = "Revenue expanded because demand improved and demand improved. Margin pressure faded because pricing stabilized and demand improved. A short one. Supply chain risks remain important because demand depends on components. Management changed the logo.";
        let summary = summarize(text, 96, 2);
        assert!(summary.starts_with("## Summary"));
        assert!(summary.contains("Revenue expanded"));
        assert!(summary.contains("Margin pressure"));
    }
}
