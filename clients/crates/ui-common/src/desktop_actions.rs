use nako_client_model::{DesktopInfo, DesktopState};
use nako_client_state::AppState;
use rune::Tx;

#[derive(Clone)]
pub enum Primary {
    Open(String, String),
    Start(String),
}
impl Primary {
    pub fn label(&self) -> &'static str {
        match self {
            Self::Open(..) => "Open",
            Self::Start(_) => "Start",
        }
    }
    pub fn run(&self, s: &mut AppState, tx: &mut Tx) {
        s.close_popovers();
        match self {
            Self::Start(name) => s.start_desktop(name.clone()),
            Self::Open(name, instance) => s.open_viewer(name.clone(), instance.clone(), tx),
        }
    }
}
pub fn primary_action(d: &DesktopInfo) -> Option<Primary> {
    match d.state {
        DesktopState::Stopped => Some(Primary::Start(d.name.clone())),
        DesktopState::Running => Some(Primary::Open(d.name.clone(), d.instance.clone()?)),
        DesktopState::Starting => None,
    }
}

