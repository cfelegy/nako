use rune::{El, NativeView, el};
use std::cell::RefCell;
use std::rc::Rc;

#[cfg(target_arch = "wasm32")]
type Page = web_sys::Element;
#[cfg(not(target_arch = "wasm32"))]
type Page = wry::WebView;

#[derive(Clone)]
pub struct View {
    source: Rc<str>,
    page: Rc<RefCell<Option<Page>>>,
    slot: NativeView,
    #[cfg(not(target_arch = "wasm32"))]
    bounds: Rc<std::cell::Cell<Option<wry::Rect>>>,
    #[cfg(not(target_arch = "wasm32"))]
    visible: Rc<std::cell::Cell<bool>>,
}

impl std::fmt::Debug for View {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        self.slot.fmt(f)
    }
}

impl View {
    pub fn new(source: Rc<str>) -> Self {
        Self {
            source,
            page: Default::default(),
            slot: NativeView::new(),
            #[cfg(not(target_arch = "wasm32"))]
            bounds: Default::default(),
            #[cfg(not(target_arch = "wasm32"))]
            visible: Default::default(),
        }
    }

    pub fn clear(&self) {
        #[cfg(target_arch = "wasm32")]
        if let Some(page) = self.page.take() {
            self.slot.detach_element(&page);
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            self.visible.set(false);
            self.page.take();
        }
    }

    pub fn host(&self, body: El, thumbnail: bool) -> El {
        let view = self.clone();
        let body = body
            .native_view(&self.slot)
            .on_unmount_any(move |_| view.clear());
        #[cfg(target_arch = "wasm32")]
        return self.show_page(body, move |view| view.frame(thumbnail));
        #[cfg(not(target_arch = "wasm32"))]
        let view = self.clone();
        #[cfg(not(target_arch = "wasm32"))]
        body.on_layout_any(move |[_, _, w, h], tx| {
            let bounds = wry::Rect {
                size: wry::dpi::LogicalSize::new(w, h).into(),
                ..Default::default()
            };
            view.bounds.set(Some(bounds));
            if view.slot.in_window()
                && let Some(page) = view.page.borrow().as_ref()
            {
                let _ = page.set_bounds(bounds);
            }
            tx.live_only();
        })
        .on_visible_any({
            let view = self.clone();
            move |visible, tx| {
                if visible {
                    view.visible.set(true);
                    tx.wake_after(std::time::Duration::from_millis(16));
                } else if thumbnail {
                    view.clear();
                }
            }
        })
    }

    pub fn thumbnail(&self, w: f32, h: f32) -> El {
        self.host(el().size(w, h).inert(), true)
    }

    /// Shows the source as an `<img>`, so the browser plays animations too long to decode up front.
    #[cfg(target_arch = "wasm32")]
    pub fn image(&self, fit: &'static str) -> El {
        let view = self.clone();
        let body = el()
            .absolute(0., 0.)
            .w_full()
            .h_full()
            .inert()
            .native_view(&self.slot)
            .on_unmount_any(move |_| view.clear());
        self.show_page(body, move |view| {
            let img = web_sys::window()?.document()?.create_element("img").ok()?;
            img.set_attribute("alt", "").ok()?;
            img.set_attribute("style", &format!("display:block;width:100%;height:100%;object-fit:{fit}")).ok()?;
            img.set_attribute("src", &view.source).ok()?;
            view.slot.attach_element(&img).then_some(img)
        })
    }

    #[cfg(target_arch = "wasm32")]
    fn show_page(&self, body: El, create: impl Fn(&Self) -> Option<Page> + 'static) -> El {
        let view = self.clone();
        body.on_visible_any(move |visible, _| {
            if !visible {
                view.clear();
            } else if view.page.borrow().is_none() {
                view.page.replace(create(&view));
            }
        })
    }

    #[cfg(target_arch = "wasm32")]
    fn frame(&self, thumbnail: bool) -> Option<Page> {
        let doc = web_sys::window()?.document()?;
        let frame = doc.create_element("iframe").ok()?;
        frame.set_attribute("referrerpolicy", "no-referrer").ok()?;
        frame.set_attribute("sandbox", "allow-scripts").ok()?;
        let style = if thumbnail {
            frame.set_attribute("scrolling", "no").ok()?;
            frame.set_attribute("tabindex", "-1").ok()?;
            frame.set_attribute("allow", "autoplay 'none'").ok()?;
            "display:block;border:0;width:400%;height:400%;transform:scale(.25);transform-origin:0 0;pointer-events:none;background:white"
        } else {
            "display:block;border:0;width:100%;height:100%;background:white"
        };
        frame.set_attribute("style", style).ok()?;
        // Use the authenticated, sandboxed document response. A srcdoc would
        // inherit the app's script policy, blocking interactive attachments.
        frame.set_attribute("src", &self.source).ok()?;
        let wrapper = doc.create_element("div").ok()?;
        wrapper.append_child(&frame).ok()?;
        self.slot.attach_element(&wrapper).then_some(wrapper)
    }
}

#[cfg(not(target_arch = "wasm32"))]
impl View {
    // Rune attaches the slot at presentation. WKWebView needs its parent NSWindow
    // already present, so wait for the next poll rather than building during layout.
    pub fn mount(&self, thumbnail: bool) -> bool {
        let Some(bounds) = self.bounds.get() else {
            return true;
        };
        if !self.visible.get() || self.page.borrow().is_some() || !self.slot.in_window() {
            return true;
        }
        // A fixed, tiny host also avoids WebView2's 2 MB NavigateToString limit.
        // Never interpolate the attachment into the host's HTML or give it a bridge.
        let sandbox = if thumbnail {
            r#"<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; frame-src 'self' about:">"#
        } else {
            ""
        };
        let style = if thumbnail {
            "width:400%;height:400%;transform:scale(.25);transform-origin:0 0;pointer-events:none"
        } else {
            "width:100%;height:100%"
        };
        let host = format!(
            r#"<!DOCTYPE html>{sandbox}<style>body{{margin:0;overflow:hidden}}iframe{{border:0;position:absolute;{style}}}</style><body>"#
        );
        // WebView2 reports NavigateToString as a data URL. Allow only our exact host.
        #[cfg(target_os = "windows")]
        let host_url = {
            use base64::{Engine, engine::general_purpose::STANDARD};
            format!(
                "data:text/html;charset=utf-8;base64,{}",
                STANDARD.encode(&host)
            )
        };
        let source = serde_json::to_string(&*self.source).unwrap();
        let script = format!(
            r#"if (window === top) addEventListener('DOMContentLoaded', () => {{
            const frame = document.createElement('iframe');
            frame.setAttribute('sandbox', 'allow-scripts');
            frame.srcdoc = {source};
            document.body.append(frame);
        }}, {{once:true}});"#
        );
        let page = wry::WebViewBuilder::new()
            .with_incognito(true)
            .with_devtools(false)
            .with_autoplay(false)
            .with_focused(false)
            .with_download_started_handler(|_, _| false)
            .with_new_window_req_handler(|_, _| wry::NewWindowResponse::Deny)
            .with_navigation_handler(move |url| {
                #[cfg(target_os = "windows")]
                if url == host_url {
                    return true;
                }
                matches!(url.as_str(), "about:blank" | "about:srcdoc")
            })
            .with_bounds(bounds)
            .with_html(host)
            .with_initialization_script_for_main_only(script, true)
            .build_as_child(&self.slot);
        self.page.replace(page.ok());
        self.page.borrow().is_some()
    }
}
