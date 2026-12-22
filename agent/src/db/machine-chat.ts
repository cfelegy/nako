// Durable even after the live grant disappears: these chats must never become ordinary host chats.
export const MACHINE_CHAT_PREFIX = "machine-";
export const machineChat = (chat?: string | null) => chat?.startsWith(MACHINE_CHAT_PREFIX);
