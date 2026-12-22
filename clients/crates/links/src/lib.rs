#![forbid(unsafe_code)]

use nako_client_api as api;
use nako_client_backend_types::file_api_url;
use nako_client_config::normalize_origin;
use nako_client_model::{TranscriptBlock, chat_filename, previewable_file};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SettingsPage {
    General,
    Notifications,
    Account,
    Connections,
    Users,
    Models,
    Errors,
    Performance,
    Usage,
    Context,
    Providers,
    Secrets,
    Mcp,
    Modules,
    Environments,
}

impl SettingsPage {
    pub fn label(self) -> &'static str {
        match self {
            Self::General => "General",
            Self::Notifications => "Notifications",
            Self::Account => "Account",
            Self::Connections => "Connected accounts",
            Self::Users => "Users",
            Self::Models => "Models",
            Self::Errors => "Errors",
            Self::Performance => "Performance",
            Self::Usage => "Usage",
            Self::Context => "Context",
            Self::Providers => "Providers",
            Self::Secrets => "Secrets",
            Self::Mcp => "MCP servers",
            Self::Modules => "Modules",
            Self::Environments => "Environments",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ActiveRoute {
    NewChat,
    Chat(String),
    Settings(SettingsPage),
    Desktops,
    Requests,
}

use rune_kit::TextLink;
use std::borrow::Cow;
use std::collections::HashMap;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};

pub const CHAT_HREF: &str = "#/c/";
pub const GROUP_HREF: &str = "#/g/";

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PortalTarget {
    Chat(String),
    Group(String),
    NewChat,
    Desktops,
    Requests,
    Docs {
        id: Option<String>,
        tab: Option<String>,
    },
    Settings(SettingsPage),
}

/// What a sign-in address asks for: `#setup=<token>` (make the first passkey), `#signin=failed`,
/// or `#/desktop?port&state&challenge` (approve the desktop app; `None` when the link is broken).
#[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AuthLink {
    Setup(String),
    SignInFailed,
    Desktop(Option<DesktopLink>),
}

pub use nako_client_auth::DesktopLink;

#[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
pub fn parse_auth_hash(hash: &str) -> Option<AuthLink> {
    let hash = hash.strip_prefix('#').unwrap_or(hash);
    if let Some(query) = hash.strip_prefix("/desktop?") {
        return Some(AuthLink::Desktop(parse_desktop_link(query)));
    }
    let mut setup = None;
    let mut failed = false;
    for (k, v) in url::form_urlencoded::parse(hash.as_bytes()) {
        match &*k {
            "setup" if !v.is_empty() => setup = Some(v.into_owned()),
            "signin" if v == "failed" => failed = true,
            _ => {}
        }
    }
    setup
        .map(AuthLink::Setup)
        .or(failed.then_some(AuthLink::SignInFailed))
}

#[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
fn parse_desktop_link(query: &str) -> Option<DesktopLink> {
    let token = |v: &str| v.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    let (mut port, mut state, mut challenge) = (None, None, None);
    for (k, v) in url::form_urlencoded::parse(query.as_bytes()) {
        match &*k {
            "port" => port = v.parse::<u16>().ok().filter(|p| *p >= 1024),
            "state" => {
                state = Some(v.into_owned()).filter(|v| (16..=128).contains(&v.len()) && token(v))
            }
            "challenge" => challenge = Some(v.into_owned()).filter(|v| v.len() == 43 && token(v)),
            _ => {}
        }
    }
    Some(DesktopLink {
        port: port?,
        state: state?,
        challenge: challenge?,
    })
}

/// Only fetch transcript files through the connected portal, never a path on this device.
pub fn preview_link(href: &str, origin: &str) -> Option<(String, String)> {
    let base = url::Url::parse(origin).ok()?;
    let url = base.join(href).ok()?;
    if url.origin() != base.origin()
        || url.path() != api::FILE_PATH
        || url.query_pairs().any(|(k, v)| k == "download" && v == "1")
    {
        return None;
    }
    let (_, path) = url.query_pairs().find(|(k, _)| k == "path")?;
    let name = chat_filename(&path);
    let query = url.query()?;
    previewable_file(name).then(|| (format!("{}?{query}", api::FILE_PATH), name.to_owned()))
}

/// Known chats, groups and files for resolving references in a transcript.
#[derive(Clone, Debug)]
pub struct RefLookup {
    pub origin: String,
    chat_titles: HashMap<String, String>,
    groups: HashMap<String, (String, String)>,
    files: HashMap<String, Option<String>>,
    pub rev: u64,
}

impl RefLookup {
    pub fn new(
        origin_raw: &str,
        chat_titles: HashMap<String, String>,
        groups: HashMap<String, (String, String)>,
    ) -> Self {
        let origin = normalize_origin(origin_raw);

        // Order-independent cache key for the origin, chat ids and titles, and group ids, names
        // and colors. `with_files` also includes attachment URLs.
        let mut rev = hash_tag(&("origin", &origin));
        for (id, title) in &chat_titles {
            rev ^= hash_tag(&("chat", id, title));
        }
        for (id, (name, color)) in &groups {
            rev ^= hash_tag(&("group", id, name, color));
        }

        Self {
            origin,
            chat_titles,
            groups,
            files: HashMap::new(),
            rev,
        }
    }

    pub fn with_files(mut self, session: &str, blocks: &[TranscriptBlock]) -> Self {
        let mut paths = HashMap::new();
        for block in blocks {
            let (files, row) = match block {
                TranscriptBlock::User { images, row_id, .. } => (images, row_id),
                TranscriptBlock::Assistant { files, row_id, .. } => (files, row_id),
                _ => continue,
            };
            for path in files {
                if (path.starts_with('/') || path.starts_with("~/")) && previewable_file(path) {
                    paths.insert(path, *row);
                }
            }
        }
        for (path, row) in paths {
            let url = file_api_url(session, path, row);
            self.rev ^= hash_tag(&("file", &url));
            // A basename shared by different files must never open an arbitrary one.
            self.files
                .entry(chat_filename(path).to_owned())
                .and_modify(|u| *u = None)
                .or_insert_with(|| Some(url.clone()));
            self.files.insert(path.clone(), Some(url));
        }
        self
    }

    pub fn file_url(&self, name: &str) -> Option<&str> {
        self.files.get(name)?.as_deref()
    }

    pub fn chat_title(&self, id: &str) -> Option<&str> {
        self.chat_titles.get(id).map(String::as_str)
    }

    pub fn chat_label(&self, id: &str) -> String {
        self.chat_title(id)
            .map(str::to_owned)
            .unwrap_or_else(|| short_id(id))
    }

    pub fn group_info(&self, id: &str) -> Option<(&str, &str)> {
        self.groups
            .get(id)
            .map(|(name, color)| (name.as_str(), color.as_str()))
    }

    pub fn group_label(&self, id: &str) -> String {
        self.group_info(id)
            .map(|(name, _)| name)
            .filter(|name| !name.trim().is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| short_id(id))
    }
}

fn hash_tag(val: &impl Hash) -> u64 {
    let mut h = DefaultHasher::new();
    val.hash(&mut h);
    h.finish()
}

/// Valid session / group id (`^[\w.-]+$`).
pub fn is_valid_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

/// Short readable label when the chat/group title isn't loaded yet.
pub fn short_id(id: &str) -> String {
    if id.chars().count() > 10 {
        let prefix: String = id.chars().take(8).collect();
        format!("{prefix}\u{2026}")
    } else {
        id.to_owned()
    }
}

/// Validate the value after `@session:`, stripping a legacy qualifier if present.
pub fn session_id_of(raw: &str) -> Option<&str> {
    let id = match raw.find('/') {
        Some(idx) => &raw[idx + 1..],
        None => raw,
    }
    .trim();
    is_valid_id(id).then_some(id)
}

/// The portal address (`#/c/<id>`, `#/settings/<page>`, `#/docs`, `#/new`) for a route.
#[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
pub fn route_hash(route: &ActiveRoute) -> String {
    match route {
        ActiveRoute::NewChat => "#/new".to_owned(),
        ActiveRoute::Chat(id) => format!("{CHAT_HREF}{id}"),
        ActiveRoute::Settings(page) => format!("#/settings/{}", settings_slug(*page)),
        ActiveRoute::Desktops => "#/desktops".to_owned(),
        ActiveRoute::Requests => "#/requests".to_owned(),
    }
}

#[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
fn settings_slug(page: SettingsPage) -> &'static str {
    match page {
        SettingsPage::General => "general",
        SettingsPage::Notifications => "notifications",
        SettingsPage::Account => "account",
        SettingsPage::Connections => "connections",
        SettingsPage::Users => "users",
        SettingsPage::Models => "models",
        SettingsPage::Errors => "errors",
        SettingsPage::Performance => "performance",
        SettingsPage::Usage => "usage",
        SettingsPage::Context => "context",
        SettingsPage::Providers => "providers",
        SettingsPage::Secrets => "secrets",
        SettingsPage::Mcp => "mcp",
        SettingsPage::Modules => "modules",
        SettingsPage::Environments => "environments",
    }
}

fn settings_page_from_slug(slug: &str) -> Option<SettingsPage> {
    match slug {
        "" | "general" => Some(SettingsPage::General),
        "notifications" => Some(SettingsPage::Notifications),
        "account" => Some(SettingsPage::Account),
        "connections" => Some(SettingsPage::Connections),
        "users" => Some(SettingsPage::Users),
        "models" | "nako" => Some(SettingsPage::Models),
        "errors" => Some(SettingsPage::Errors),
        "performance" => Some(SettingsPage::Performance),
        "usage" => Some(SettingsPage::Usage),
        "context" | "logs" | "gateway-log" => Some(SettingsPage::Context),
        "providers" => Some(SettingsPage::Providers),
        "secrets" => Some(SettingsPage::Secrets),
        "mcp" => Some(SettingsPage::Mcp),
        "modules" => Some(SettingsPage::Modules),
        "environments" => Some(SettingsPage::Environments),
        _ => None,
    }
}

fn percent_decode_lossy(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| raw.to_owned())
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn same_origin_hash(href: &str, origin: &str) -> Option<String> {
    let trimmed = href.trim();
    if trimmed.starts_with("#/") {
        return Some(trimmed.to_owned());
    }
    if let Some(rest) = trimmed.strip_prefix("/#/") {
        return Some(format!("#/{rest}"));
    }
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return None;
    }
    let parsed = url::Url::parse(trimmed).ok()?;
    let target_origin = normalize_origin(trimmed);
    let expected_origin = normalize_origin(origin);
    if expected_origin.is_empty() || !target_origin.eq_ignore_ascii_case(&expected_origin) {
        return None;
    }
    let frag = parsed.fragment()?;
    if frag.starts_with('/') {
        Some(format!("#{frag}"))
    } else {
        None
    }
}

/// Parses any relative portal hash (`#/c/<id>`, `#/g/<id>`, `#/docs`, `#/settings/...`) or
/// same-origin full Portal URL such as `https://portal.nako.bot/beta/#/c/<id>`.
pub fn parse_portal_target(href: &str, origin: &str) -> Option<PortalTarget> {
    let hash = same_origin_hash(href, origin)?;
    if let Some(id) = hash.strip_prefix(CHAT_HREF) {
        return is_valid_id(id).then(|| PortalTarget::Chat(id.to_owned()));
    }
    if let Some(id) = hash.strip_prefix(GROUP_HREF) {
        return is_valid_id(id).then(|| PortalTarget::Group(id.to_owned()));
    }
    if hash == "#/new" {
        return Some(PortalTarget::NewChat);
    }
    if matches!(hash.as_str(), "#/desktops" | "#/settings/desktops") {
        return Some(PortalTarget::Desktops);
    }
    if hash == "#/environments" {
        return Some(PortalTarget::Settings(SettingsPage::Environments));
    }
    if hash == "#/settings" {
        return Some(PortalTarget::Settings(SettingsPage::General));
    }
    if let Some(slug) = hash.strip_prefix("#/settings/") {
        return settings_page_from_slug(slug).map(PortalTarget::Settings);
    }
    if hash == "#/requests" {
        return Some(PortalTarget::Requests);
    }
    if hash == "#/docs" {
        return Some(PortalTarget::Docs {
            id: None,
            tab: None,
        });
    }
    if let Some(rest) = hash.strip_prefix("#/docs/") {
        let (raw_id, raw_query) = match rest.split_once('?') {
            Some((id, q)) => (id, Some(q)),
            None => (rest, None),
        };
        let id = (!raw_id.is_empty()).then(|| percent_decode_lossy(raw_id));
        let tab = raw_query.and_then(|q| {
            q.split('&').find_map(|pair| {
                let (k, v) = pair.split_once('=')?;
                (k == "tab" && !v.is_empty()).then(|| percent_decode_lossy(&v.replace('+', " ")))
            })
        });
        return Some(PortalTarget::Docs { id, tab });
    }
    None
}

fn portal_ref_tag_of(href: &str, origin: &str) -> Option<String> {
    match parse_portal_target(href, origin) {
        Some(PortalTarget::Chat(id)) => Some(format!("@session:{id}")),
        Some(PortalTarget::Group(id)) => Some(format!("@group:{id}")),
        _ => None,
    }
}

fn is_trailing_punct(b: u8) -> bool {
    matches!(b, b',' | b'.' | b';' | b':' | b'!' | b'?' | b')' | b']' | b'}')
}

fn is_word_or_slash(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'/'
}

/// Converts same-origin portal chat and group links (`https://portal.nako.bot/#/c/<id>`,
/// `https://portal.nako.bot/#/g/<id>`, `https://portal.nako.bot/beta/#/c/<id>`, `<url>`,
/// `[label](url)`, bare `#/c/<id>` or `#/g/<id>`) outside fenced code blocks and inline code
/// spans into `@session:<id>` / `@group:<id>` tags.
///
/// Other portal links (docs, settings) and external links stay intact with their custom labels.
pub fn normalize_portal_chat_links<'a>(text: &'a str, origin: &str) -> Cow<'a, str> {
    if !text.contains("#/c/") && !text.contains("#/g/") {
        return Cow::Borrowed(text);
    }
    let expected_origin = normalize_origin(origin);
    if expected_origin.is_empty() {
        return Cow::Borrowed(text);
    }

    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut out = String::new();
    let mut copied = 0usize;
    let mut i = 0usize;
    let mut at_line_start = true;
    let mut fence: Option<(u8, usize)> = None;

    while i < len {
        // Track fenced code blocks (``` or ~~~) at line starts.
        if at_line_start {
            let mut j = i;
            let mut spaces = 0usize;
            while j < len && bytes[j] == b' ' && spaces < 3 {
                j += 1;
                spaces += 1;
            }
            if let Some((fch, flen)) = fence {
                let mut k = j;
                while k < len && bytes[k] == fch {
                    k += 1;
                }
                if k - j >= flen {
                    let mut rest = k;
                    while rest < len && matches!(bytes[rest], b' ' | b'\t' | b'\r') {
                        rest += 1;
                    }
                    if rest == len || bytes[rest] == b'\n' {
                        fence = None;
                        i = if rest < len { rest + 1 } else { len };
                        at_line_start = true;
                        continue;
                    }
                }
            } else if j < len && (bytes[j] == b'`' || bytes[j] == b'~') {
                let fch = bytes[j];
                let mut k = j;
                while k < len && bytes[k] == fch {
                    k += 1;
                }
                if k - j >= 3 {
                    fence = Some((fch, k - j));
                    while k < len && bytes[k] != b'\n' {
                        k += 1;
                    }
                    i = if k < len { k + 1 } else { len };
                    at_line_start = true;
                    continue;
                }
            }
        }

        if fence.is_some() {
            at_line_start = bytes[i] == b'\n';
            i += 1;
            continue;
        }

        let b = bytes[i];
        if b == b'\n' {
            at_line_start = true;
            i += 1;
            continue;
        }
        at_line_start = false;

        // Skip inline code spans (`...`, ``...``, etc.).
        if b == b'`' {
            let mut ticks = 0usize;
            while i + ticks < len && bytes[i + ticks] == b'`' {
                ticks += 1;
            }
            let search_start = i + ticks;
            if let Some(close_end) = find_closing_ticks(bytes, search_start, ticks) {
                i = close_end;
                continue;
            }
            i = search_start;
            continue;
        }

        // Case 1: Markdown link `[label](url)` pointing to a portal chat or group URL.
        if b == b'['
            && (i == 0 || bytes[i - 1] != b'!')
            && let Some((end, tag)) = match_portal_ref_markdown_link(text, i, &expected_origin)
        {
            if out.is_empty() {
                out.reserve(len);
            }
            out.push_str(&text[copied..i]);
            out.push_str(&tag);
            copied = end;
            i = end;
            continue;
        }

        // Case 2: Angle-bracket autolink `<https://portal.nako.bot/#/c/<id>>` or `#/g/<id>`.
        if b == b'<'
            && let Some((end, tag)) = match_angle_portal_ref_link(text, i, &expected_origin)
        {
            if out.is_empty() {
                out.reserve(len);
            }
            out.push_str(&text[copied..i]);
            out.push_str(&tag);
            copied = end;
            i = end;
            continue;
        }

        // Case 3: Bare same-origin URL `https://.../#/c/<id>` / `#/g/<id>` or relative `#/c/<id>` / `#/g/<id>`.
        let is_http =
            bytes[i..].starts_with(b"https://") || bytes[i..].starts_with(b"http://");
        let is_rel_ref = bytes[i..].starts_with(b"#/c/")
            || bytes[i..].starts_with(b"/#/c/")
            || bytes[i..].starts_with(b"#/g/")
            || bytes[i..].starts_with(b"/#/g/");
        if (is_http || is_rel_ref) && !preceded_by_link_open(bytes, i) {
            let prev_ok = i == 0 || (!is_word_or_slash(bytes[i - 1]) && bytes[i - 1] != b'<');
            if prev_ok {
                let mut end = i;
                while end < len
                    && bytes[end].is_ascii()
                    && !bytes[end].is_ascii_whitespace()
                    && !matches!(bytes[end], b'<' | b'>' | b'"' | b'\'')
                {
                    end += 1;
                }
                let mut trimmed_end = end;
                while trimmed_end > i && is_trailing_punct(bytes[trimmed_end - 1]) {
                    trimmed_end -= 1;
                }
                if trimmed_end > i
                    && let Some(tag) = portal_ref_tag_of(&text[i..trimmed_end], &expected_origin)
                {
                    if out.is_empty() {
                        out.reserve(len);
                    }
                    out.push_str(&text[copied..i]);
                    out.push_str(&tag);
                    copied = trimmed_end;
                    i = trimmed_end;
                    continue;
                }
            }
        }

        i += 1;
    }

    if copied == 0 {
        Cow::Borrowed(text)
    } else {
        out.push_str(&text[copied..]);
        Cow::Owned(out)
    }
}

fn preceded_by_link_open(bytes: &[u8], i: usize) -> bool {
    i >= 2 && bytes[i - 2] == b']' && bytes[i - 1] == b'('
}

fn find_closing_ticks(bytes: &[u8], mut i: usize, ticks: usize) -> Option<usize> {
    let len = bytes.len();
    while i < len {
        if bytes[i] == b'`' {
            let start = i;
            while i < len && bytes[i] == b'`' {
                i += 1;
            }
            if i - start == ticks {
                return Some(i);
            }
        } else {
            i += 1;
        }
    }
    None
}

fn match_angle_portal_ref_link(text: &str, start: usize, origin: &str) -> Option<(usize, String)> {
    let rest = &text[start + 1..];
    let close = rest.find('>')?;
    let inner = &rest[..close];
    if inner.bytes().any(|b| b.is_ascii_whitespace() || b == b'<') {
        return None;
    }
    let tag = portal_ref_tag_of(inner, origin)?;
    Some((start + 1 + close + 1, tag))
}

fn match_portal_ref_markdown_link(text: &str, start: usize, origin: &str) -> Option<(usize, String)> {
    let rest = &text[start + 1..];
    let label_end = rest.find("](")?;
    let label = &rest[..label_end];
    if label.contains('\n') || label.contains('[') || label.contains(']') {
        return None;
    }
    let after_open = &rest[label_end + 2..];
    let dest_end = after_open.find(')')?;
    let raw_dest = after_open[..dest_end].trim();
    let dest = raw_dest
        .strip_prefix('<')
        .and_then(|s| s.strip_suffix('>'))
        .unwrap_or(raw_dest);
    if dest.bytes().any(|b| b.is_ascii_whitespace()) {
        return None;
    }
    let tag = portal_ref_tag_of(dest, origin)?;
    Some((start + 1 + label_end + 2 + dest_end + 1, tag))
}

/// A resolved chat, group or attachment reference found inside plain text.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TagMatch {
    pub range: std::ops::Range<usize>,
    pub target: String,
    pub label: String,
}

pub fn find_tag_matches(run: &str, refs: &RefLookup) -> Vec<TagMatch> {
    let mut matches = Vec::new();
    for_each_mention(run, |range, is_group, id| {
        let (target, label) = if is_group {
            (format!("{GROUP_HREF}{id}"), refs.group_label(id))
        } else {
            (format!("{CHAT_HREF}{id}"), refs.chat_label(id))
        };
        matches.push(TagMatch { range, target, label });
    });
    if refs.files.is_empty() || !run.contains('.') {
        return matches;
    }
    let mut offset = 0;
    for token in run.split_inclusive(char::is_whitespace) {
        let word = token
            .trim_end()
            .trim_start_matches(['(', '[', '"', '\'', '`'])
            .trim_end_matches([')', ']', '"', '\'', '`', '.', ',', ':', ';', '!', '?']);
        if let Some(url) = refs.file_url(word) {
            let start = offset + token.find(word).unwrap();
            matches.push(TagMatch {
                range: start..start + word.len(),
                target: url.to_owned(),
                label: word.to_owned(),
            });
        }
        offset += token.len();
    }
    matches.sort_by_key(|m| m.range.start);
    matches.dedup_by(|later, earlier| later.range.start < earlier.range.end);
    matches
}

pub fn for_each_mention(run: &str, mut visit: impl FnMut(std::ops::Range<usize>, bool, &str)) {
    if !run.contains("@session:") && !run.contains("@group:") {
        return;
    }

    let bytes = run.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;

    while i < len {
        if bytes[i] != b'@' {
            i += 1;
            continue;
        }

        let prev_ok = i == 0 || (!is_word_or_slash(bytes[i - 1]) && !preceded_by_link_open(bytes, i));
        if !prev_ok {
            i += 1;
            continue;
        }

        let (is_group, prefix_len) = if run[i..].starts_with("@session:") {
            (false, "@session:".len())
        } else if run[i..].starts_with("@group:") {
            (true, "@group:".len())
        } else {
            i += 1;
            continue;
        };

        let val_start = i + prefix_len;
        if val_start >= len {
            break;
        }

        let (raw_val, match_end) = if matches!(bytes[val_start], b'`' | b'"' | b'\'') {
            let quote = bytes[val_start];
            let rest = &run[val_start + 1..];
            if let Some(close) = rest.find([quote as char, '\n'])
                && rest.as_bytes()[close] == quote
                && close > 0
            {
                (&rest[..close], val_start + 1 + close + 1)
            } else {
                i = val_start;
                continue;
            }
        } else {
            let mut end = val_start;
            while end < len && bytes[end].is_ascii() && !bytes[end].is_ascii_whitespace() {
                end += 1;
            }
            let mut trimmed_end = end;
            while trimmed_end > val_start && is_trailing_punct(bytes[trimmed_end - 1]) {
                trimmed_end -= 1;
            }
            (&run[val_start..trimmed_end], trimmed_end)
        };

        if let Some(id) = session_id_of(raw_val) {
            visit(i..match_end, is_group, id);
            i = match_end;
        } else {
            i = val_start;
        }
    }
}

/// Finds bare `http://` and `https://` addresses in a plain text run, without the sentence
/// punctuation or unmatched closing bracket that follows them.
pub fn find_bare_urls(run: &str) -> Vec<std::ops::Range<usize>> {
    let bytes = run.as_bytes();
    let mut out = Vec::new();
    let mut i = 0usize;
    while let Some(found) = run[i..].find("http") {
        let start = i + found;
        let rest = &run[start..];
        let prefix = if rest.starts_with("https://") {
            8
        } else if rest.starts_with("http://") {
            7
        } else {
            i = start + 4;
            continue;
        };
        if start > 0 && bytes[start - 1].is_ascii_alphanumeric() {
            i = start + prefix;
            continue;
        }
        let mut end = start
            + rest
                .find(|c: char| c.is_whitespace() || matches!(c, '<' | '>' | '"'))
                .unwrap_or(rest.len());
        while end > start + prefix {
            let last = bytes[end - 1];
            let open = match last {
                b')' => b'(',
                b']' => b'[',
                b'}' => b'{',
                b'.' | b',' | b';' | b':' | b'!' | b'?' | b'\'' => 0,
                _ => break,
            };
            let url = &bytes[start..end];
            if open != 0
                && url.iter().filter(|&&b| b == last).count()
                    <= url.iter().filter(|&&b| b == open).count()
            {
                break;
            }
            end -= 1;
        }
        if end > start + prefix {
            out.push(start..end);
        }
        i = end.max(start + prefix);
    }
    out
}

pub fn find_tag_links(run: &str, refs: &RefLookup) -> Vec<TextLink> {
    find_tag_matches(run, refs)
        .into_iter()
        .map(|m| TextLink::new(m.range, m.target).text(m.label))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_lookup() -> RefLookup {
        let mut chat_titles = HashMap::new();
        chat_titles.insert(
            "20261209_005024_7025ca7d".into(),
            "Indy lease cleanup".into(),
        );
        let mut groups = HashMap::new();
        groups.insert("grp-rune".into(), ("Rune".into(), "rose".into()));
        RefLookup {
            origin: "https://portal.nako.bot".into(),
            chat_titles,
            groups,
            files: HashMap::new(),
            rev: 1,
        }
    }

    #[test]
    fn parses_portal_routes_and_ignores_external_urls() {
        let origin = "https://portal.nako.bot";
        assert_eq!(
            parse_portal_target("https://portal.nako.bot/#/c/20261209_005024_7025ca7d", origin),
            Some(PortalTarget::Chat("20261209_005024_7025ca7d".into()))
        );
        assert_eq!(
            parse_portal_target(
                "https://portal.nako.bot/beta/#/c/20261209_005024_7025ca7d",
                origin
            ),
            Some(PortalTarget::Chat("20261209_005024_7025ca7d".into()))
        );
        assert_eq!(
            parse_portal_target("#/c/ses-1", origin),
            Some(PortalTarget::Chat("ses-1".into()))
        );
        assert_eq!(
            parse_portal_target("#/g/grp-rune", origin),
            Some(PortalTarget::Group("grp-rune".into()))
        );
        assert_eq!(
            parse_portal_target("https://portal.nako.bot/#/new", origin),
            Some(PortalTarget::NewChat)
        );
        assert_eq!(
            parse_portal_target("https://portal.nako.bot/#/settings/models", origin),
            Some(PortalTarget::Settings(SettingsPage::Models))
        );
        assert_eq!(
            parse_portal_target("https://portal.nako.bot/#/settings/context", origin),
            Some(PortalTarget::Settings(SettingsPage::Context))
        );
        assert_eq!(
            parse_portal_target("https://portal.nako.bot/#/settings/logs", origin),
            Some(PortalTarget::Settings(SettingsPage::Context))
        );
        assert_eq!(
            parse_portal_target("https://portal.nako.bot/#/settings/gateway-log", origin),
            Some(PortalTarget::Settings(SettingsPage::Context))
        );
        assert_eq!(
            parse_portal_target(
                "https://portal.nako.bot/#/docs/erp%20guide?tab=Setup+Guide",
                origin
            ),
            Some(PortalTarget::Docs {
                id: Some("erp guide".into()),
                tab: Some("Setup Guide".into()),
            })
        );
        assert_eq!(
            parse_portal_target("https://example.com/#/c/ses-1", origin),
            None
        );
        assert_eq!(
            parse_portal_target("https://portal.nako.bot/api/files/foo", origin),
            None
        );
    }

    #[test]
    fn normalizes_bare_portal_chat_links_to_session_tags_outside_code() {
        let origin = "https://portal.nako.bot";
        assert_eq!(
            normalize_portal_chat_links(
                "check https://portal.nako.bot/#/c/20261209_005024_7025ca7d.",
                origin
            ),
            "check @session:20261209_005024_7025ca7d."
        );
        assert_eq!(
            normalize_portal_chat_links(
                "beta (https://portal.nako.bot/beta/#/c/ses-1) and <https://portal.nako.bot/#/c/ses-2>",
                origin
            ),
            "beta (@session:ses-1) and @session:ses-2"
        );
        assert_eq!(
            normalize_portal_chat_links(
                "[https://portal.nako.bot/#/c/ses-3](https://portal.nako.bot/#/c/ses-3)",
                origin
            ),
            "@session:ses-3"
        );
        // Custom-labeled portal chat and group links are normalized into tags too.
        assert_eq!(
            normalize_portal_chat_links(
                "see [note] and [lease thread](https://portal.nako.bot/#/c/ses-4) in [rune team](https://portal.nako.bot/#/g/grp-rune) or https://portal.nako.bot/#/g/grp-2",
                origin
            ),
            "see [note] and @session:ses-4 in @group:grp-rune or @group:grp-2"
        );
        // Non-chat/group portal links and external links keep their custom labels.
        let non_ref = "[docs](https://portal.nako.bot/#/docs) and [ext](https://example.com/#/c/ses-8)";
        assert_eq!(normalize_portal_chat_links(non_ref, origin), non_ref);
        // Inline code and fenced code blocks stay untouched.
        let code = "keep `https://portal.nako.bot/#/c/ses-5` and\n```\nhttps://portal.nako.bot/#/c/ses-6\n```\nbut link https://portal.nako.bot/#/c/ses-7";
        assert_eq!(
            normalize_portal_chat_links(code, origin),
            "keep `https://portal.nako.bot/#/c/ses-5` and\n```\nhttps://portal.nako.bot/#/c/ses-6\n```\nbut link @session:ses-7"
        );
        // Different host stays untouched.
        let external = "see https://other.nako.bot/#/c/ses-8";
        assert_eq!(normalize_portal_chat_links(external, origin), external);
        // Multi-byte UTF-8 text and Unicode punctuation adjacent to links must never panic.
        assert_eq!(
            normalize_portal_chat_links(
                "日本語 🎉 https://portal.nako.bot/#/c/ses-9…",
                origin
            ),
            "日本語 🎉 @session:ses-9…"
        );
    }

    #[test]
    fn finds_session_and_group_tags_with_resolved_titles_and_short_ids() {
        let refs = sample_lookup();
        let src = "check @session:20261209_005024_7025ca7d, @session:default/20261209_999999_abcdef01, and @group:grp-rune!";
        let found = find_tag_links(src, &refs);
        assert_eq!(
            found,
            vec![
                TextLink::new(6..39, "#/c/20261209_005024_7025ca7d").text("Indy lease cleanup"),
                TextLink::new(41..82, "#/c/20261209_999999_abcdef01").text("20261209\u{2026}"),
                TextLink::new(88..103, "#/g/grp-rune").text("Rune"),
            ]
        );
        // Must not match inside words/emails/paths.
        assert!(find_tag_links("foo@session:abc path/@group:grp-rune", &refs).is_empty());
    }
}
