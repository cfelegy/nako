use nako_client_backend_types::{BackendCmd, Setting};
use nako_client_contracts::{
    ChatConnection, ChatContact, ChatPlatform, GithubToken, GoogleProduct, MemberRole, PortalRole,
    PortalUser, PortalUsers, ServiceApplication, UserPrompt, WorkAccount, WorkService, WorkStatus,
};
use crate::{ActiveModal, ActiveRoute, AppState, SettingsPage};
use rune::{TextEdit, Tx};
use rune_kit::ComboboxState;

pub use nako_client_backend_types::access::{AccessRequest, AccessResult, Sensitive};

struct PendingLogin {
    service: WorkService,
    previous_revision: Option<String>,
    poll_at: f64,
    expires: f64,
}

#[derive(Default)]
pub struct AccessState {
    pub services: Option<Vec<WorkAccount>>,
    pub service_error: Option<String>,
    service_generation: u64,
    pending: Option<PendingLogin>,
    pub github_token: TextEdit,
    pub client_id: TextEdit,
    pub client_secret: TextEdit,
    pub connections: Option<Vec<ChatConnection>>,
    pub connections_failed: bool,
    pub link_code: TextEdit,
    pub external_id: TextEdit,
    pub users: Option<PortalUsers>,
    pub users_filter: TextEdit,
    pub invite_name: TextEdit,
    pub role_picker: ComboboxState,
    pub busy: bool,
    pub error: Option<String>,
    generation: u64,
}

#[derive(Clone, Debug)]
pub enum AccessDialog {
    Slack,
    Github,
    Google {
        products: Vec<GoogleProduct>,
        expanded: bool,
    },
    Application,
    DisconnectService(WorkService),
    Connection {
        back: Option<(PortalUser, MemberRole)>,
        platform: ChatPlatform,
        linked_id: Option<String>,
    },
    User {
        user: Option<PortalUser>,
        role: MemberRole,
    },
    Prompt {
        user: PortalUser,
        role: MemberRole,
        data: Option<Sensitive<UserPrompt>>,
        selected: usize,
        copied: bool,
    },
    Contact {
        contact: ChatContact,
        invite: bool,
        target: Option<String>,
        role: MemberRole,
    },
    InviteLink {
        url: String,
        copied: bool,
    },
    Revoke(PortalUser),
}

impl AccessState {
    pub fn invalidate(&mut self, previous: &Self) {
        self.generation = previous.generation + 1;
        self.service_generation = previous.service_generation + 1;
    }

    pub fn cancel_prompt(&mut self) {
        self.generation += 1;
    }

    pub fn clear_inputs(&mut self) {
        self.link_code = TextEdit::default();
        self.github_token = TextEdit::default();
        self.client_id = TextEdit::default();
        self.client_secret = TextEdit::default();
    }

    pub fn claim(&mut self) -> AccessRequest {
        let code = std::mem::take(&mut self.link_code);
        AccessRequest::Claim(Sensitive::new(code.text.trim().to_owned()))
    }

    pub fn github(&mut self) -> AccessRequest {
        let token = std::mem::take(&mut self.github_token);
        AccessRequest::ConnectGithub(Sensitive::new(GithubToken {
            token: token.text.trim().to_owned(),
        }))
    }

    pub fn application(&mut self) -> AccessRequest {
        let secret = std::mem::take(&mut self.client_secret);
        AccessRequest::ConnectApplication(Sensitive::new(ServiceApplication {
            client_id: self.client_id.text.trim().to_owned(),
            client_secret: secret.text.trim().to_owned(),
        }))
    }
}

impl AppState {
    pub fn owner(&self) -> bool {
        // A signed-in legacy server predates roles and only serves its owner.
        self.me.as_ref().map_or(self.backend.is_none(), |m| {
            m.signed_in && matches!(m.role, None | Some(PortalRole::Owner))
        })
    }

    pub fn settings_allowed(&self, page: SettingsPage) -> bool {
        match page {
            SettingsPage::General | SettingsPage::Account => true,
            SettingsPage::Models | SettingsPage::Providers | SettingsPage::Usage => {
                self.owner() || self.me.as_ref().is_some_and(|m| m.signed_in)
            }
            SettingsPage::Connections => self.me.as_ref().is_some_and(|m| {
                m.signed_in && matches!(m.role, Some(PortalRole::User | PortalRole::Admin))
            }),
            SettingsPage::Users => self
                .me
                .as_ref()
                .is_some_and(|m| m.role == Some(PortalRole::Owner)),
            _ => self.owner(),
        }
    }

    pub fn load_connections(&mut self) {
        self.access.connections = None;
        self.access.connections_failed = false;
        self.request_access(AccessRequest::Connections);
    }

    pub fn load_services(&mut self) {
        if self.route == ActiveRoute::Settings(SettingsPage::Connections)
            && self.settings_allowed(SettingsPage::Connections)
        {
            self.access.service_generation += 1;
            self.send_cmd(BackendCmd::LoadServices(self.access.service_generation));
        }
    }

    pub fn services_loaded(
        &mut self,
        generation: u64,
        result: Result<Vec<WorkAccount>, String>,
        tx: &mut Tx,
    ) {
        if generation != self.access.service_generation {
            return;
        }
        match result {
            Ok(rows) => {
                if let Some(login) = &self.access.pending
                    && rows.iter().any(|r| {
                        r.service == login.service
                            && r.status == WorkStatus::Connected
                            && (login.previous_revision.is_none()
                                || login.previous_revision != r.revision)
                    })
                {
                    self.setting_result(Setting::Service(login.service.as_str()), Ok(()), tx);
                    self.access.pending = None;
                }
                self.access.services = Some(rows);
                self.access.service_error = None;
            }
            Err(error) => self.access.service_error = Some(error),
        }
        if let Some(login) = &mut self.access.pending {
            login.poll_at = tx.clock() + 2.0;
            tx.wake_at(login.poll_at);
        }
    }

    pub fn poll_services(&mut self, now: f64) {
        let Some(login) = &mut self.access.pending else {
            return;
        };
        if self.route != ActiveRoute::Settings(SettingsPage::Connections) || now >= login.expires {
            self.access.pending = None;
        } else if now >= login.poll_at {
            login.poll_at = f64::INFINITY;
            self.load_services();
        }
    }

    fn open_service(&mut self, service: WorkService, url: &str, tx: &mut Tx) {
        if self.route != ActiveRoute::Settings(SettingsPage::Connections) {
            return;
        }
        let failed = |s: &mut AppState| {
            s.access.pending = None;
            s.access.error = Some("Couldn’t open the sign-in page. Try again.".into());
        };
        let generation = self.access.generation;
        let same_portal = url::Url::parse(url).is_ok_and(|target| {
            matches!(target.scheme(), "http" | "https")
                && url::Url::parse(&self.origin_str())
                    .is_ok_and(|origin| origin.origin() == target.origin())
        });
        if !same_portal
            || tx
                .open_url_same_tab_redacted_then(url, move |s: &mut AppState, result, _| {
                    if result.is_err() && s.access.generation == generation {
                        failed(s);
                    }
                })
                .is_err()
        {
            failed(self);
            return;
        }
        let poll_at = tx.clock() + 2.0;
        let previous_revision = self
            .access
            .services
            .iter()
            .flatten()
            .find(|row| row.service == service && row.status == WorkStatus::Connected)
            .and_then(|row| row.revision.clone());
        self.access.pending = Some(PendingLogin {
            service,
            previous_revision,
            poll_at,
            expires: tx.clock() + 600.0,
        });
        tx.wake_at(poll_at);
    }

    #[cfg(target_arch = "wasm32")]
    pub fn finish_service_return(&mut self, result: nako_client_auth::web_auth::ServiceReturn, tx: &mut Tx) {
        use nako_client_auth::web_auth::ServiceReturn;
        if !self.settings_allowed(SettingsPage::Connections) {
            self.banner_error = Some("Sign in with the account you started with.".into());
            return;
        }
        let failed = match result {
            ServiceReturn::Launch(path) => {
                if tx.open_url_same_tab_redacted(&path).is_ok() {
                    return;
                }
                true
            }
            ServiceReturn::Connected => false,
            ServiceReturn::Failed => true,
        };
        self.open_settings(SettingsPage::Connections, tx);
        if failed {
            self.settings.page_error = Some("Couldn’t connect the account. Try again.".into());
        }
    }

    fn directory_has_connections(&self) -> bool {
        self.access
            .users
            .as_ref()
            .is_some_and(|u| u.connections.is_some())
    }

    pub fn link_targets(&self, platform: ChatPlatform) -> impl Iterator<Item = &PortalUser> {
        self.access
            .users
            .iter()
            .flat_map(|data| &data.users)
            .filter(move |u| {
                u.active_member()
                    && !self
                        .access
                        .connections
                        .iter()
                        .flatten()
                        .any(|c| c.account_id == u.account_id && c.platform == platform)
            })
    }

    pub fn edit_contact(&mut self, contact: ChatContact) {
        let invite = self.link_targets(contact.platform).next().is_none();
        self.access.invite_name = TextEdit::new(&contact.name);
        self.access.role_picker = Default::default();
        self.access.error = None;
        self.modal = ActiveModal::Access(AccessDialog::Contact {
            contact,
            invite,
            target: None,
            role: MemberRole::User,
        });
    }

    pub fn edit_user(&mut self, user: Option<&PortalUser>) {
        if user.is_some_and(PortalUser::active_member) && !self.directory_has_connections() {
            self.load_connections();
        }
        self.access.invite_name = Default::default();
        self.access.role_picker = Default::default();
        self.access.error = None;
        self.modal = ActiveModal::Access(AccessDialog::User {
            user: user.cloned(),
            role: if user.is_some_and(|u| u.role == PortalRole::Admin) {
                MemberRole::Admin
            } else {
                MemberRole::User
            },
        });
    }

    pub fn view_user_prompt(&mut self) {
        let ActiveModal::Access(AccessDialog::User {
            user: Some(user),
            role,
        }) = &self.modal
        else {
            return;
        };
        let id = user.account_id.clone();
        self.modal = ActiveModal::Access(AccessDialog::Prompt {
            user: user.clone(),
            role: *role,
            data: None,
            selected: 0,
            copied: false,
        });
        self.request_access(AccessRequest::Prompt(id));
    }

    pub fn request_access(&mut self, request: AccessRequest) {
        self.access.generation += 1;
        self.access.error = None;
        self.access.busy = !matches!(
            request,
            AccessRequest::Connections | AccessRequest::Prompt(_)
        ) || !self.owner();
        self.send_cmd(BackendCmd::Access(self.access.generation, request));
    }

    pub fn access_result(
        &mut self,
        generation: u64,
        result: Result<AccessResult, String>,
        tx: &mut Tx,
    ) {
        use AccessResult::*;
        if generation != self.access.generation {
            return;
        }
        self.access.busy = false;
        let result = match result {
            Ok(value) => value,
            Err(err) => {
                if !self.owner()
                    && self.access.connections.is_none()
                    && !self.access.connections_failed
                {
                    self.access.connections_failed = true;
                } else {
                    self.access.error = Some(err);
                }
                return;
            }
        };
        match result {
            Browser(service, url) => {
                let url = url.into_inner();
                if matches!(self.modal, ActiveModal::Access(AccessDialog::Google { .. })) {
                    self.close_modal();
                }
                self.open_service(service, &url, tx);
            }
            GoogleChat(session) => {
                if self.route == ActiveRoute::Settings(SettingsPage::Connections) {
                    self.open_session(session, tx);
                }
            }
            ServiceChanged => {
                if matches!(
                    self.modal,
                    ActiveModal::Access(
                        AccessDialog::DisconnectService(_)
                            | AccessDialog::Github
                            | AccessDialog::Application
                    )
                ) {
                    self.close_modal();
                }
                self.load_services();
            }
            Connections(rows) => self.access.connections = Some(rows),
            ConnectionChanged => {
                if matches!(
                    self.modal,
                    ActiveModal::Access(
                        AccessDialog::Connection { .. }
                            | AccessDialog::Contact { .. }
                            | AccessDialog::Slack
                    )
                ) {
                    self.close_modal();
                }
                if self.owner() && self.directory_has_connections() {
                    self.request_access(AccessRequest::Users);
                } else {
                    self.load_connections();
                }
            }
            Prompt(prompt) => {
                if let ActiveModal::Access(AccessDialog::Prompt { data, .. }) = &mut self.modal {
                    *data = Some(prompt);
                }
            }
            Users(users) => {
                self.access.connections = users.connections.clone();
                self.access.users = Some(users);
            }
            Invitation(url) => {
                self.modal = ActiveModal::Access(AccessDialog::InviteLink { url, copied: false });
                self.request_access(AccessRequest::Users);
            }
            Changed => {
                self.close_modal();
                self.request_access(AccessRequest::Users);
            }
        }
    }
}
