use crate::icons;
use crate::tags::{group_swatch_pixels, tag_style};
use nako_client_links::{self as links, PortalTarget, RefLookup};
use nako_client_state::AppState;
use rune::{Color, El, Link, LinkPaint, PillStyle, Pixels, Span, TextStyle, col, el, rich, row, text};
use rune_kit::markdown::{Block as MdBlock, Inline as MdInline, Style as MdStyle};
use rune_kit::{CopyButton, Kit, Markdown, MarkdownStyle, TextRole};
use std::rc::Rc;

#[derive(Clone, Copy)]
struct PillMdTheme {
    body: TextStyle,
    text: Color,
    muted: Color,
    accent: Color,
    code_bg: Color,
    pill_bg: Color,
    quote_rule: Color,
    rule: Color,
    selection: Color,
    para_gap: f32,
    list_indent: f32,
    list_gap: f32,
    wrap_anywhere: bool,
    dark: bool,
}

impl PillMdTheme {
    fn from_kit(k: &Kit, muted_mode: bool, wrap_anywhere: bool) -> Self {
        let body = if muted_mode {
            TextStyle {
                line_height: k.text_size(20.0),
                ..k.ty.text_small
            }
        } else {
            TextStyle {
                line_height: k.text_size(22.4),
                ..k.ty.body
            }
        };
        let text = if muted_mode {
            k.c.text_muted
        } else {
            k.c.text_base
        };
        let pill_bg = k.c.text_base.alpha(if k.dark { 0.10 } else { 0.075 });
        Self {
            body,
            text,
            muted: k.c.text_muted,
            accent: k.c.text_accent,
            code_bg: k.c.text_base.alpha(0.08),
            pill_bg,
            quote_rule: k.c.layer_03,
            rule: k.c.border_base,
            selection: k.c.bg_accent.alpha(0.26),
            para_gap: if muted_mode { 8.0 } else { 12.0 },
            list_indent: if muted_mode { 20.0 } else { 24.0 },
            list_gap: if muted_mode { 3.0 } else { 4.0 },
            wrap_anywhere,
            dark: k.dark,
        }
    }
}

pub fn portal_markdown(
    source: &str,
    streaming: bool,
    style: Option<MarkdownStyle>,
    wrap_anywhere: bool,
    refs: &Rc<RefLookup>,
    k: &Kit,
    frames: CodeFrames,
) -> El {
    let normalized = links::normalize_portal_chat_links(source, &refs.origin);
    let src = normalized.as_ref();
    let has_tags = src.contains("@session:") || src.contains("@group:");
    if !has_tags {
        return build_markdown_chunk(src, streaming, style, wrap_anywhere, refs, k, frames);
    }

    let muted_mode = style.is_some();
    let ptheme = PillMdTheme::from_kit(k, muted_mode, wrap_anywhere);
    let chunks = split_markdown_chunks(src);
    let mut stack = col().w_full().gap(ptheme.para_gap);

    for (idx, chunk) in chunks.into_iter().enumerate() {
        let is_tag_chunk = (chunk.contains("@session:") || chunk.contains("@group:"))
            && !chunk_has_fence_or_table(chunk);
        if is_tag_chunk {
            let blocks = rune_kit::markdown::parse(chunk);
            let all_inline_friendly = !blocks.is_empty()
                && blocks.iter().all(|b| {
                    matches!(
                        b,
                        MdBlock::Para(_)
                            | MdBlock::Heading(_, _)
                            | MdBlock::List { .. }
                            | MdBlock::Quote(_)
                            | MdBlock::Rule
                    )
                });
            if all_inline_friendly {
                stack = stack.child(render_pill_blocks(&blocks, ptheme, refs, k).key(format!("pm-p-{idx}")));
                continue;
            }
        }
        let st = if muted_mode {
            Some(muted_markdown_style(k))
        } else {
            None
        };
        stack = stack.child(
            build_markdown_chunk(chunk, streaming, st, wrap_anywhere, refs, k, frames.chunk(idx))
                .key(format!("pm-m-{idx}")),
        );
    }
    stack
}

fn build_markdown_chunk(
    src: &str,
    streaming: bool,
    style: Option<MarkdownStyle>,
    wrap_anywhere: bool,
    refs: &Rc<RefLookup>,
    k: &Kit,
    frames: CodeFrames,
) -> El {
    let refs_file = Rc::clone(refs);
    let refs_open = Rc::clone(refs);
    let refs_find = Rc::clone(refs);
    let refs_style = Rc::clone(refs);
    let refs_help = Rc::clone(refs);
    let accent = k.c.bg_accent;
    let text_base = k.c.text_base;
    let dark = k.dark;

    let mut md = Markdown::new(src)
        .streaming(streaming)
        .selectable(true)
        .code_link(k.role_color(TextRole::Link), move |name| {
            refs_file.file_url(name).map(str::to_owned)
        })
        .text_links(refs.rev, move |run| links::find_tag_links(run, &refs_find))
        .link_style(move |url| portal_link_style(url, &refs_style, accent, text_base, dark))
        .link_help(move |url| portal_link_help(url, &refs_help))
        .on_link_tx(move |s: &mut AppState, url, tx| {
            s.open_link(refs_open.file_url(url).unwrap_or(url), tx)
        });
    if wrap_anywhere {
        md = md.wrap_anywhere(true);
    }
    let style = style.unwrap_or_else(|| MarkdownStyle::from_kit(k));
    if src.contains("```") || src.contains("~~~") {
        frames.apply(md, style, k)
    } else {
        md.render(&style)
    }
}

const CODE_RADIUS: f32 = 12.0;
const CODE_INSET: f32 = 5.0;
const CODE_INNER_RADIUS: f32 = CODE_RADIUS - CODE_INSET;

#[derive(Clone, Copy, Hash)]
pub struct CodeFrames {
    scope: u64,
    copied: Option<u64>,
    phone: bool,
}

impl CodeFrames {
    pub fn new(s: &AppState, phone: bool, scope: impl std::hash::Hash) -> Self {
        Self {
            scope: rune::memo::digest(&scope).0,
            copied: s.copied_code.as_ref().map(|(id, _)| *id),
            phone,
        }
    }

    fn chunk(self, index: usize) -> Self {
        Self { scope: rune::memo::digest(&(self.scope, index)).0, ..self }
    }

    fn apply(self, md: Markdown, style: MarkdownStyle, k: &Kit) -> El {
        let style = style.code_block_radius(CODE_INNER_RADIUS)
            .code_block(k.c.layer_01, k.c.layer_01);
        let kit = Rc::new(k.clone());
        let diff_kit = Rc::clone(&kit);
        md.code_frame_key((self, k.dark, k.ty.small_medium.size.to_bits()))
            .code_frame(move |card, code| {
                let label = code_language(code.language);
                self.frame(card, code.source, label, code.index, &kit)
            })
            .diff_frame(move |card, diff| {
                self.frame(card, diff.source, "Diff", diff.index, &diff_kit)
            })
            .render(&style)
    }

    fn frame(self, card: El, source: &str, label: &str, index: usize, k: &Kit) -> El {
        let id = rune::memo::digest(&(self.scope, label, index)).0;
        let source = source.to_owned();
        let size = if self.phone { 36.0 } else { 30.0 };
        let copy = CopyButton::on_press_tx(move |_: &mut AppState, tx| {
            tx.copy_then(source.clone(), move |s: &mut AppState, result, tx| {
                if result.is_ok() {
                    let mut feedback = rune_kit::CopyButtonState::new();
                    feedback.trigger_tx(CopyButton::DEFAULT_DURATION, tx);
                    s.copied_code = Some((id, feedback));
                    tx.announce("Copied", rune::LiveRegion::Polite);
                } else {
                    tx.announce("Copy failed", rune::LiveRegion::Polite);
                }
            });
        })
        .label("Copy code")
        .copied(self.copied == Some(id))
        .build(k)
        .size(size, size)
        .radius(CODE_INNER_RADIUS)
        .hover(Color::TRANSPARENT)
        .focus_ring_radius(CODE_INNER_RADIUS)
        .hover_fill(k.c.layer_01);
        let header = row().w_full().center_y().pl(12.0).gap(4.0)
            .child(text(label).font(k.ty.small_medium).color(k.c.text_muted).grow(1.0).truncate())
            .child(copy);
        col().w_full().radius(CODE_RADIUS).fill(k.c.layer_02)
            .border(1.0, k.c.border_base)
            .padding(CODE_INSET)
            .gap(4.0)
            .child(header)
            .child(card)
    }
}

fn code_language(language: Option<&str>) -> &str {
    let lang = language.unwrap_or_default();
    match lang.to_ascii_lowercase().as_str() {
        "" | "text" | "txt" | "plain" | "plaintext" => "Plain text",
        "yaml" | "yml" => "YAML",
        "sql" => "SQL",
        "json" => "JSON",
        "html" => "HTML",
        "css" => "CSS",
        "js" | "javascript" => "JavaScript",
        "ts" | "typescript" => "TypeScript",
        "py" | "python" => "Python",
        "md" | "markdown" => "Markdown",
        "rs" | "rust" => "Rust",
        "bash" => "Bash",
        _ => lang,
    }
}

/// Splits markdown into top-level blank-line-separated chunks while keeping fenced code blocks intact.
fn split_markdown_chunks(src: &str) -> Vec<&str> {
    let mut raw_blocks: Vec<&str> = Vec::new();
    let bytes = src.as_bytes();
    let len = bytes.len();
    let mut start = 0usize;
    let mut i = 0usize;
    let mut fence: Option<(u8, usize)> = None;

    while i < len {
        let line_start = i;
        while i < len && bytes[i] != b'\n' {
            i += 1;
        }
        let line_end = i;
        if i < len && bytes[i] == b'\n' {
            i += 1;
        }
        let line = &src[line_start..line_end];
        let trimmed = line.trim();

        if let Some((fch, flen)) = fence {
            let count = trimmed.bytes().take_while(|&b| b == fch).count();
            if count >= flen && trimmed[count..].trim().is_empty() {
                fence = None;
            }
            continue;
        }

        if let Some(&first) = trimmed.as_bytes().first()
            && (first == b'`' || first == b'~')
        {
            let count = trimmed.bytes().take_while(|&b| b == first).count();
            if count >= 3 {
                fence = Some((first, count));
                continue;
            }
        }

        if trimmed.is_empty() {
            let seg = src[start..line_start].trim();
            if !seg.is_empty() {
                raw_blocks.push(seg);
            }
            start = i;
        }
    }
    let tail = src[start..].trim();
    if !tail.is_empty() {
        raw_blocks.push(tail);
    }

    // Merge consecutive non-tag chunks back into single slices so rune_kit::Markdown owns them whole.
    let mut out: Vec<&str> = Vec::new();
    let mut run_start: Option<usize> = None;
    let mut run_end = 0usize;
    let base = src.as_ptr() as usize;

    for blk in raw_blocks {
        let blk_start = blk.as_ptr() as usize - base;
        let blk_end = blk_start + blk.len();
        let is_tag = (blk.contains("@session:") || blk.contains("@group:"))
            && !chunk_has_fence_or_table(blk);
        if is_tag {
            if let Some(rs) = run_start.take() {
                out.push(&src[rs..run_end]);
            }
            out.push(blk);
        } else {
            if run_start.is_none() {
                run_start = Some(blk_start);
            }
            run_end = blk_end;
        }
    }
    if let Some(rs) = run_start {
        out.push(&src[rs..run_end]);
    }
    out
}

fn chunk_has_fence_or_table(chunk: &str) -> bool {
    let mut saw_pipe = false;
    for line in chunk.lines() {
        let t = line.trim();
        if t.starts_with("```") || t.starts_with("~~~") {
            return true;
        }
        if t.contains('|') {
            if saw_pipe && t.bytes().all(|b| matches!(b, b'|' | b'-' | b':' | b' ' | b'\t')) {
                return true;
            }
            saw_pipe = true;
        }
    }
    false
}

fn render_pill_blocks(blocks: &[MdBlock], pt: PillMdTheme, refs: &RefLookup, k: &Kit) -> El {
    let mut stack = col().w_full().gap(pt.para_gap);
    for blk in blocks {
        match blk {
            MdBlock::Para(inl) => {
                stack = stack.child(render_pill_inline(inl, pt.body, pt.text, pt, refs, k));
            }
            MdBlock::Heading(level, inl) => {
                let (size, lh) = match level {
                    1 => (17.0, 24.0),
                    2 => (15.0, 24.0),
                    _ => (13.0, 20.0),
                };
                let font = TextStyle {
                    size: k.text_size(size),
                    weight: 600.0,
                    line_height: k.text_size(lh),
                    ..pt.body
                };
                let col_ink = if *level >= 4 { pt.muted } else { pt.text };
                stack = stack.child(render_pill_inline(inl, font, col_ink, pt, refs, k));
            }
            MdBlock::List { start, items } => {
                let mut list = col().w_full().gap(pt.list_gap);
                for (i, item_blocks) in items.iter().enumerate() {
                    let marker = match start {
                        Some(n) => format!("{}.", n + i as u64),
                        None => "\u{2022}".to_owned(),
                    };
                    list = list.child(
                        row()
                            .w_full()
                            .gap(8.0)
                            .pl((pt.list_indent - 16.0).max(4.0))
                            .child(text(marker).font(pt.body).color(pt.muted))
                            .child(
                                col()
                                    .grow(1.0)
                                    .min_w(0.0)
                                    .child(render_pill_blocks(item_blocks, pt, refs, k)),
                            ),
                    );
                }
                stack = stack.child(list);
            }
            MdBlock::Quote(inner) => {
                stack = stack.child(
                    col()
                        .w_full()
                        .pl(12.0)
                        .border_sides([0.0, 0.0, 0.0, 2.0], pt.quote_rule)
                        .child(render_pill_blocks(
                            inner,
                            PillMdTheme { text: pt.muted, ..pt },
                            refs,
                            k,
                        )),
                );
            }
            MdBlock::Rule => {
                stack = stack.child(el().w_full().h(1.0).fill(pt.rule));
            }
            _ => {}
        }
    }
    stack
}

pub enum PlacedPill {
    Icon(std::ops::Range<usize>, PillStyle),
    Image(std::ops::Range<usize>, PillStyle, Pixels),
}

pub fn portal_pill(
    range: std::ops::Range<usize>,
    target: &PortalTarget,
    refs: &RefLookup,
    bg: Color,
    fg: Color,
) -> Option<PlacedPill> {
    let base = tag_style(bg, fg);
    match target {
        PortalTarget::Group(id) => {
            let color_name = refs.group_info(id).map(|(_, c)| c).unwrap_or("");
            Some(PlacedPill::Image(range, base, group_swatch_pixels(color_name)))
        }
        PortalTarget::Chat(_) => Some(PlacedPill::Icon(range, base.icon(&icons::CHAT_PILL))),
        _ => None,
    }
}

pub fn apply_placed_pills(mut e: El, pills: Vec<PlacedPill>) -> El {
    for p in pills {
        e = match p {
            PlacedPill::Icon(r, st) => e.pill(r, st),
            PlacedPill::Image(r, st, img) => e.pill_with_image(r, st, img),
        };
    }
    e
}

fn render_pill_inline(
    inl: &MdInline,
    font: TextStyle,
    color: Color,
    pt: PillMdTheme,
    refs: &RefLookup,
    _k: &Kit,
) -> El {
    let src = &inl.text;
    // Byte ranges already inside code spans or explicit markdown links are never scanned for `@session:`/`@group:`.
    let mut protected: Vec<(usize, usize)> = inl
        .spans
        .iter()
        .filter(|(_, _, st)| matches!(st, MdStyle::Code | MdStyle::CodePad | MdStyle::Link))
        .map(|&(a, b, _)| (a as usize, b as usize))
        .collect();
    protected.sort_unstable();

    let mut tag_matches: Vec<(usize, usize, String, String)> = Vec::new();
    let mut cursor = 0usize;
    for (pa, pb) in protected {
        if pa > cursor {
            for m in links::find_tag_matches(&src[cursor..pa], refs) {
                tag_matches.push((cursor + m.range.start, cursor + m.range.end, m.target, m.label));
            }
        }
        cursor = cursor.max(pb);
    }
    if cursor < src.len() {
        for m in links::find_tag_matches(&src[cursor..], refs) {
            tag_matches.push((cursor + m.range.start, cursor + m.range.end, m.target, m.label));
        }
    }

    // Rebuild display text and exact byte-offset mapping from original `inl.text` -> `display`.
    let mut display = String::with_capacity(src.len());
    let mut offset_map = vec![0usize; src.len() + 1];
    let mut placed_tags: Vec<(usize, usize, String)> = Vec::with_capacity(tag_matches.len());
    let mut last = 0usize;

    for (orig_start, orig_end, target, label) in tag_matches {
        for (delta, slot) in offset_map[last..=orig_start].iter_mut().enumerate() {
            *slot = display.len() + delta;
        }
        display.push_str(&src[last..orig_start]);
        let new_start = display.len();
        display.push_str(&label);
        let new_end = display.len();
        for slot in &mut offset_map[orig_start + 1..=orig_end] {
            *slot = new_end;
        }
        placed_tags.push((new_start, new_end, target));
        last = orig_end;
    }
    for (delta, slot) in offset_map[last..=src.len()].iter_mut().enumerate() {
        *slot = display.len() + delta;
    }
    display.push_str(&src[last..]);

    let mut spans: Vec<Span> = Vec::new();
    let mut strikes: Vec<(usize, usize)> = Vec::new();
    let mut uncopied: Vec<std::ops::Range<usize>> = Vec::new();
    let mut link_entries: Vec<Link> = Vec::new();
    let mut pills: Vec<PlacedPill> = Vec::new();

    // Explicit markdown links (e.g. `[open lease thread](https://portal.nako.bot/#/c/...)` or external URLs).
    for (orig_a, orig_b, url) in &inl.links {
        let a = offset_map[*orig_a];
        let b = offset_map[*orig_b];
        if a >= b {
            continue;
        }
        let url = refs.file_url(url).unwrap_or(url);
        let help = portal_link_help(url, refs).unwrap_or_default();
        if let Some((span, hover)) = portal_link_style(url, refs, pt.accent, pt.text, pt.dark) {
            spans.push(Span {
                start: a as u32,
                end: b as u32,
                ..span
            });
            link_entries.push(Link::new(a..b, url.to_owned()).hover(hover).help(help));
        } else {
            spans.push(
                Span::new(a, b)
                    .color(pt.accent)
                    .underline(pt.accent.alpha(0.4)),
            );
            link_entries.push(
                Link::new(a..b, url.to_owned())
                    .hover(LinkPaint::new().underline(pt.accent))
                    .help(help),
            );
        }
    }

    // Inline formatting spans from parsed markdown.
    for &(orig_a, orig_b, st) in &inl.spans {
        let (orig_a, orig_b) = (orig_a as usize, orig_b as usize);
        let a = offset_map[orig_a];
        let b = offset_map[orig_b];
        if a >= b {
            continue;
        }
        match st {
            MdStyle::Strong => spans.push(Span::new(a, b).weight(670.0)),
            MdStyle::Em => spans.push(Span::new(a, b).italic()),
            MdStyle::Strike => strikes.push((a, b)),
            MdStyle::CodePad => {
                uncopied.push(a..b);
                spans.push(Span::new(a, b).size((font.size * 0.65).max(1.0)));
            }
            MdStyle::Code => {
                let mut sp = Span::new(a, b).size(font.size * 0.9).bg(pt.code_bg, 3.5);
                sp.mono = true;
                if let Some(url) = refs.file_url(&src[orig_a..orig_b])
                    && !inl
                        .links
                        .iter()
                        .any(|(x, y, _)| *x <= orig_a && orig_b <= *y)
                {
                    sp = sp.color(pt.accent);
                    link_entries.push(Link::new(a..b, url));
                }
                spans.push(sp);
            }
            MdStyle::Link | MdStyle::Math => {}
        }
    }

    // Resolved `@session:` and `@group:` tags rendered as true Rune capsule pills.
    for (a, b, target) in placed_tags {
        if a >= b {
            continue;
        }
        let help = portal_link_help(&target, refs).unwrap_or_default();
        let parsed = links::parse_portal_target(&target, &refs.origin);
        if let Some(ref pt_target) = parsed
            && let Some(placed) = portal_pill(a..b, pt_target, refs, pt.pill_bg, pt.text)
        {
            spans.push(Span::new(a, b).weight(500.0));
            pills.push(placed);
            link_entries.push(
                Link::new(a..b, target)
                    .hover(LinkPaint::new().color(pt.text.alpha(0.72)))
                    .help(help),
            );
        } else {
            spans.push(Span::new(a, b).color(pt.accent).underline(pt.accent.alpha(0.4)));
            link_entries.push(Link::new(a..b, target).help(help));
        }
    }

    let mut e = rich(display, spans)
        .font(font)
        .color(color)
        .exact_lines()
        .wrap_greedy()
        .w_full();
    if pt.wrap_anywhere {
        e = e.wrap_anywhere();
    }
    e = apply_placed_pills(e, pills);
    for (a, b) in strikes {
        e = e.strike(a, b, None);
    }
    for link in link_entries {
        e = e.link(link);
    }
    e = e
        .link_menu(false)
        .on_link(|s: &mut AppState, url, tx| s.open_link(url, tx))
        .selectable(true)
        .selection_color(pt.selection);
    for r in uncopied {
        e = e.uncopied(r);
    }
    e
}

fn portal_link_style(
    url: &str,
    refs: &RefLookup,
    _accent: Color,
    text_base: Color,
    dark: bool,
) -> Option<(Span, LinkPaint)> {
    match links::parse_portal_target(url, &refs.origin)? {
        PortalTarget::Chat(_) | PortalTarget::Group(_) => {
            let rest_ul = text_base.alpha(if dark { 0.34 } else { 0.30 });
            let hover_ul = text_base.alpha(if dark { 0.80 } else { 0.75 });
            Some((
                Span::new(0, 0)
                    .color(text_base)
                    .weight(500.0)
                    .underline(rest_ul),
                LinkPaint::new().color(text_base).underline(hover_ul),
            ))
        }
        PortalTarget::NewChat | PortalTarget::Requests | PortalTarget::Desktops | PortalTarget::Docs { .. } | PortalTarget::Settings(_) => None,
    }
}

pub fn portal_link_help(url: &str, refs: &RefLookup) -> Option<String> {
    match links::parse_portal_target(url, &refs.origin)? {
        PortalTarget::Chat(id) => Some(match refs.chat_title(&id) {
            Some(title) => format!("Open chat · {title} ({id})"),
            None => format!("Open chat · {id}"),
        }),
        PortalTarget::Group(id) => Some(format!("Open group · {}", refs.group_label(&id))),
        PortalTarget::NewChat => Some("Open new chat".to_owned()),
        PortalTarget::Desktops => Some("Open desktops".to_owned()),
        PortalTarget::Requests => Some("Open requests".to_owned()),
        PortalTarget::Docs { .. } => Some("Open docs".to_owned()),
        PortalTarget::Settings(page) => Some(format!("Open Settings · {}", page.label())),
    }
}


pub fn muted_markdown_style(k: &Kit) -> MarkdownStyle {
    let body = TextStyle {
        line_height: k.text_size(20.0),
        ..k.ty.text_small
    };
    let heading = TextStyle {
        weight: 600.0,
        ..body
    };
    let code_block = TextStyle {
        size: k.text_size(12.0),
        line_height: k.text_size(18.0),
        ..k.ty.mono
    };
    MarkdownStyle::from_kit(k)
        .text(k.c.text_muted)
        .muted(k.c.text_faint)
        .heading_color(k.c.text_muted)
        .strong_color(k.c.text_muted)
        .inline_code_text(k.c.text_muted)
        .body_font(body)
        .heading_font(1, heading)
        .heading_font(2, heading)
        .heading_font(3, heading)
        .code_block_font(code_block)
        .paragraph_margin(0.0, 8.0)
        .heading_margin(1, 12.0, 4.0)
        .heading_margin(2, 10.0, 4.0)
        .heading_margin(3, 8.0, 4.0)
        .list(20.0, 3.0)
}

