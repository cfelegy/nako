// Show push notifications and open their chats without intercepting page requests.
importScripts('/push-api.js')
self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()))

self.addEventListener('push', event => {
  event.waitUntil(showOwnerNotification(event.data))
})

// A subscription can outlive the owner's session in this browser.
async function showOwnerNotification(payload) {
  try {
    const me = await getMe()
    if (me?.signed_in !== true || me.role !== 'owner') return
  } catch {
    return
  }
  let data = {}
  try {
    data = payload ? payload.json() : {}
  } catch {}
  return self.registration.showNotification(data.title || 'Nako', {
    body: data.body || '',
    tag: data.session || 'nako',
    renotify: true,
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    data: { session: data.session || null }
  })
}

self.addEventListener('notificationclick', event => {
  event.notification.close()
  const session = event.notification.data?.session
  const target = session ? `/#/c/${session}` : '/'
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      for (const client of windows) {
        if (new URL(client.url).origin === self.location.origin) {
          await client.focus()
          return client.navigate(target)
        }
      }
      return self.clients.openWindow(target)
    })()
  )
})
