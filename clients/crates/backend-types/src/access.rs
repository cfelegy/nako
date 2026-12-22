use crate::SessionCreds;
use nako_client_api as api;
use nako_client_contracts::{
    ChangeRole, ChatConnection, ClaimConnection, GithubToken, GoogleAccess, InviteUser,
    MemberRole, PortalUsers, SelectService, ServiceApplication, SetConnection, UserPrompt,
    WorkService,
};

#[derive(Clone)]
pub struct Sensitive<T>(T);

impl<T> Sensitive<T> {
    pub fn new(value: T) -> Self {
        Self(value)
    }

    pub fn into_inner(self) -> T {
        self.0
    }
}

impl Sensitive<UserPrompt> {
    pub fn prompt(&self) -> &UserPrompt {
        &self.0
    }
}

impl<T> std::fmt::Debug for Sensitive<T> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("[redacted]")
    }
}

#[derive(Debug)]
pub enum AccessRequest {
    Connections,
    Claim(Sensitive<String>),
    StartService(SelectService),
    StartGoogle(GoogleAccess),
    NewGoogleChat,
    ConnectGithub(Sensitive<GithubToken>),
    ConnectApplication(Sensitive<ServiceApplication>),
    DisconnectService(WorkService),
    Connect(String, SetConnection),
    Disconnect(Option<String>, SetConnection),
    Users,
    Prompt(String),
    Invite(InviteUser),
    Role(String, MemberRole),
    Revoke(String),
}

#[derive(Debug)]
pub enum AccessResult {
    Connections(Vec<ChatConnection>),
    ConnectionChanged,
    Browser(WorkService, Sensitive<String>),
    ServiceChanged,
    GoogleChat(String),
    Users(PortalUsers),
    Prompt(Sensitive<UserPrompt>),
    Invitation(String),
    Changed,
}

fn safe_error(message: &'static str) -> impl FnOnce(String) -> String {
    move |error| {
        if error == "401" {
            error
        } else {
            message.into()
        }
    }
}

impl AccessRequest {
    pub async fn run(self, c: &SessionCreds) -> Result<AccessResult, String> {
        use AccessResult::*;
        Ok(match self {
            Self::Connections => Connections(c.call(api::list_connections()).await?.connections),
            Self::Claim(Sensitive(code)) => {
                c.call(api::claim_connection(ClaimConnection { code }))
                    .await
                    .map_err(safe_error(
                        "Couldn’t link this account. Check the code or request a new one.",
                    ))?;
                ConnectionChanged
            }
            Self::NewGoogleChat => GoogleChat(
                c.call(api::new_google_chat())
                    .await
                    .map_err(safe_error(
                        "Couldn’t start a private Google chat. Try again.",
                    ))?
                    .session,
            ),
            Self::StartGoogle(body) => {
                let login = c
                    .call(api::start_google(body))
                    .await
                    .map_err(safe_error("Couldn’t start sign-in. Try again."))?;
                Browser(WorkService::Google, Sensitive(login.url))
            }
            Self::StartService(body) => {
                let service = body.service;
                let login = c
                    .call(api::start_service(body))
                    .await
                    .map_err(safe_error("Couldn’t start sign-in. Try again."))?;
                Browser(service, Sensitive(login.url))
            }
            Self::ConnectGithub(Sensitive(body)) => {
                c.call(api::connect_github(body)).await.map_err(safe_error(
                    "Couldn’t verify this token. Paste a valid personal access token from GitHub.",
                ))?;
                ServiceChanged
            }
            Self::ConnectApplication(Sensitive(body)) => {
                c.call(api::connect_application(body))
                    .await
                    .map_err(safe_error(
                        "Couldn’t connect the application. Check the credentials and try again.",
                    ))?;
                ServiceChanged
            }
            Self::DisconnectService(service) => {
                c.call(api::disconnect_service(SelectService {
                    service,
                    products: None,
                }))
                .await
                .map_err(safe_error("Couldn’t disconnect this account. Try again."))?;
                ServiceChanged
            }
            Self::Connect(id, body) => {
                c.call(api::connect_user(&id, body)).await?;
                ConnectionChanged
            }
            Self::Disconnect(target, body) => {
                c.call(match target {
                    Some(id) => api::disconnect_user(&id, body),
                    None => api::disconnect_self(body),
                })
                .await?;
                ConnectionChanged
            }
            Self::Users => Users(c.call(api::list_users()).await?),
            Self::Prompt(id) => {
                Prompt(Sensitive(c.call(api::get_user_prompt(&id)).await.map_err(
                    safe_error("Couldn’t load the user prompt. Try again."),
                )?))
            }
            Self::Invite(body) => Invitation(c.call(api::invite_user(body)).await?.url),
            Self::Role(account_id, role) => {
                c.call(api::change_role(&account_id, ChangeRole { role }))
                    .await?;
                Changed
            }
            Self::Revoke(account_id) => {
                c.call(api::revoke_user(&account_id)).await?;
                Changed
            }
        })
    }
}

