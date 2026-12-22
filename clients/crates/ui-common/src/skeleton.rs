use rune::{El, col, el, row};
use rune_kit::{Kit, Skeleton};

const TURN_USER_WIDTHS: &[f32] = &[240.0, 290.0, 210.0];
const TURN_REPLY_LINES: &[usize] = &[3, 2, 3];

/// Pulsing stand-ins for chat turns (a right-aligned prompt bubble and a left-aligned reply).
pub fn turn_skeletons(count: usize, k: &Kit) -> El {
    let mut stack = col().w_full().gap(16.0).a11y_hidden();
    for i in 0..count {
        let user_w = TURN_USER_WIDTHS[i % TURN_USER_WIDTHS.len()];
        let reply_lines = TURN_REPLY_LINES[i % TURN_REPLY_LINES.len()];
        let user_row = row().w_full().justify_end().child(
            Skeleton::new()
                .size(user_w, 38.0)
                .radius(18.0)
                .color(k.c.layer_02)
                .build(k)
                .key(format!("skel-turn-u-{i}")),
        );
        let assistant_row = col().w_full().max_w(620.0).child(
            Skeleton::new()
                .height(14.0)
                .lines(reply_lines)
                .color(k.c.layer_02)
                .build(k)
                .key(format!("skel-turn-a-{i}")),
        );
        stack = stack.child(
            col()
                .key(format!("skel-turn-{i}"))
                .w_full()
                .gap(16.0)
                .child(user_row)
                .child(assistant_row),
        );
    }
    stack
}

const SIDEBAR_FRACS: &[f32] = &[0.74, 0.58, 0.82, 0.64, 0.50, 0.70];

/// Pulsing 32pt rows for the sidebar chat list while sessions load.
pub fn sidebar_rows(count: usize, k: &Kit) -> El {
    let mut stack = col().key("sidebar-loading-skeleton").w_full().gap(2.0).a11y_hidden();
    for i in 0..count {
        let frac = SIDEBAR_FRACS[i % SIDEBAR_FRACS.len()];
        stack = stack.child(
            row()
                .key(format!("skel-sb-{i}"))
                .w_full()
                .h(32.0)
                .center_y()
                .px(8.0)
                .child(
                    el().w_frac(frac)
                        .child(Skeleton::new().height(12.0).color(k.c.layer_02).build(k)),
                ),
        );
    }
    stack
}

const LIST_FRACS: &[f32] = &[0.62, 0.48, 0.72, 0.54, 0.66, 0.44];

/// Pulsing list rows for settings pages, docs rail, and search results.
pub fn list_rows(count: usize, detail: bool, k: &Kit) -> El {
    let mut stack = col().w_full().gap(2.0).a11y_hidden();
    for i in 0..count {
        let frac = LIST_FRACS[i % LIST_FRACS.len()];
        let mut inner = col().grow(1.0).min_w(0.0).gap(6.0).child(
            el().w_frac(frac)
                .child(Skeleton::new().height(13.0).color(k.c.layer_02).build(k)),
        );
        if detail {
            inner = inner.child(
                el().w_frac((frac * 0.65).max(0.28))
                    .child(Skeleton::new().height(10.0).color(k.c.layer_02).build(k)),
            );
        }
        stack = stack.child(
            row()
                .key(format!("skel-row-{i}"))
                .w_full()
                .min_h(if detail { 52.0 } else { 36.0 })
                .center_y()
                .px(6.0)
                .py(6.0)
                .child(inner),
        );
    }
    stack
}

/// Pulsing skeleton for Settings > Usage.
pub fn usage_page(k: &Kit) -> El {
    let mut out = col().key("usage-loading-skeleton").w_full().gap(18.0).a11y_hidden();
    for p in 0..2 {
        let mut section = col()
            .key(format!("skel-usage-prov-{p}"))
            .w_full()
            .gap(12.0)
            .child(
                row()
                    .w_full()
                    .center_y()
                    .gap(8.0)
                    .child(Skeleton::new().size(20.0, 20.0).radius(5.0).color(k.c.layer_02).build(k))
                    .child(Skeleton::new().size(if p == 0 { 76.0 } else { 132.0 }, 16.0).color(k.c.layer_02).build(k)),
            )
            .child(usage_account(p, k));

        if p == 0 {
            section = section
                .pb(18.0)
                .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base);
        }
        out = out.child(section);
    }
    out
}

pub fn usage_account(p: usize, k: &Kit) -> El {
    let mut account = col().w_full().gap(12.0).a11y_hidden()
        .child(Skeleton::new().size(148.0, 13.0).color(k.c.layer_02).build(k));

    for w in 0..2 {
        account = account.child(
            col()
                .key(format!("skel-usage-win-{p}-{w}"))
                .w_full()
                .gap(6.0)
                .child(
                    row()
                        .w_full()
                        .center_y()
                        .gap(12.0)
                        .child(Skeleton::new().size(52.0, 12.0).color(k.c.layer_02).build(k))
                        .child(
                            el().grow(1.0)
                                .min_w(0.0)
                                .child(Skeleton::new().height(6.0).radius(3.0).color(k.c.layer_02).build(k)),
                        )
                        .child(Skeleton::new().size(64.0, 12.0).color(k.c.layer_02).build(k)),
                )
                .child(Skeleton::new().size(170.0, 10.0).color(k.c.layer_02).build(k)),
        );
    }
    account
}

/// Pulsing skeleton rows for Settings > Logs.
pub fn gateway_log_rows(count: usize, k: &Kit) -> El {
    let mut stack = col().key("logs-loading-skeleton").w_full().a11y_hidden();
    for i in 0..count {
        let primary_frac = if i % 2 == 0 { 0.78 } else { 0.60 };
        stack = stack.child(
            row()
                .key(format!("skel-log-{i}"))
                .w_full()
                .gap(10.0)
                .px(8.0)
                .py(10.0)
                .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base)
                .child(
                    el().pt(2.0).child(
                        Skeleton::new()
                            .size(14.0, 14.0)
                            .radius(4.0)
                            .color(k.c.layer_02)
                            .build(k),
                    ),
                )
                .child(
                    col()
                        .grow(1.0)
                        .min_w(0.0)
                        .gap(7.0)
                        .child(
                            el().w_frac(primary_frac)
                                .child(Skeleton::new().height(12.0).color(k.c.layer_02).build(k)),
                        )
                        .child(
                            el().w_frac(0.40)
                                .child(Skeleton::new().height(10.0).color(k.c.layer_02).build(k)),
                        ),
                ),
        );
    }
    stack
}

/// Pulsing document reader placeholder (title + metadata + two paragraphs).
pub fn doc_reader(k: &Kit) -> El {
    col()
        .key("docs-reader-skeleton")
        .w_full()
        .gap(14.0)
        .a11y_hidden()
        .child(Skeleton::new().size(260.0, 20.0).color(k.c.layer_02).build(k))
        .child(
            row()
                .gap(8.0)
                .child(Skeleton::new().size(88.0, 18.0).radius(6.0).color(k.c.layer_02).build(k))
                .child(Skeleton::new().size(56.0, 18.0).radius(6.0).color(k.c.layer_02).build(k))
                .child(Skeleton::new().size(120.0, 14.0).color(k.c.layer_02).build(k)),
        )
        .child(Skeleton::new().height(13.0).lines(4).color(k.c.layer_02).build(k))
        .child(Skeleton::new().height(13.0).lines(3).color(k.c.layer_02).build(k))
}
