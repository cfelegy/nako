use crate::{ATTACHMENT_THUMB_PT, ActiveModal, ActiveRoute, AppState, LightboxItem, Screen};
use nako_client_backend_types::{BackendCmd, file_api_url};
use nako_client_model::{
    DesktopInfo, TranscriptBlock, build_transcript_blocks, chat_filename, is_image_path,
    audio_format, is_video_path,
};
#[cfg(target_arch = "wasm32")]
use nako_client_model::is_html_path;
#[cfg(target_os = "android")]
use nako_client_preview::android_html;
#[cfg(any(target_arch = "wasm32", target_os = "macos", target_os = "windows"))]
use nako_client_preview::html;
use nako_client_preview::{MAX_BYTES, Page, TOO_LARGE, Table, UNAVAILABLE, parse};
use nako_rune_ui::lightbox::{LightboxHost, LightboxState};
use rune::{FileHandle, Image, ImageCache, ImageLimits, Player, PlayerState, TextEdit, Tx};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;
use std::time::Duration;

impl LightboxHost for AppState {
    fn lightbox_mut(&mut self) -> &mut LightboxState {
        &mut self.lightbox
    }

    fn step_lightbox(&mut self, delta: isize) {
        if matches!(self.modal, ActiveModal::Video) {
            self.step_video(delta);
        } else {
            AppState::step_lightbox(self, delta);
        }
    }
}

// Rune shows only the first frame once an animation outgrows its memory budget.
// Streaming keeps long ones playing, but web can't stream and treats the
// threshold as a lower budget, so it keeps the default.
fn load_original(cache: &ImageCache, bytes: impl Into<Arc<[u8]>>) -> Image {
    if cfg!(target_arch = "wasm32") {
        return cache.load(bytes);
    }
    cache.load_with_limits(bytes, ImageLimits::new().with_stream_animations_over(4 * 1024 * 1024))
}

struct Original {
    url: String,
    request: Arc<()>,
    loaded: Option<(Image, Arc<[u8]>)>,
    ready: bool,
}

impl AppState {
    pub fn lightbox_image(&self, url: &str) -> Option<&Image> {
        if let Some(original) = &self.chat_files.original
            && original.url == url && original.ready
            && let Some((image, _)) = &original.loaded
        {
            return Some(image);
        }
        self.fetched_images.get(url)
    }

    pub(super) fn original_bytes(&self, url: &str) -> Option<&Arc<[u8]>> {
        if let Some(original) = &self.chat_files.original
            && original.url == url
            && let Some((_, bytes)) = &original.loaded
        {
            return Some(bytes);
        }
        self.fetched_image_bytes.get(url)
    }

    // Keep just the selected original alive. The preview stays on screen until
    // the upload wakes us for a layout pass with the original dimensions.
    pub fn poll_original(&mut self) -> bool {
        let selected = match &self.modal {
            ActiveModal::Lightbox { items, index } => items.get(*index),
            _ => None,
        };
        let Some(item) = selected.filter(|item| self.fetched_images.contains_key(&item.url)) else {
            return self.chat_files.original.take().is_some();
        };
        self.chat_files.original.take_if(|o| o.url != item.url);
        if self.chat_files.original.is_none() {
            let request = Arc::new(());
            let loaded = if let Some(bytes) = self.fetched_image_bytes.get(&item.url) {
                Some((load_original(&self.image_cache, bytes.clone()), bytes.clone()))
            } else {
                self.send_cmd(BackendCmd::FetchPreview {
                    url: item.url.clone(),
                    thumbnail: false,
                    request: request.clone(),
                });
                None
            };
            self.chat_files.original = Some(Original {
                url: item.url.clone(),
                request,
                loaded,
                ready: false,
            });
        }
        let Some(original) = &mut self.chat_files.original else { return false };
        let Some((image, _)) = &original.loaded else { return false };
        if !image.is_ready() || image.error().is_some() {
            return false;
        }
        // Web uploads on draw, so there is no background upload to wait for.
        let ready = cfg!(target_arch = "wasm32")
            || rune::gpu_ready_instant().is_none()
            || image.is_animated()
            || image.is_resident();
        if !ready {
            image.warm();
        }
        let changed = original.ready != ready;
        original.ready = ready;
        changed
    }
}


#[derive(Clone, Debug)]
pub struct Preview {
    pub name: String,
    pub loading: bool,
    pub url: Option<String>,
    pub decoding: Option<Image>,
    pub request: Arc<()>,
    pub bytes: Option<Arc<Vec<u8>>>,
    pub index: usize,
    pub count: usize,
    pub content: Content,
}

#[derive(Clone, Debug)]
pub enum Content {
    Loading,
    Image(Image),
    #[cfg(any(target_arch = "wasm32", target_os = "macos", target_os = "windows"))]
    Html(html::View),
    Table(Table),
    Text(String),
    Error(&'static str),
}

impl AppState {
    pub fn load_attachment_thumbnail(key: String, file: FileHandle) {
        if file.size().is_some_and(|n| n > MAX_BYTES) {
            return;
        }
        let finish = move |bytes: std::io::Result<Vec<u8>>| {
            if let Ok(bytes) = bytes
                && bytes.len() as u64 <= MAX_BYTES
                && let Some(app) = crate::runtime::app_handle()
            {
                app.update(move |s, _| {
                    let preview = s.image_cache.load_scaled(bytes, ATTACHMENT_THUMB_PT, 2.0);
                    if let Some(item) = s.pending_attachments().find(|a| a.key == key) {
                        item.preview = Some(preview);
                    }
                });
            }
        };
        let limit = MAX_BYTES as usize + 1;
        #[cfg(not(target_arch = "wasm32"))]
        let _ = rune::task::spawn("attachment-thumbnail", move || {
            finish(file.read_range_bytes(0, limit));
        });
        #[cfg(target_arch = "wasm32")]
        wasm_bindgen_futures::spawn_local(async move {
            finish(file.read_range(0, limit).await);
        });
    }

    pub fn preview_attachment(&mut self, idx: usize) {
        let Some(item) = self.attachments.get(idx) else {
            return;
        };
        let file = item.handle.clone().unwrap_or_else(|| match &item.bytes {
            Some(bytes) => FileHandle::from_bytes(&item.name, bytes.clone()),
            None => FileHandle::from_path(&item.path),
        });
        let mut preview = Preview::new(item.name.clone(), None);
        preview.load(Some(file), 0);
        self.lightbox.reset();
        self.modal = ActiveModal::Attachment(Box::new(preview));
    }

    pub fn preview_chat_file(&mut self, url: String, name: String) {
        let preview = Preview::new(name, Some(url.clone()));
        #[cfg(target_arch = "wasm32")]
        if nako_client_model::is_html_path(&preview.name) && nako_client_api::is_file(&url) {
            let mut preview = preview;
            preview.loading = false;
            preview.content = Content::Html(html::View::new(url.into()));
            self.modal = ActiveModal::Attachment(Box::new(preview));
            return;
        }
        self.send_cmd(nako_client_backend_types::BackendCmd::FetchPreview {
            url,
            thumbnail: false,
            request: preview.request.clone(),
        });
        self.lightbox.reset();
        self.modal = ActiveModal::Attachment(Box::new(preview));
    }

    pub fn receive_preview(&mut self, request: Arc<()>, bytes: Option<Vec<u8>>) {
        if let ActiveModal::Lightbox { items, index } = &self.modal
            && let Some(original) = &mut self.chat_files.original
            && Arc::ptr_eq(&original.request, &request)
            && items.get(*index).is_some_and(|item| item.url == original.url)
        {
            if let Some(bytes) = bytes {
                let bytes: Arc<[u8]> = bytes.into();
                original.loaded = Some((load_original(&self.image_cache, bytes.clone()), bytes));
            }
            return;
        }
        let ActiveModal::Attachment(p) = &mut self.modal else {
            return;
        };
        if !Arc::ptr_eq(&p.request, &request) {
            return;
        }
        if let Some(bytes) = bytes {
            #[cfg(target_os = "android")]
            if nako_client_model::is_html_path(&p.name) {
                if android_html::show(&bytes, &p.name) {
                    self.close_modal();
                } else {
                    p.loading = false;
                    p.content = Content::Error(UNAVAILABLE);
                }
                return;
            }
            #[cfg(any(target_os = "macos", target_os = "windows"))]
            if nako_client_model::is_html_path(&p.name) {
                p.loading = false;
                p.content = Content::Html(html::View::new(String::from_utf8_lossy(&bytes).into()));
                return;
            }
            p.bytes = Some(Arc::new(bytes));
            p.load(None, 0);
        } else {
            p.loading = false;
            p.content =
                Content::Error("This file is no longer available or is too large to preview.");
        }
    }

    pub fn save_preview(&mut self, tx: &mut rune::Tx) {
        if let ActiveModal::Attachment(p) = &self.modal {
            if let Some(bytes) = &p.bytes {
                Self::save_file(bytes.clone(), p.name.clone(), tx);
            } else if let Some(url) = &p.url {
                self.download_chat_file(url.clone(), p.name.clone(), tx);
            }
        }
    }

    // Decoding wakes the app, but a layout pass is needed to fit the actual dimensions.
    pub fn finish_preview_decode(&mut self, tx: &mut rune::Tx) -> bool {
        let ActiveModal::Attachment(p) = &mut self.modal else {
            return false;
        };
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        if let Content::Html(view) = &p.content && !view.mount(false) {
            p.content = Content::Error(UNAVAILABLE);
            return true;
        }
        let Some(img) = p.decoding.take_if(|img| img.is_ready()) else {
            return false;
        };
        p.loading = false;
        p.content = Content::Image(img);
        self.lightbox.reset();
        tx.focus_when_shown(crate::LIGHTBOX_KEY, false);
        true
    }

    pub fn step_preview(&mut self, delta: isize) {
        let ActiveModal::Attachment(p) = &mut self.modal else {
            return;
        };
        let next = p.index.saturating_add_signed(delta);
        if next != p.index && next < p.count && !p.loading {
            p.load(None, next);
        }
    }
}

impl Preview {
    pub fn new(name: String, url: Option<String>) -> Self {
        Self {
            name,
            url,
            loading: true,
            decoding: None,
            request: Arc::new(()),
            bytes: None,
            index: 0,
            count: 1,
            content: Content::Loading,
        }
    }

    pub fn downloadable(&self) -> bool {
        self.url.is_some() && !matches!(self.content, Content::Loading)
    }

    pub fn load(&mut self, file: Option<FileHandle>, index: usize) {
        self.loading = true;
        let request = self.request.clone();
        let name = self.name.to_ascii_lowercase();
        let cached = self.bytes.clone();
        let finish = move |data: Result<Arc<Vec<u8>>, &'static str>| {
            let mut cache = None;
            let page = data.and_then(|bytes| {
                if bytes.len() as u64 > MAX_BYTES {
                    return Err(TOO_LARGE);
                }
                if is_image_path(&name) {
                    return Ok(Page::Image(Arc::unwrap_or_clone(bytes)));
                }
                let page = std::panic::catch_unwind(|| parse(&name, &bytes, index, 2048.0))
                    .unwrap_or(Err(UNAVAILABLE))?;
                if matches!(page, Page::Pdf { count: 2.., .. } | Page::Table(_, 2..)) {
                    cache = Some(bytes);
                }
                Ok(page)
            });
            if let Some(app) = crate::runtime::app_handle() {
                app.update(move |s, tx| {
                    let ActiveModal::Attachment(p) = &mut s.modal else {
                        return;
                    };
                    // Closing and reopening even the same file invalidates the old result.
                    if !Arc::ptr_eq(&p.request, &request) {
                        return;
                    }
                    p.index = index;
                    if p.url.is_none() {
                        p.bytes = cache;
                    }
                    match page {
                        Ok(Page::Image(bytes)) => {
                            p.decoding = Some(if name.ends_with(".svg") {
                                s.image_cache.svg(bytes, 2048.0, 1.0)
                            } else {
                                load_original(&s.image_cache, bytes)
                            });
                        }
                        Ok(Page::Pdf { rgba, width, height, count }) => {
                            p.count = count;
                            p.decoding = Some(s.image_cache.rgba(width, height, rgba));
                        }
                        Ok(Page::Table(table, count)) => {
                            p.count = count;
                            p.content = Content::Table(table);
                        }
                        Ok(Page::Text(body)) => p.content = Content::Text(body),
                        Err(err) => p.content = Content::Error(err),
                    }
                    p.loading = p.decoding.is_some();
                    s.finish_preview_decode(tx);
                });
            }
        };
        #[cfg(not(target_arch = "wasm32"))]
        if rune::task::spawn("attachment-preview", move || {
            use std::io::Read;
            finish(if let Some(file) = file {
                let mut data = Vec::new();
                match file
                    .reader()
                    .and_then(|r| r.take(MAX_BYTES + 1).read_to_end(&mut data))
                {
                    Ok(_) => Ok(Arc::new(data)),
                    Err(_) => Err(UNAVAILABLE),
                }
            } else {
                cached.ok_or(UNAVAILABLE)
            });
        })
        .is_err()
        {
            self.loading = false;
            self.content = Content::Error(UNAVAILABLE);
        }
        #[cfg(target_arch = "wasm32")]
        wasm_bindgen_futures::spawn_local(async move {
            finish(match file {
                Some(f) if f.size().is_some_and(|n| n > MAX_BYTES) => Err(TOO_LARGE),
                Some(f) => f.read().await.map(Arc::new).map_err(|_| UNAVAILABLE),
                None => cached.ok_or(UNAVAILABLE),
            });
        });
    }

    pub fn image(&self) -> Option<&Image> {
        if let Content::Image(img) = &self.content {
            Some(img)
        } else {
            None
        }
    }
}

pub enum Thumbnail {
    #[cfg(any(target_arch = "wasm32", target_os = "macos", target_os = "windows"))]
    Html([html::View; 2]),
    Audio(Box<[u8; 256]>),
    Video(Option<Image>),
    Page(Image, f32),
    Lines(Vec<Vec<String>>),
    Unavailable,
}

impl Thumbnail {
    #[cfg(any(target_arch = "wasm32", target_os = "macos", target_os = "windows"))]
    pub fn html(source: std::rc::Rc<str>) -> Self {
        // A docked files grid and an inline tile can be visible at the same time.
        Self::Html(std::array::from_fn(|_| html::View::new(source.clone())))
    }
}

impl AppState {
    pub fn receive_thumbnail(&mut self, request: Arc<()>, bytes: Option<Vec<u8>>) {
        let Some((url, name)) = self.chat_files.thumbnail_target() else {
            return;
        };
        if audio_format(&name).is_some() {
            let thumb = bytes.and_then(|data| data.into_boxed_slice().try_into().ok())
                .map_or(Thumbnail::Unavailable, Thumbnail::Audio);
            self.finish_thumbnail(request, url, thumb);
            return;
        }
        if nako_client_model::is_video_path(&name) {
            let frame = bytes.map(|jpeg| self.image_cache.load(jpeg));
            self.finish_thumbnail(request, url, Thumbnail::Video(frame));
            return;
        }
        let Some(bytes) = bytes else {
            self.finish_thumbnail(request, url, Thumbnail::Unavailable);
            return;
        };
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        if nako_client_model::is_html_path(&name) {
            let thumb = Thumbnail::html(String::from_utf8_lossy(&bytes).into());
            self.finish_thumbnail(request, url, thumb);
            return;
        }
        let done = request.clone();
        let target = url.clone();
        let decode = move || {
            let page = std::panic::catch_unwind(|| {
                #[cfg(target_os = "android")]
                if nako_client_model::is_html_path(&name) {
                    return android_html::thumbnail(&bytes).map(Page::Image).ok_or(UNAVAILABLE);
                }
                parse(&name, &Arc::new(bytes), 0, 320.0)
            });
            if let Some(app) = crate::runtime::app_handle() {
                app.update(move |s, _| {
                    let thumb = match page {
                        #[cfg(target_os = "android")]
                        Ok(Ok(Page::Image(png))) => Thumbnail::Page(s.image_cache.load(png), 2.0 / 3.0),
                        Ok(Ok(Page::Pdf { rgba, width, height, .. })) => Thumbnail::Page(
                            s.image_cache.rgba(width, height, rgba),
                            height as f32 / width as f32,
                        ),
                        Ok(Ok(Page::Table(t, _))) => Thumbnail::Lines(
                            t.rows
                                .into_iter()
                                .take(8)
                                .map(|mut r| {
                                    r.truncate(3);
                                    r
                                })
                                .collect(),
                        ),
                        Ok(Ok(Page::Text(t))) => Thumbnail::Lines(
                            t.lines()
                                .take(8)
                                .map(|l| vec![l.chars().take(80).collect()])
                                .collect(),
                        ),
                        _ => Thumbnail::Unavailable,
                    };
                    s.finish_thumbnail(done, target, thumb);
                });
            }
        };
        #[cfg(not(target_arch = "wasm32"))]
        if rune::task::spawn("file-thumbnail", decode).is_err() {
            self.finish_thumbnail(request, url, Thumbnail::Unavailable);
        }
        #[cfg(target_arch = "wasm32")]
        wasm_bindgen_futures::spawn_local(async move {
            decode();
        });
    }
}

pub struct Video {
    pub file: LightboxItem,
    pub reel: Arc<[LightboxItem]>,
    pub index: usize,
    pub playback: Playback,
    pub speed_open: bool,
    last: Option<(PlayerState, f64, Option<f64>)>,
}

pub enum Playback {
    #[cfg(not(target_arch = "wasm32"))]
    Fetching(Arc<()>),
    #[cfg(not(target_arch = "wasm32"))]
    Unavailable,
    Loaded(Player),
}

impl Playback {
    fn start(source: rune::MediaSource, audio: bool) -> Self {
        let player = if audio {
            Player::audio(source)
        } else {
            Player::new(source)
        };
        player.set_muted(false);
        player.play();
        Self::Loaded(player)
    }
}

#[cfg(not(target_arch = "wasm32"))]
impl Video {
    pub fn waiting_for(&self, request: &Arc<()>) -> bool {
        matches!(&self.playback, Playback::Fetching(r) if Arc::ptr_eq(r, request))
    }
}

impl AppState {
    pub fn play_media(&mut self, file: LightboxItem, reel: Arc<[LightboxItem]>) {
        if !nako_client_api::is_file(&file.url) || !matches!(self.screen, Screen::Main) {
            return;
        }
        if audio_format(&file.name).is_some() {
            self.queue_thumbnail(&file);
        }
        // The browser sends its same-origin cookie. Native decoders get only the
        // bytes from the signed-in client, never a session cookie or local path.
        #[cfg(target_arch = "wasm32")]
        let playback = {
            let url = format!("{}{}", self.origin_str(), file.url);
            Playback::start(rune::MediaSource::Url(url), audio_format(&file.name).is_some())
        };
        #[cfg(not(target_arch = "wasm32"))]
        let playback = {
            let request = Arc::new(());
            self.send_cmd(nako_client_backend_types::BackendCmd::FetchPreview {
                url: file.url.clone(),
                thumbnail: false,
                request: request.clone(),
            });
            Playback::Fetching(request)
        };
        self.lightbox.reset();
        self.chat_files.video = Some(Video {
            index: reel.iter().position(|f| f == &file).unwrap_or(0),
            file,
            reel,
            playback,
            speed_open: false,
            last: None,
        });
        self.modal = ActiveModal::Video;
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn receive_video(&mut self, bytes: Option<Vec<u8>>) {
        if let Some(v) = &mut self.chat_files.video {
            let audio = audio_format(&v.file.name);
            let format = audio.or_else(|| nako_client_model::video_format(&v.file.name));
            v.playback = match (bytes, format) {
                (Some(data), Some((mime, ext))) => {
                    let stream = rune::MediaStream::from_bytes(data.into(), mime, ext);
                    Playback::start(stream.into(), audio.is_some())
                }
                _ => Playback::Unavailable,
            };
        }
    }

    pub fn set_speed_menu(&mut self, open: bool) {
        if let Some(v) = &mut self.chat_files.video {
            v.speed_open = open;
        }
    }

    pub fn step_video(&mut self, delta: isize) {
        let Some(v) = &self.chat_files.video else { return };
        let Some(next) = v.index.checked_add_signed(delta).and_then(|i| v.reel.get(i)) else { return };
        self.play_media(next.clone(), v.reel.clone());
    }

    pub fn hide_video(&mut self) {
        if matches!(self.modal, ActiveModal::Video) {
            self.close_modal();
        } else {
            self.chat_files.video = None;
        }
    }

    pub fn poll_video(&mut self, tx: &mut Tx) -> bool {
        let Some(v) = &mut self.chat_files.video else {
            return false;
        };
        if !matches!(self.screen, Screen::Main) || !matches!(self.modal, ActiveModal::Video) {
            self.hide_video();
            return true;
        }
        let player = match &v.playback {
            Playback::Loaded(player) => player,
            #[cfg(not(target_arch = "wasm32"))]
            _ => return false,
        };
        let state = player.state();
        if matches!(state, PlayerState::Loading | PlayerState::Playing) || player.is_seeking() {
            tx.wake_after(Duration::from_millis(33));
        }
        let current = (state, player.time(), player.duration());
        if v.last.as_ref() == Some(&current) {
            return false;
        }
        v.last = Some(current);
        true
    }
}


#[derive(Default)]
pub struct ChatFiles {
    pub outputs: Vec<LightboxItem>,
    pub sources: Vec<LightboxItem>,
    pub query: TextEdit,
    pub folded: [bool; 3],
    pub collapsed: HashMap<String, Vec<String>>,
    pub docked: bool,
    pub drag_width: Option<f32>,
    pub return_to_grid: bool,
    pub video: Option<Video>,
    original: Option<Original>,
    pub thumbnails: HashMap<String, Thumbnail>,
    pub pending: VecDeque<LightboxItem>,
    pub request: Option<Arc<()>>,
}

impl ChatFiles {
    pub fn all(&self) -> impl Iterator<Item = &LightboxItem> {
        self.outputs.iter().chain(&self.sources)
    }

    pub fn is_empty(&self) -> bool {
        self.outputs.is_empty() && self.sources.is_empty()
    }

    pub fn has(&self, url: &str) -> bool {
        self.all().any(|f| f.url == url)
    }

    pub fn is_thumbnail(&self, request: &Arc<()>) -> bool {
        self.request
            .as_ref()
            .is_some_and(|r| Arc::ptr_eq(r, request))
    }

    pub fn thumbnail_target(&self) -> Option<(String, String)> {
        self.pending
            .front()
            .map(|f| (f.url.clone(), f.name.to_ascii_lowercase()))
    }
}

pub fn inline_key(file: &LightboxItem) -> String {
    let prefix = if is_image_path(&file.name) {
        "img"
    } else {
        "file"
    };
    format!("{prefix}-{}", file.url)
}

pub fn chat_file_item(session: &str, path: &str, row_id: Option<i64>) -> LightboxItem {
    LightboxItem {
        url: if path.starts_with("blob:") {
            path.to_string()
        } else {
            file_api_url(session, path, row_id)
        },
        name: chat_filename(path).to_owned(),
    }
}

impl AppState {
    pub fn chat_desktops(&self) -> &[DesktopInfo] {
        match &self.route {
            ActiveRoute::Chat(id) if self.desktops.session.as_ref() == Some(id) => {
                &self.desktops.rows
            }
            _ => &[],
        }
    }

    pub fn files_wide(&self, viewport: f32) -> bool {
        self.owner()
            && viewport >= crate::BOTH_SIDEBARS_WIDTH
            && matches!(self.route, ActiveRoute::Chat(_) | ActiveRoute::NewChat)
    }

    pub fn files_open(&self, viewport: f32) -> bool {
        (self.files_wide(viewport) && self.config.files_open)
            || self.chat_files.docked
            || matches!(self.modal, ActiveModal::ChatFiles)
    }

    pub fn set_files_open(&mut self, wide: bool, open: bool, tx: &mut Tx) {
        if !open && tx.focus_within("chat-files-dock") {
            tx.return_focus("chat-files-trigger", tx.focus_visible());
        }
        self.chat_files.drag_width = None;
        // Only wide windows keep the panel across chats. Compact docks are temporary.
        self.chat_files.docked = !wide && open;
        if wide {
            self.config.files_open = open;
            self.save_sidebar_layout(tx);
        } else {
            self.sidebar_layout_changed(tx);
        }
    }

    pub fn set_files_docked(&mut self, docked: bool, tx: &mut Tx) {
        self.set_files_open(false, docked, tx);
    }

    pub fn reset_chat_files(&mut self) {
        if matches!(self.modal, ActiveModal::ChatFiles) || self.viewed_file_url().is_some() {
            self.lightbox.reset();
            self.modal = ActiveModal::None;
        }
        self.hide_desktops();
        self.desktops.error = None;
        self.chat_files = ChatFiles::default();
    }

    pub fn sync_chat_files(&mut self) {
        if !self.owner() {
            return;
        }
        let Some(cur) = &self.current else { return };
        let mut outputs = Vec::new();
        let mut sources = Vec::new();
        let mut seen = HashSet::new();
        for block in build_transcript_blocks(&cur.messages, &[])
            .into_iter()
            .rev()
        {
            let (target, paths, row_id) = match block {
                TranscriptBlock::User { images, row_id, .. } => (&mut sources, images, row_id),
                TranscriptBlock::Assistant { files, row_id, .. } => (&mut outputs, files, row_id),
                _ => continue,
            };
            for path in paths {
                if !path.starts_with('/') && !path.starts_with("~/") {
                    continue;
                }
                let file = chat_file_item(&cur.session, &path, row_id);
                if is_image_path(&file.name)
                    && !self.fetched_images.contains_key(&file.url)
                    && !self.failed_images.contains(&file.url)
                    && self.inflight_images.insert(file.url.clone())
                {
                    self.send_cmd(BackendCmd::FetchFile {
                        url: file.url.clone(),
                    });
                }
                if seen.insert(path) {
                    target.push(file);
                }
            }
        }
        self.chat_files.outputs = outputs;
        self.chat_files.sources = sources;
    }

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    pub fn mount_html_thumbnails(&mut self) {
        for thumbnail in self.chat_files.thumbnails.values_mut() {
            if let Thumbnail::Html(views) = thumbnail
                && !views.iter().all(|view| view.mount(true))
            {
                *thumbnail = Thumbnail::Unavailable;
            }
        }
    }

    pub fn queue_thumbnail(&mut self, file: &LightboxItem) {
        let files = &mut self.chat_files;
        #[cfg(target_arch = "wasm32")]
        if is_html_path(&file.name) {
            files.thumbnails.entry(file.url.clone()).or_insert_with(|| {
                Thumbnail::html(format!("{}&thumbnail=1", file.url).into())
            });
            return;
        }
        if !files.thumbnails.contains_key(&file.url) && !files.pending.contains(file) {
            files.pending.push_back(file.clone());
            self.next_thumbnail();
        }
    }

    // Fetch one visible thumbnail at a time. Full previews are separate, user-initiated requests.
    fn next_thumbnail(&mut self) {
        let files = &mut self.chat_files;
        if files.request.is_some() {
            return;
        }
        if let Some(file) = files.pending.front() {
            let request = Arc::new(());
            files.request = Some(request.clone());
            let url = if is_video_path(&file.name) || audio_format(&file.name).is_some() {
                format!("{}&thumbnail=1", file.url)
            } else {
                file.url.clone()
            };
            self.send_cmd(BackendCmd::FetchPreview {
                url,
                thumbnail: true,
                request,
            });
        }
    }

    pub fn finish_thumbnail(&mut self, request: Arc<()>, url: String, thumbnail: Thumbnail) {
        if self.chat_files.is_thumbnail(&request) {
            self.chat_files.thumbnails.insert(url, thumbnail);
            self.chat_files.request = None;
            self.chat_files.pending.pop_front();
            self.next_thumbnail();
        }
    }

    pub fn viewed_file_url(&self) -> Option<&str> {
        match &self.modal {
            ActiveModal::Lightbox { items, index } => items.get(*index).map(|i| i.url.as_str()),
            ActiveModal::Video => self.chat_files.video.as_ref().map(|v| v.file.url.as_str()),
            ActiveModal::Attachment(p) => p.url.as_deref(),
            _ => None,
        }
    }

    pub fn show_in_chat(&mut self, tx: &mut Tx) {
        let Some(url) = self.viewed_file_url().map(str::to_owned) else {
            return;
        };
        self.chat_files.return_to_grid = false;
        self.close_modal();
        self.chat_files
            .collapsed
            .retain(|_, group| !group.contains(&url));
        let Some(file) = self.chat_files.all().find(|f| f.url == url) else {
            return;
        };
        let key = inline_key(file);
        tx.scroll_into_view_in("chat-scroll", &key);
        tx.focus_when_shown(key, true);
    }
}

