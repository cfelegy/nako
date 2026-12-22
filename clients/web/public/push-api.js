// Generated from Portal by bun run contracts. Do not edit.
async function getMe() {
  const response = await fetch("/api/me", { cache: 'no-store', credentials: 'same-origin' })
  return response.ok ? response.json() : null
}
