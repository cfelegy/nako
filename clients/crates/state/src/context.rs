use super::{ActiveRoute, AppState, BackendCmd, SettingsPage, SettingsState, Tx, contracts};
use nako_rune_ui::{SearchField, SearchQuery, SearchState, SearchTag};
use rune_kit::ComboboxOption;
use std::sync::Arc;

#[derive(Default)]
pub struct ContextSearch {
    pub bar: SearchState,
    pub docs_generation: u64,
    pub filter_error: Option<String>,
    pub filters_generation: u64,
    filters: Option<contracts::GatewayFilters>,
    source: Option<String>,
    platforms: Vec<ComboboxOption>,
    channels: Arc<[ComboboxOption]>,
    people: Arc<[ComboboxOption]>,
    due: Option<f64>,
}

impl ContextSearch {
    pub fn docs_only(&self) -> bool {
        self.bar.query().value("source") == Some("docs")
    }

    pub fn show_docs(&self) -> bool {
        self.bar.query().tags.is_empty() || self.docs_only()
    }

    pub fn open_docs(&mut self) {
        self.bar.set_query(SearchQuery {
            text: self.bar.query().text.clone(),
            tags: vec![SearchTag {
                key: "source".into(),
                id: "docs".into(),
                label: "Docs".into(),
            }],
        });
        self.update_source();
    }

    pub fn set_filters(&mut self, filters: contracts::GatewayFilters) {
        self.filter_error = None;
        self.platforms.clear();
        for channel in &filters.channels {
            if self.platforms.iter().all(|o| o.id != channel.platform) {
                let mut label = channel.platform.clone();
                if let Some(first) = label.get_mut(..1) {
                    first.make_ascii_uppercase();
                }
                self.platforms
                    .push(ComboboxOption::new(&channel.platform, label));
            }
        }
        self.filters = Some(filters);
        self.rebuild_choices();
    }

    // Build these only when the catalog or the source changes, not on every keystroke.
    fn rebuild_choices(&mut self) {
        let source = self.source.as_deref();
        let matches = |p: &str| source.is_none_or(|v| v == p);
        let mut channels = Vec::new();
        let mut people = Vec::new();
        if matches("portal") {
            people.push(ComboboxOption::new("you", "You").detail("portal"));
        }
        people.push(ComboboxOption::new("nako", "Nako"));
        if let Some(filters) = &self.filters {
            for c in filters.channels.iter().filter(|c| matches(&c.platform)) {
                channels.push(
                    ComboboxOption::new(&c.channel, c.name.as_ref().unwrap_or(&c.channel))
                        .detail(&c.platform),
                );
            }
            for p in filters.people.iter().filter(|p| matches(&p.platform)) {
                people.push(
                    ComboboxOption::new(
                        format!("{}:{}", p.platform, p.user),
                        p.name.as_ref().unwrap_or(&p.user),
                    )
                    .detail(&p.platform),
                );
            }
        }
        for choices in [&mut channels, &mut people] {
            choices.sort_by_cached_key(|o| o.label.to_lowercase());
        }
        self.channels = channels.into();
        self.people = people.into();
    }

    fn update_source(&mut self) {
        let source = self.bar.query().value("source");
        if source == self.source.as_deref() {
            return;
        }
        self.source = source.map(str::to_owned);
        self.rebuild_choices();
        if let Some(src) = self.source.as_deref() {
            let mut query = self.bar.query().clone();
            query.tags.retain(|tag| match tag.key.as_str() {
                "source" => true,
                _ if src == "docs" => false,
                "channel" => self.channels.iter().any(|o| o.id == tag.id),
                "from" => self.people.iter().any(|o| o.id == tag.id),
                "outcome" => src != "portal",
                _ => true,
            });
            if &query != self.bar.query() {
                self.bar.set_query(query);
            }
        }
    }

    fn log_query(&self, before: Option<f64>) -> contracts::GatewayLogQuery {
        let query = self.bar.query();
        let values = |key: &str| {
            let values: Vec<_> = query
                .tags
                .iter()
                .filter(|t| t.key == key)
                .map(|t| t.id.clone())
                .collect();
            (!values.is_empty()).then_some(values)
        };
        contracts::GatewayLogQuery {
            platform: values("source"),
            channel: values("channel"),
            user: values("from"),
            kind: values("outcome"),
            to: query.value("to").map(str::to_owned),
            text: (!query.text.is_empty()).then(|| vec![query.text.clone()]),
            before: before.map(|at| at.to_string()),
        }
    }
}

impl SettingsState {
    pub fn context_fields(&self) -> Vec<SearchField> {
        let search = &self.context;
        let mut sources = vec![
            ComboboxOption::new("docs", "Docs"),
            ComboboxOption::new("portal", "Portal"),
        ];
        sources.extend(
            self.log_sources
                .iter()
                .map(|p| ComboboxOption::new(&p.id, &p.label)),
        );
        // A docs deep link doesn't load a log page. Include historical sources too,
        // even if their connector is currently disconnected.
        for option in &search.platforms {
            if !sources.iter().any(|o| o.id == option.id) {
                sources.push(option.clone());
            }
        }
        let mut fields = vec![SearchField::new("source", sources)];
        if !search.docs_only() {
            let portal = search.bar.query().value("source") == Some("portal");
            if !portal {
                fields.push(SearchField::new("channel", search.channels.clone()));
            }
            fields.push(SearchField::new("from", search.people.clone()).multiple());
            fields.push(SearchField::new(
                "to",
                vec![ComboboxOption::new("nako", "Nako")],
            ));
            if !portal {
                fields.push(SearchField::new(
                    "outcome",
                    vec![
                        ComboboxOption::new("replied", "Replied"),
                        ComboboxOption::new("ignored", "Ignored"),
                    ],
                ));
            }
        }
        fields
    }
}

impl AppState {
    pub fn context_changed(&mut self, tx: &mut Tx) {
        self.settings.context.update_source();
        if self.demo_mode {
            return;
        }
        self.settings.context.docs_generation += 1;
        self.settings.log_generation += 1;
        self.settings.log_before = None;
        self.settings.log_selected_key = None;
        self.settings.log_rows.clear();
        self.settings.log_loading = !self.settings.context.docs_only();
        self.settings.page_error = None;
        self.prepare_docs_search();
        let due = tx.clock() + 0.22;
        self.settings.context.due = Some(due);
        tx.wake_at(due);
    }

    pub fn poll_context(&mut self, now: f64, tx: &mut Tx) -> bool {
        let Some(due) = self.settings.context.due else {
            return false;
        };
        if now < due {
            tx.wake_at(due);
            return false;
        }
        self.settings.context.due = None;
        if self.route != ActiveRoute::Settings(SettingsPage::Context) {
            return false;
        }
        self.trigger_context_load();
        true
    }

    pub fn load_context(&mut self, manual: bool) {
        if manual || self.settings.context.filters.is_none() {
            self.settings.context.filter_error = None;
            self.settings.context.filters_generation += 1;
            self.send_cmd(BackendCmd::LoadGatewayFilters(
                self.settings.context.filters_generation,
            ));
        }
        if manual {
            if let Some(id) = self.docs.active_doc_id.clone() {
                self.docs.loading_doc = true;
                self.send_cmd(BackendCmd::LoadDocItem { id, tab: None });
            }
            if self.settings.context.docs_only() {
                self.docs.list = None;
            }
        }
        self.trigger_context_load();
    }

    pub fn trigger_context_load(&mut self) {
        if self.demo_mode {
            return;
        }
        self.settings.context.due = None;
        self.settings.context.docs_generation += 1;
        self.settings.page_error = None;
        if self.settings.context.docs_only() {
            self.settings.log_generation += 1;
            self.settings.log_loading = false;
            if self.docs.list.is_none() && !self.docs.loading_list {
                self.docs.loading_list = true;
                self.send_cmd(BackendCmd::LoadDocsList);
            }
        } else {
            self.trigger_gateway_log_load(None);
        }
        self.prepare_docs_search();
        if self.docs.searching {
            self.send_cmd(BackendCmd::SearchDocs {
                generation: self.settings.context.docs_generation,
                query: self.docs.search_query.clone(),
            });
        }
    }

    fn prepare_docs_search(&mut self) {
        let query = &self.settings.context.bar.query().text;
        let search = self.settings.context.show_docs() && query.chars().count() >= 2;
        self.docs.searching = search;
        self.docs.search_hits.clear();
        self.docs.search_query.clear();
        if search {
            self.docs.search_query.clone_from(query);
        }
    }

    pub fn trigger_gateway_log_load(&mut self, before: Option<f64>) {
        self.settings.page_error = None;
        self.settings.log_loading = true;
        self.settings.log_generation += 1;
        if before.is_none() {
            self.settings.log_before = None;
            self.settings.log_rows.clear();
            self.settings.log_selected_key = None;
        }
        self.send_cmd(BackendCmd::LoadGatewayLog {
            generation: self.settings.log_generation,
            query: self.settings.context.log_query(before),
        });
    }
}
