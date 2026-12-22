/** Sign-in, passkeys, the owner's name, push and inbox routes shared with Rune. */
import { z } from "zod";
import { Acknowledged, Me, PortalRole } from "../contracts.ts";
import { CreateMessage } from "./chat.ts";
import { OwnerAnswer, RequestDecision } from "../gateway/delegation/decision.ts";
export { OwnerAnswer, RequestDecision };

const text = z.string();
const id = text.min(1);
const time = z.number();

export const Passkey = z.object({ id, label: text, created_at: time, last_used_at: time.nullable(), current: z.boolean() });
export const SetOwnerName = z.object({ name: text });
export const OwnerName = z.object({ name: text });
export const OwnerRequest = z.object({
  id, requester: text, place: text, ask: text, nako_ask: text.optional(), link: text.nullable(), created: time, expires: time.nullable(),
  decision: RequestDecision.nullable(), response: text.nullable(), answered: time.nullable(), expired: z.boolean(),
  delivery: text.nullable(),
});
export const RequestCount = z.object({ pending: z.int() });
export const RequestInbox = z.object({ pending: z.int(), items: OwnerRequest.array(), reply_session: id.optional() });
export const RequestConversation = z.object({ lines: text.array() });
export const InboxItem = z.object({ id: z.int(), chat: text, text, created_at: time });

export const PushKey = z.object({ key: text });
export const PushSubscriptionKeys = z.object({ p256dh: id, auth: id });
/** The browser's `PushSubscription.toJSON()`; the server only keeps the endpoint and keys. */
export const PushSubscription = z.object({ endpoint: text, expirationTime: time.nullish(), keys: PushSubscriptionKeys });

export const CredentialType = z.enum(["public-key"]);
export const Requirement = z.enum(["required"]);
export const AttestationConveyance = z.enum(["none"]);
export const PasskeyDescriptor = z.object({ type: CredentialType, id });

export const PasskeyRequestOptions = z.object({
  challenge: id, rpId: text, userVerification: Requirement, allowCredentials: PasskeyDescriptor.array(), timeout: z.int(),
});
export const LoginOptions = z.object({ challenge_id: id, publicKey: PasskeyRequestOptions });
export const PasskeyAssertion = z.object({ id: text, clientDataJSON: text, authenticatorData: text, signature: text });
export const LoginFinish = z.object({ challenge_id: text, credential: PasskeyAssertion });

export const RelyingParty = z.object({ id: text, name: text });
export const PasskeyUser = z.object({ id, name: text, displayName: text });
export const PasskeyParameters = z.object({ type: CredentialType, alg: z.int() });
export const AuthenticatorSelection = z.object({ residentKey: Requirement, userVerification: Requirement });
export const PasskeyCreationOptions = z.object({
  challenge: id, rp: RelyingParty, user: PasskeyUser, pubKeyCredParams: PasskeyParameters.array(),
  authenticatorSelection: AuthenticatorSelection, attestation: AttestationConveyance, excludeCredentials: PasskeyDescriptor.array(),
  timeout: z.int(),
});
/** Omit the one-time `setup` token to register a passkey for the signed-in account. */
export const RegisterOptionsRequest = z.object({ setup: text.nullish() });
export const RegisterOptions = z.object({ challenge_id: id, publicKey: PasskeyCreationOptions });
export const PasskeyAttestation = z.object({ id: text, clientDataJSON: text, attestationObject: text });
/** A missing or empty `label` is saved as "passkey". */
export const RegisterFinish = z.object({ challenge_id: text, label: text.optional(), credential: PasskeyAttestation });

export const DesktopLinkRequest = z.object({ challenge: text });
export const DesktopCode = z.object({ code: id });
export const DesktopSessionQuery = z.object({ code: text, verifier: text });

export const MemberRole = z.enum(["admin", "user"]);
export const AccountStatus = z.enum(["active", "invited", "revoked"]);
export const InviteLink = z.object({ url: id });
export const ChangeRole = z.object({ role: MemberRole });

export const ChatPlatform = z.enum(["slack", "discord"]);
export const SetConnection = z.strictObject({ platform: ChatPlatform, user_id: id });
export const PortalUser = z.object({
  account_id: id, name: text, role: PortalRole, status: AccountStatus, invite_connection: SetConnection.optional(),
});
export const ChatConnection = SetConnection.extend({ account_id: id });
export const ChatContact = SetConnection.extend({ name: text });
export const PortalUsers = z.object({ users: PortalUser.array(), contacts: ChatContact.array().optional(), connections: ChatConnection.array().optional() });
export const PromptProfile = z.object({
  platform: ChatPlatform.optional(), permissions: text, individual: z.boolean(), context: text.optional(),
}).meta({ sensitive: true });
export const UserPrompt = z.object({ profiles: PromptProfile.array(), instructions: text.optional() }).meta({ sensitive: true });
export const InviteUser = z.strictObject({ name: id, role: MemberRole, account_id: id.optional(), connection: SetConnection.optional() });
export const ChatConnections = z.strictObject({ connections: ChatConnection.array() });
export const ClaimConnection = z.strictObject({ code: id }).meta({ sensitive: true });

export const WorkService = z.enum(["github", "erp", "google"]);
export const GoogleProduct = z.enum(["drive", "gmail", "calendar"]);
export const WorkStatus = z.enum(["shared", "connected", "reconnect"]);
export const WorkAccount = z.object({
  service: WorkService, status: WorkStatus, label: text.optional(), application: z.boolean().optional(),
  products: GoogleProduct.array().optional(), revision: text.optional(), regularChats: z.boolean().optional(),
});
export const WorkServices = z.object({ services: WorkAccount.array() });
export const SelectService = z.strictObject({ service: WorkService, products: GoogleProduct.array().optional() });
export const GoogleAccess = z.strictObject({ products: GoogleProduct.array() });
export const GoogleChat = z.object({ session: id });
export const ServiceLogin = z.object({ url: id }).meta({ sensitive: true });
export const GithubToken = z.strictObject({ token: id }).meta({ sensitive: true });
export const ServiceApplication = z.strictObject({ client_id: id, client_secret: id }).meta({ sensitive: true });

export const endpoints = {
  "GET /api/me/services": { name: "list_services", response: WorkServices },
  "POST /api/me/services/start": { name: "start_service", body: SelectService, response: ServiceLogin },
  "POST /api/me/services/google/start": { name: "start_google", body: GoogleAccess, response: ServiceLogin },
  "POST /api/me/services/google/chat": { name: "new_google_chat", response: GoogleChat },
  "POST /api/me/services/github": { name: "connect_github", body: GithubToken, response: Acknowledged },
  "POST /api/me/services/application": { name: "connect_application", body: ServiceApplication, response: Acknowledged },
  "POST /api/me/services/disconnect": { name: "disconnect_service", body: SelectService, response: Acknowledged },
  "GET /api/me/services/callback/erp": { name: "service_callback", response: "redirect" },
  "GET /api/me/services/callback/google": { name: "google_service_callback", response: "redirect" },
  "GET /api/users": { name: "list_users", response: PortalUsers },
  "GET /api/users/{account_id}/prompt": { name: "get_user_prompt", response: UserPrompt },
  "POST /api/users/invite": { name: "invite_user", body: InviteUser, response: InviteLink },
  "POST /api/users/{account_id}/role": { name: "change_role", body: ChangeRole, response: Acknowledged },
  "POST /api/users/{account_id}/revoke": { name: "revoke_user", response: Acknowledged },
  "POST /api/users/{account_id}/connect": { name: "connect_user", body: SetConnection, response: Acknowledged },
  "POST /api/users/{account_id}/disconnect": { name: "disconnect_user", body: SetConnection, response: Acknowledged },
  "GET /api/me/connections": { name: "list_connections", response: ChatConnections },
  "POST /api/me/connections": { name: "claim_connection", body: ClaimConnection, response: Acknowledged },
  "POST /api/me/disconnect": { name: "disconnect_self", body: SetConnection, response: Acknowledged },
  "GET /api/me": { name: "get_me", response: Me },
  "POST /api/me/name": { name: "set_owner_name", body: SetOwnerName, response: OwnerName },
  "GET /api/passkeys": { name: "list_passkeys", response: Passkey.array() },
  "POST /api/passkeys/{id}/remove": { name: "remove_passkey", response: Acknowledged },
  "POST /api/logout": { name: "logout", response: Acknowledged },
  "GET /api/owner-requests": { name: "owner_requests", response: RequestInbox },
  "GET /api/owner-requests/count": { name: "request_count", response: RequestCount },
  "GET /api/owner-requests/{id}/conversation": { name: "request_conversation", response: RequestConversation },
  "POST /api/owner-requests/{id}/instruction": { name: "instruct_owner_request", body: { multipart: CreateMessage, file: "file" }, response: RequestInbox },
  "POST /api/owner-requests/{id}": { name: "answer_owner_request", body: OwnerAnswer, response: RequestInbox },
  "GET /api/inbox": { name: "get_inbox", response: InboxItem.array() },
  "GET /api/push/key": { name: "get_push_key", response: PushKey },
  "POST /api/push/subscribe": { name: "subscribe_push", body: PushSubscription, response: Acknowledged },
  "POST /api/login/options": { name: "login_options", response: LoginOptions },
  "POST /api/login/finish": { name: "finish_login", body: LoginFinish, response: Acknowledged },
  "POST /api/register/options": { name: "register_options", body: RegisterOptionsRequest, response: RegisterOptions },
  "POST /api/register/finish": { name: "finish_register", body: RegisterFinish, response: Acknowledged },
  "POST /api/desktop/link": { name: "link_desktop", body: DesktopLinkRequest, response: DesktopCode },
  "GET /api/desktop/session": { name: "desktop_session", query: DesktopSessionQuery, response: "redirect" },
} as const;
