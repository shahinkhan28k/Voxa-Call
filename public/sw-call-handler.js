/* Service Worker helper for Voxa background Web Push & incoming call notifications */
self.addEventListener('push', (event) => {
  if (!event.data) return;

  let payload = {};
  try {
    payload = event.data.json();
  } catch {
    payload = { title: 'Voxa', body: event.data.text() };
  }

  const type = payload.type || 'incoming_call';
  const callId = payload.callId || '';

  if (type === 'call_ended' && callId) {
    event.waitUntil(
      self.registration.getNotifications({ tag: `call_${callId}` }).then((list) => {
        list.forEach((n) => n.close());
      })
    );
    return;
  }

  if (type === 'incoming_call') {
    const callType = payload.callType === 'video' ? 'video' : 'audio';
    const callerName = payload.callerName || 'Voxa Contact';
    const title = payload.title || `Incoming ${callType} call`;
    const body = payload.body || `${callerName} is calling you on Voxa`;

    event.waitUntil(
      self.registration.showNotification(title, {
        body,
        tag: callId ? `call_${callId}` : 'voxa_incoming_call',
        icon: '/pwa-192x192.png',
        badge: '/pwa-192x192.png',
        requireInteraction: true,
        renotify: true,
        vibrate: [400, 150, 400, 150, 400, 150, 400],
        actions: [
          { action: 'answer', title: 'Answer' },
          { action: 'decline', title: 'Decline' },
        ],
        data: {
          type: 'incoming_call',
          callId,
          callType,
          callerName,
          url: callId ? `/?callId=${encodeURIComponent(callId)}` : '/',
        },
      })
    );
    return;
  }

  event.waitUntil(
    self.registration.showNotification(payload.title || 'Voxa', {
      body: payload.body || 'New private activity',
      tag: payload.tag || 'voxa_activity',
      icon: '/pwa-192x192.png',
      badge: '/pwa-192x192.png',
      data: {
        url: payload.url || '/',
      },
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = (event.notification && event.notification.data) || {};
  const callId = data.callId || '';
  const action = event.action || '';

  if (action === 'decline' && callId) {
    event.waitUntil(
      self.clients
        .matchAll({ type: 'window', includeUncontrolled: true })
        .then((clientList) => {
          for (const client of clientList) {
            client.postMessage({ type: 'VOXA_DECLINE_CALL', callId });
          }
          if (clientList.length === 0 && self.clients.openWindow) {
            return self.clients.openWindow(`/?callId=${encodeURIComponent(callId)}&callAction=decline`);
          }
          return undefined;
        })
    );
    return;
  }

  const autoAccept = action === 'answer';
  const targetUrl = callId
    ? `/?callId=${encodeURIComponent(callId)}${autoAccept ? '&autoAccept=1' : ''}`
    : data.url || '/';

  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((clientList) => {
        for (const client of clientList) {
          if ('focus' in client) {
            client.focus();
            if (callId) {
              client.postMessage({
                type: autoAccept ? 'VOXA_ANSWER_CALL' : 'CLARO_FOCUS_CALL',
                callId,
                autoAccept,
              });
            }
            return client;
          }
        }
        if (self.clients.openWindow) {
          return self.clients.openWindow(targetUrl);
        }
        return undefined;
      })
  );
});
