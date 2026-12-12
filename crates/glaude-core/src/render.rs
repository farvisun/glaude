//! Markdown to sanitized HTML blocks.
//!
//! The source is split into top-level blocks; each block is rendered on its
//! own and gets its own text direction. While a message streams in, only
//! the last (unfinished) block is re-rendered.

use std::ops::Range;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use pulldown_cmark::{html, CodeBlockKind, CowStr, Event, Options, Parser, Tag, TagEnd};
use syntect::html::{ClassStyle, ClassedHTMLGenerator};
use syntect::parsing::SyntaxSet;
use syntect::util::LinesWithEndings;

use crate::bidi::{self, Dir};
use crate::model::Block;

/// Code above this size is shown without highlighting.
const HIGHLIGHT_LIMIT: usize = 200_000;
/// While streaming, an unfinished code block above this size is not
/// re-highlighted on every tick.
const STREAM_HIGHLIGHT_LIMIT: usize = 16_000;
/// A streaming message is rendered at most this often; deltas in between
/// only append to the source (see [`StreamRenderer::flush`]).
pub const STREAM_RENDER_INTERVAL: Duration = Duration::from_millis(33);
/// Marks where finished code HTML goes back in after sanitizing: code is
/// escaped or highlighted by us, so it skips the (costly) sanitizer pass.
const CODE_MARK: char = '\u{E000}';

fn options() -> Options {
    Options::ENABLE_TABLES
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_FOOTNOTES
}

fn syntaxes() -> &'static SyntaxSet {
    static SS: OnceLock<SyntaxSet> = OnceLock::new();
    SS.get_or_init(SyntaxSet::load_defaults_newlines)
}

fn sanitizer() -> &'static ammonia::Builder<'static> {
    static B: OnceLock<ammonia::Builder<'static>> = OnceLock::new();
    B.get_or_init(|| {
        let mut b = ammonia::Builder::default();
        b.add_tags(["bdi", "input", "span", "del", "details", "summary"])
            .add_generic_attributes(["class", "dir"])
            .add_tag_attributes("input", ["type", "checked", "disabled"])
            .add_tag_attributes("ol", ["start"])
            .add_tag_attributes("td", ["align"])
            .add_tag_attributes("th", ["align"])
            .link_rel(None)
            // Links to local files open in the app (see the UI's path links).
            .add_url_schemes(["file"]);
        b
    })
}

pub fn escape_html(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 8);
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(c),
        }
    }
    out
}

/// Byte ranges of the top-level blocks of `src`.
pub fn top_level_ranges(src: &str) -> Vec<Range<usize>> {
    let mut ranges = Vec::new();
    let mut depth = 0usize;
    let mut start = 0usize;
    for (ev, range) in Parser::new_ext(src, options()).into_offset_iter() {
        match ev {
            Event::Start(_) => {
                if depth == 0 {
                    start = range.start;
                }
                depth += 1;
            }
            Event::End(_) => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    ranges.push(start..range.end);
                }
            }
            _ if depth == 0 => ranges.push(range),
            _ => {}
        }
    }
    ranges
}

/// Highlight `code` as `lang` (a fence token or file extension) into
/// classed spans; None when the language is unknown or the code too big.
pub fn highlight(code: &str, lang: &str) -> Option<String> {
    if code.len() > HIGHLIGHT_LIMIT || lang.is_empty() {
        return None;
    }
    let ss = syntaxes();
    let token = lang.split([' ', ',', '{']).next().unwrap_or(lang);
    let syntax = ss
        .find_syntax_by_token(token)
        .or_else(|| ss.find_syntax_by_extension(token))?;
    let mut gen = ClassedHTMLGenerator::new_with_class_style(
        syntax,
        ss,
        ClassStyle::SpacedPrefixed { prefix: "hl-" },
    );
    for line in LinesWithEndings::from(code) {
        gen.parse_html_for_line_which_includes_newline(line).ok()?;
    }
    Some(gen.finalize())
}

fn is_ltr_run_char(c: char) -> bool {
    (c.is_alphanumeric() && !bidi::is_rtl_char(c) && !('\u{06F0}'..='\u{06F9}').contains(&c))
        || matches!(
            c,
            '.' | '-' | '_' | '/' | ':' | '@' | '#' | '+' | '=' | '%' | '~' | '&' | '?'
        )
}

/// In an RTL block, isolate Latin runs ("Claude Code 2.1", "src/main.rs")
/// so neighbouring punctuation and digits stay where they belong.
fn isolate_ltr_runs(text: &str) -> String {
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    let mut out = String::with_capacity(text.len() + 16);
    let mut i = 0;
    while i < chars.len() {
        let (pos, c) = chars[i];
        let starts_run = c.is_ascii_alphabetic() || (c.is_alphabetic() && !bidi::is_rtl_char(c));
        if !starts_run {
            out.push_str(&escape_html(&text[pos..pos + c.len_utf8()]));
            i += 1;
            continue;
        }
        // Extend over LTR chars and single spaces between LTR words.
        let mut j = i;
        let mut last_good = i;
        while j < chars.len() {
            let ch = chars[j].1;
            if is_ltr_run_char(ch) {
                if ch.is_alphanumeric() {
                    last_good = j;
                }
                j += 1;
            } else if ch == ' ' && j + 1 < chars.len() && chars[j + 1].1.is_ascii_alphanumeric() {
                j += 1;
            } else {
                break;
            }
        }
        let end = chars
            .get(last_good + 1)
            .map(|(p, _)| *p)
            .unwrap_or(text.len());
        out.push_str("<bdi>");
        out.push_str(&escape_html(&text[pos..end]));
        out.push_str("</bdi>");
        i = last_good + 1;
    }
    out
}

/// Where a bare http(s) URL starting at byte `start` ends: at whitespace,
/// quotes, angle brackets or right-to-left text, without trailing
/// punctuation or an unbalanced closing bracket.
fn url_end(text: &str, start: usize) -> usize {
    let mut end = start;
    for (i, c) in text[start..].char_indices() {
        if c.is_whitespace() || matches!(c, '<' | '>' | '"' | '\'' | '`') || bidi::is_rtl_char(c) {
            break;
        }
        end = start + i + c.len_utf8();
    }
    loop {
        let url = &text[start..end];
        let Some(last) = url.chars().last() else {
            break;
        };
        let unbalanced = |open: char, close: char| {
            last == close && url.matches(open).count() < url.matches(close).count()
        };
        if matches!(last, '.' | ',' | ';' | ':' | '!' | '?' | '*' | '_')
            || unbalanced('(', ')')
            || unbalanced('[', ']')
        {
            end -= last.len_utf8();
        } else {
            break;
        }
    }
    end
}

fn find_url(text: &str, from: usize) -> Option<usize> {
    let rest = &text[from..];
    let i = [rest.find("https://"), rest.find("http://")]
        .into_iter()
        .flatten()
        .min()?;
    Some(from + i)
}

/// Text with its bare URLs turned into links; the rest escaped, and in a
/// right-to-left block with its Latin runs isolated.
fn linkify(text: &str, rtl: bool) -> String {
    let plain = |s: &str| {
        if rtl {
            isolate_ltr_runs(s)
        } else {
            escape_html(s)
        }
    };
    let mut out = String::with_capacity(text.len() + 32);
    let mut at = 0;
    while let Some(start) = find_url(text, at) {
        let end = url_end(text, start);
        let url = &text[start..end];
        // "https://" alone, or nothing after the host: not a link.
        if url.len() <= "https://".len() + 1 {
            out.push_str(&plain(&text[at..end.max(start + 1)]));
            at = end.max(start + 1);
            continue;
        }
        out.push_str(&plain(&text[at..start]));
        let u = escape_html(url);
        out.push_str(&format!("<a href=\"{u}\" dir=\"ltr\">{u}</a>"));
        at = end;
    }
    out.push_str(&plain(&text[at..]));
    out
}

/// Render one block of markdown. `final_` is false while the block is
/// still streaming.
pub fn render_block(src: &str, final_: bool) -> Block {
    // Our code placeholder must not come from the text itself.
    let owned;
    let src = if src.contains(CODE_MARK) {
        owned = src.replace(CODE_MARK, "\u{FFFD}");
        owned.as_str()
    } else {
        src
    };
    let dir = bidi::detect_markdown(src);
    // A fence still being written is shown escaped: highlighting it again on
    // every delta made a long code block cost O(n²). It is highlighted once
    // it closes.
    let open_fence = !final_ && has_open_fence(src);
    let mut events: Vec<Event> = Vec::new();
    let mut code: Option<(String, String)> = None;
    let mut in_link = 0usize;
    let mut codes: Vec<String> = Vec::new();
    // The parser splits text at would-be emphasis marks ("a_b" comes as
    // three pieces); join neighbours so URLs and Latin runs stay whole.
    let mut merged: Vec<Event> = Vec::new();
    for ev in Parser::new_ext(src, options()) {
        match (merged.last_mut(), ev) {
            (Some(Event::Text(prev)), Event::Text(t)) => {
                let mut s = prev.to_string();
                s.push_str(&t);
                *prev = CowStr::from(s);
            }
            (_, ev) => merged.push(ev),
        }
    }
    for ev in merged {
        match ev {
            Event::Start(Tag::Link { .. }) => {
                in_link += 1;
                events.push(ev);
            }
            Event::End(TagEnd::Link) => {
                in_link = in_link.saturating_sub(1);
                events.push(ev);
            }
            Event::Start(Tag::CodeBlock(kind)) => {
                let lang = match kind {
                    CodeBlockKind::Fenced(l) => l.to_string(),
                    CodeBlockKind::Indented => String::new(),
                };
                code = Some((lang, String::new()));
            }
            Event::End(TagEnd::CodeBlock) => {
                if let Some((lang, body)) = code.take() {
                    let can = final_ || (!open_fence && body.len() <= STREAM_HIGHLIGHT_LIMIT);
                    let inner = can
                        .then(|| highlight(&body, &lang))
                        .flatten()
                        .unwrap_or_else(|| escape_html(&body));
                    let class = if lang.is_empty() {
                        String::new()
                    } else {
                        format!(
                            " class=\"language-{}\"",
                            escape_html(lang.split(' ').next().unwrap_or(""))
                        )
                    };
                    events.push(Event::Html(CowStr::from(format!(
                        "<pre dir=\"ltr\"><code{class}>{CODE_MARK}{}{CODE_MARK}</code></pre>",
                        codes.len()
                    ))));
                    codes.push(inner);
                }
            }
            Event::Text(t) if code.is_some() => {
                if let Some((_, body)) = code.as_mut() {
                    body.push_str(&t);
                }
            }
            // Link text with no Persian in it ("!42", "#12", a URL) reads as
            // one left-to-right unit inside a right-to-left line.
            Event::Text(t) if in_link > 0 && dir == Dir::Rtl => {
                let html = if t.chars().any(bidi::is_rtl_char) {
                    isolate_ltr_runs(&t)
                } else {
                    format!("<bdi>{}</bdi>", escape_html(&t))
                };
                events.push(Event::InlineHtml(CowStr::from(html)));
            }
            Event::Text(t) if in_link > 0 => events.push(Event::Text(t)),
            Event::Text(t) => {
                events.push(Event::InlineHtml(CowStr::from(linkify(
                    &t,
                    dir == Dir::Rtl,
                ))));
            }
            other => events.push(other),
        }
    }
    // A fence still open while streaming: show what we have.
    if let Some((_, body)) = code.take() {
        events.push(Event::Html(CowStr::from(format!(
            "<pre dir=\"ltr\"><code>{CODE_MARK}{}{CODE_MARK}</code></pre>",
            codes.len()
        ))));
        codes.push(escape_html(&body));
    }
    let mut raw = String::with_capacity(src.len() * 2);
    html::push_html(&mut raw, events.into_iter());
    let clean = sanitizer().clean(&raw).to_string();
    Block {
        html: if codes.is_empty() {
            clean
        } else {
            splice_codes(&clean, &codes)
        },
        dir,
    }
}

/// The text ends inside a fenced code block (an odd number of fence lines).
fn has_open_fence(src: &str) -> bool {
    src.lines()
        .filter(|l| {
            let t = l.trim_start();
            t.starts_with("```") || t.starts_with("~~~")
        })
        .count()
        % 2
        == 1
}

/// Put code HTML back at its `CODE_MARK`n`CODE_MARK` placeholder (the
/// source never contains the mark: `render_block` replaces it).
fn splice_codes(html: &str, codes: &[String]) -> String {
    let mut out = String::with_capacity(html.len() + codes.iter().map(String::len).sum::<usize>());
    let mut rest = html;
    while let Some(a) = rest.find(CODE_MARK) {
        out.push_str(&rest[..a]);
        let after = &rest[a + CODE_MARK.len_utf8()..];
        let code = after.find(CODE_MARK).and_then(|b| {
            let n: usize = after[..b].parse().ok()?;
            Some((codes.get(n)?, b))
        });
        match code {
            Some((c, b)) => {
                out.push_str(c);
                rest = &after[b + CODE_MARK.len_utf8()..];
            }
            None => {
                out.push(CODE_MARK);
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// Render a whole markdown document.
pub fn render(src: &str) -> Vec<Block> {
    top_level_ranges(src)
        .into_iter()
        .map(|r| render_block(&src[r], true))
        .collect()
}

/// Plain text (no markdown), e.g. a user prompt: one block per paragraph,
/// line breaks kept.
pub fn render_plain(text: &str) -> Vec<Block> {
    text.split("\n\n")
        .filter(|p| !p.trim().is_empty())
        .map(|p| {
            let dir = bidi::detect(p);
            let body = linkify(p, dir == Dir::Rtl);
            Block {
                html: format!("<p>{}</p>", body.replace('\n', "<br>")),
                dir,
            }
        })
        .collect()
}

/// Incremental renderer for a streaming message. Rendering is throttled:
/// [`push`](Self::push) renders at most once per
/// [`STREAM_RENDER_INTERVAL`]; the owner calls [`flush`](Self::flush) when
/// the stream goes quiet so the last deltas show up.
#[derive(Default)]
pub struct StreamRenderer {
    src: String,
    done: Vec<Block>,
    /// Byte offset where the first unfinished block starts.
    done_end: usize,
    /// Source changed since the last render.
    dirty: bool,
    last_render: Option<Instant>,
}

impl StreamRenderer {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn text(&self) -> &str {
        &self.src
    }

    /// Append a delta. When a render is due, returns the index of the first
    /// changed block and the blocks from there on; otherwise None (the
    /// change waits for the next push or [`flush`](Self::flush)).
    pub fn push(&mut self, delta: &str) -> Option<(usize, Vec<Block>)> {
        self.src.push_str(delta);
        self.dirty = true;
        if self
            .last_render
            .is_some_and(|t| t.elapsed() < STREAM_RENDER_INTERVAL)
        {
            return None;
        }
        self.flush()
    }

    /// Render what changed since the last render, if anything did.
    pub fn flush(&mut self) -> Option<(usize, Vec<Block>)> {
        if !self.dirty {
            return None;
        }
        self.dirty = false;
        self.last_render = Some(Instant::now());
        Some(self.refresh())
    }

    /// Deltas are waiting for a render.
    pub fn is_dirty(&self) -> bool {
        self.dirty
    }

    /// Drop a pending render (the message was finalized another way).
    pub fn discard_pending(&mut self) {
        self.dirty = false;
    }

    fn refresh(&mut self) -> (usize, Vec<Block>) {
        let from = self.done.len();
        let tail = &self.src[self.done_end..];
        let ranges = top_level_ranges(tail);
        if ranges.len() > 1 {
            for r in &ranges[..ranges.len() - 1] {
                self.done.push(render_block(&tail[r.clone()], true));
            }
            self.done_end += ranges[ranges.len() - 1].start;
        }
        let mut out: Vec<Block> = self.done[from..].to_vec();
        let rest = &self.src[self.done_end..];
        if !rest.trim().is_empty() {
            out.push(render_block(rest, false));
        }
        (from, out)
    }

    /// Final render of the whole text.
    pub fn finish(&self) -> Vec<Block> {
        render(&self.src)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_top_level_blocks() {
        let md = "# Title\n\npara one\n\n- a\n- b\n\n```rs\nfn x() {}\n```\n";
        let r = top_level_ranges(md);
        assert_eq!(r.len(), 4);
        assert_eq!(&md[r[0].clone()].trim_end(), &"# Title");
    }

    #[test]
    fn rtl_block_gets_rtl_dir_and_bdi() {
        let b = render_block("نسخه‌ی Claude Code 2.1 منتشر شد.", true);
        assert_eq!(b.dir, Dir::Rtl);
        assert!(b.html.contains("<bdi>Claude Code 2.1</bdi>"), "{}", b.html);
        assert!(b.html.ends_with("منتشر شد.</p>\n"), "{}", b.html);
    }

    #[test]
    fn code_blocks_are_ltr_and_highlighted() {
        let b = render_block("```rust\nfn main() {}\n```", true);
        assert!(b
            .html
            .starts_with("<pre dir=\"ltr\"><code class=\"language-rust\">"));
        assert!(b.html.contains("hl-"), "{}", b.html);
    }

    #[test]
    fn flush_renders_throttled_deltas_once() {
        let mut s = StreamRenderer::new();
        assert!(s.push("a").is_some());
        assert!(s.push("b").is_none());
        assert!(s.is_dirty());
        let (_, blocks) = s.flush().unwrap();
        assert!(blocks[0].html.contains("ab"), "{}", blocks[0].html);
        assert!(s.flush().is_none(), "nothing new");
    }

    #[test]
    fn code_skips_sanitizer_but_text_does_not() {
        let b = render_block(
            "<script>x</script>\n\n```html\n<script>alert(1)</script>\n```",
            true,
        );
        assert!(!b.html.contains("<script>x"), "{}", b.html);
        assert!(b.html.contains("&lt;"), "code stays escaped: {}", b.html);
        assert!(!b.html.contains('\u{E000}'), "{}", b.html);
        let b = render_block("mark \u{E000}0\u{E000} in text\n\n```\nsecret\n```", true);
        assert_eq!(b.html.matches("secret").count(), 1, "{}", b.html);
    }

    #[test]
    fn strips_scripts() {
        let b = render_block(
            "hello <script>alert(1)</script> <img src=x onerror=alert(1)>",
            true,
        );
        assert!(!b.html.contains("<script"));
        assert!(!b.html.contains("onerror"));
    }

    #[test]
    fn task_lists_survive_sanitizing() {
        let b = render_block("- [x] done\n- [ ] todo", true);
        assert!(b.html.contains("type=\"checkbox\""), "{}", b.html);
    }

    #[test]
    fn streaming_only_rerenders_tail() {
        let mut s = StreamRenderer::new();
        let (from, blocks) = s.push("first para").expect("first push renders");
        assert_eq!((from, blocks.len()), (0, 1));
        assert!(s.push("\n\nsecond").is_none(), "throttled");
        let (from, blocks) = s.flush().unwrap();
        assert_eq!(from, 0);
        assert_eq!(blocks.len(), 2);
        s.push(" para continues");
        let (from, blocks) = s.flush().unwrap();
        assert_eq!(from, 1, "first block is finished and not resent");
        assert_eq!(blocks.len(), 1);
        assert!(blocks[0].html.contains("second para continues"));
        assert_eq!(s.finish().len(), 2);
    }

    #[test]
    fn unfinished_fence_while_streaming() {
        let mut s = StreamRenderer::new();
        let (_, blocks) = s.push("```py\nprint(1)\n").unwrap();
        assert!(
            blocks[0].html.starts_with("<pre dir=\"ltr\">"),
            "{}",
            blocks[0].html
        );
        assert!(blocks[0].html.contains("print"), "{}", blocks[0].html);
        assert!(
            !blocks[0].html.contains("hl-"),
            "not highlighted while open"
        );
        s.push("```\n");
        let (_, blocks) = s.flush().unwrap();
        assert!(
            blocks[0].html.contains("hl-"),
            "highlighted once closed: {}",
            blocks[0].html
        );
    }

    #[test]
    fn plain_text_keeps_lines() {
        let b = render_plain("سلام\nخوبی؟\n\nsecond <b>");
        assert_eq!(b.len(), 2);
        assert_eq!(b[0].dir, Dir::Rtl);
        assert!(b[0].html.contains("<br>"));
        assert!(b[1].html.contains("&lt;b&gt;"));
    }

    #[test]
    fn bare_urls_become_links() {
        let b = render_block("لینک ساخت MR در گیت‌لب:\nhttps://gitlab.example.com/backend/app/-/merge_requests/new?merge_request%5Bsource_branch%5D=hotfix%2Frefresh_token_inactive.", true);
        assert!(b.html.contains("<a href=\"https://gitlab.example.com/backend/app/-/merge_requests/new?merge_request%5Bsource_branch%5D=hotfix%2Frefresh_token_inactive\""), "{}", b.html);
        let b = render_block("See https://github.com/o/r/pull/12), done", true);
        assert!(
            b.html.contains("href=\"https://github.com/o/r/pull/12\""),
            "{}",
            b.html
        );
        let b = render_block(
            "[the PR](https://github.com/o/r/pull/12) and `https://x.y/z`",
            true,
        );
        assert_eq!(b.html.matches("<a ").count(), 1, "{}", b.html);
        let p = render_plain("open https://example.com/a_b_c please");
        assert!(
            p[0].html.contains("href=\"https://example.com/a_b_c\""),
            "{}",
            p[0].html
        );
    }

    #[test]
    fn link_text_is_isolated_in_rtl() {
        let b = render_block(
            "مرج ریکوئست [!42](https://gitlab.example.com/x/-/merge_requests/42) باز شد",
            true,
        );
        assert!(b.html.contains("<bdi>!42</bdi>"), "{}", b.html);
    }
}
