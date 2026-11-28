import * as admin from 'firebase-admin';
import { onDocumentCreated } from 'firebase-functions/v2/firestore';

admin.initializeApp();

export const notifyOnNewMessage = onDocumentCreated(
  'chats/{chatId}/messages/{messageId}',
  async (event) => {
    const msg = event.data?.data();
    if (!msg || !msg.receiverId || !msg.senderId) return;

    const notifId = `msg_${event.params.messageId}`;
    await admin.firestore().collection('notifications').doc(notifId).set({
      notificationId: notifId,
      userId: msg.receiverId,
      title: 'New Voxa message',
      body: msg.isEncrypted ? 'Encrypted message received' : String(msg.messageText || '').slice(0, 120),
      type: 'message',
      relatedId: event.params.chatId,
      readStatus: false,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  }
);

export const notifyOnIncomingCall = onDocumentCreated('calls/{callId}', async (event) => {
  const call = event.data?.data();
  if (!call || !call.receiverId) return;

  const notifId = `call_${event.params.callId}`;
  const callType = call.callType === 'video' ? 'video' : 'audio';

  await admin.firestore().collection('notifications').doc(notifId).set({
    notificationId: notifId,
    userId: call.receiverId,
    title: `Incoming ${callType} call`,
    body: 'Tap to answer your private Voxa HD call',
    type: 'missed_call',
    relatedId: event.params.callId,
    readStatus: false,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  // Also wake up Android devices in background/doze via high-priority FCM data message
  const receiverUser = await admin.firestore().collection('users').doc(call.receiverId).get();
  const fcmToken = receiverUser.data()?.fcmToken as string | undefined;
  if (fcmToken) {
    await admin.messaging().send({
      token: fcmToken,
      android: {
        priority: 'high',
        ttl: 45_000,
      },
      data: {
        type: 'incoming_call',
        callId: event.params.callId,
        callType,
        title: `Incoming ${callType} call`,
        body: 'Tap to answer on Voxa',
      },
    });
  }
});
