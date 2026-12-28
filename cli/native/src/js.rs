//! Small pieces of JavaScript behaviour that the TypeScript side relies on, so
//! that titles and messages come out the same from both.

use serde_json::Value;

/// JavaScript's `\s`: these characters and nothing else (Rust's `\s` also
/// takes U+0085 and leaves out U+FEFF).
pub const WS: &str = r"\t\n\x0B\x0C\r \u{A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}";

pub fn is_ws(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\x0B' | '\x0C' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' | '\u{3000}' | '\u{FEFF}')
}

/// JSON whose strings have half an emoji in them, as JavaScript writes one that was cut
/// (`\\ud83d` with no second half), with U+FFFD in its place. serde_json refuses the
/// whole line otherwise. Every line keeps its length.
pub fn mend(json: &str) -> std::borrow::Cow<'_, str> {
    let b = json.as_bytes();
    // The first two of the four digits after \u, if an escape starts here: D8 to DB begin a pair, DC to DF end one.
    let half = |i: usize| {
        let hex = |c: u8| (c as char).to_digit(16).unwrap_or(0);
        let digits = b.get(i..i + 6)?.strip_prefix(b"\\u")?;
        digits.iter().all(u8::is_ascii_hexdigit).then(|| hex(digits[0]) * 16 + hex(digits[1]))
    };
    let mut out: Option<String> = None;
    let mut done = 0;
    let mut i = 0;
    while let Some(at) = b[i..].iter().position(|&c| c == b'\\') {
        i += at;
        i += match half(i) {
            Some(0xD8..=0xDB) if matches!(half(i + 6), Some(0xDC..=0xDF)) => 12,
            Some(0xD8..=0xDF) => {
                let out = out.get_or_insert_with(|| String::with_capacity(json.len()));
                out.push_str(&json[done..i]);
                out.push_str("\\ufffd");
                done = i + 6;
                6
            }
            _ => 2, // the character after a backslash never starts an escape of its own
        };
        i = i.min(b.len());
    }
    match out {
        None => json.into(),
        Some(out) => (out + &json[done..]).into(),
    }
}

/// String.prototype.trim.
pub fn trim(s: &str) -> &str {
    s.trim_matches(is_ws)
}

/// Length in UTF-16 units, which is what `.length` counts.
pub fn len16(s: &str) -> usize {
    s.chars().map(char::len_utf16).sum()
}

/// The first `n` UTF-16 units (a cut through a surrogate pair drops the pair).
pub fn head16(s: &str, n: usize) -> &str {
    let mut units = 0;
    for (i, c) in s.char_indices() {
        if units + c.len_utf16() > n {
            return &s[..i];
        }
        units += c.len_utf16();
    }
    s
}

/// The last `n` UTF-16 units.
pub fn tail16(s: &str, n: usize) -> &str {
    let mut units = 0;
    for (i, c) in s.char_indices().rev() {
        if units + c.len_utf16() > n {
            return &s[i + c.len_utf8()..];
        }
        units += c.len_utf16();
    }
    s
}

/// util.ts oneLine: whitespace runs become one space, trimmed, cut with an ellipsis.
pub fn one_line(text: &str, max: usize) -> String {
    let mut out = String::with_capacity(text.len().min(max * 4));
    let mut space = false;
    for c in trim(text).chars() {
        if is_ws(c) {
            space = true;
        } else {
            if space {
                out.push(' ');
                space = false;
            }
            out.push(c);
        }
    }
    if len16(&out) > max {
        let mut cut = head16(&out, max - 1).to_string();
        cut.push('…');
        return cut;
    }
    out
}

/// util.ts truncateMiddle.
pub fn truncate_middle(text: &str, max: usize) -> String {
    let n = len16(text);
    if n <= max {
        return text.to_string();
    }
    let keep = (max - 40) / 2;
    format!("{}\n…[{} characters omitted]…\n{}", head16(text, keep), n - 2 * keep, tail16(text, keep))
}

/// String(x) for the values transcripts hold.
pub fn string_of(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => "null".into(),
        Value::Array(a) => a.iter().map(|x| if x.is_null() { String::new() } else { string_of(x) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
        other => other.to_string(),
    }
}

/// util.ts textOf: the text in a message's content.
pub fn text_of(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(items) => {
            let mut parts: Vec<String> = Vec::new();
            for c in items {
                let piece = match c {
                    Value::String(s) => s.clone(),
                    Value::Object(o) => match o.get("type").and_then(Value::as_str) {
                        Some("text" | "input_text" | "output_text") => match o.get("text") {
                            None | Some(Value::Null) => String::new(),
                            Some(t) => string_of(t),
                        },
                        Some("image" | "input_image") => "[image]".into(),
                        _ => String::new(),
                    },
                    _ => String::new(),
                };
                if !piece.is_empty() {
                    parts.push(piece);
                }
            }
            parts.join("\n")
        }
        Value::Object(o) if o.contains_key("text") => string_of(&o["text"]),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// Truthy in the JavaScript sense, for the fields the adapters test.
pub fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Number(n)) => n.as_f64().is_none_or(|f| f != 0.0 && !f.is_nan()),
        Some(_) => true,
    }
}

pub fn str_of<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn mends_half_an_emoji_only() {
        for (from, to) in [
            (r#""a\ud83d b""#, r#""a\ufffd b""#),
            (r#""\uDE00\ud83d""#, r#""\ufffd\ufffd""#),
            (r#""\ud83d\ude00 \\ud83d \u00e9""#, r#""\ud83d\ude00 \\ud83d \u00e9""#),
            // Cut inside the escape itself: not JSON, and left alone.
            ("\"\\ud83€\"", "\"\\ud83€\""),
            ("\\ud8\u{fffd}", "\\ud8\u{fffd}"),
            ("x\\", "x\\"),
        ] {
            assert_eq!(mend(from), to);
        }
    }

    #[test]
    fn one_line_matches_js() {
        assert_eq!(one_line("  a \n\t b  ", 80), "a b");
        assert_eq!(one_line("abcdef", 4), "abc…");
        assert_eq!(truncate_middle(&"x".repeat(200), 100), format!("{}\n…[140 characters omitted]…\n{}", "x".repeat(30), "x".repeat(30)));
    }
}
