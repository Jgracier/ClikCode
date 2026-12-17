/** One chat acting on another on this machine (the Orchestrator role, session/roles.ts): a message handed to its worker, which runs
 * it now or queues it behind the turn it is in, and a Stop. Neither waits for the other chat's answer: the Orchestrator is told when
 * it finishes (worker/chat-finished.ts). */
import { randomUUID } from 'node:crypto';
import { WorkerClient } from './client.js';
import { cancelOrigin, type WorkerEvent } from './protocol.js';
import { quiet } from '../runtime/lifecycle-log.js';

/** How long the worker has to say what it did with the message; silence after it is taken as sent. */
const RECEIPT_MS = 15_000;

export type Delivered = 'started' | 'queued' | 'sent';

/** The message to chat `sessionId`, as its own person's words: started now, queued behind its turn, or (no answer in time) sent. */
export async function messageChat(sessionId: string, text: string): Promise<Delivered> {
  const words = text.trim();
  if (!words) throw new Error('message is required');
  const client = await WorkerClient.attachExisting(sessionId).catch(quiet('worker/chat-deliver')) ?? await WorkerClient.attach(sessionId);
  try {
    if (client.initialEvent?.type === 'attach-rejected') throw new Error(`That chat could not be reached: ${client.initialEvent.reason}`);
    const sendId = randomUUID();
    const receipt = new Promise<Delivered>((resolve, reject) => {
      const timer = setTimeout(() => { client.off('event', onEvent); resolve('sent'); }, RECEIPT_MS);
      const settle = (done: () => void) => { clearTimeout(timer); client.off('event', onEvent); done(); };
      const onEvent = (event: WorkerEvent): void => {
        if (event.type === 'submit-queued') settle(() => resolve('queued'));
        else if (event.type === 'waiting-start') settle(() => resolve('started'));
        else if (event.type === 'submit-rejected' && (!event.sendId || event.sendId === sendId)) settle(() => reject(new Error(event.message)));
      };
      client.on('event', onEvent);
    });
    client.send({ type: 'submit', text: words, echo: true, sendId });
    return await receipt;
  } finally {
    client.send({ type: 'detach' });
    client.close();
  }
}

/** Stop chat `sessionId`'s turn. False: nothing of it is running. */
export async function stopChat(sessionId: string): Promise<boolean> {
  const client = await WorkerClient.attachExisting(sessionId).catch(quiet('worker/chat-deliver'));
  if (!client) return false;
  try {
    const snapshot = client.initialEvent;
    if (snapshot?.type !== 'snapshot' || !snapshot.live) return false;
    client.send({ type: 'cancel', restoreDraft: false, origin: cancelOrigin('scripted', 'programmatic') });
    return true;
  } finally {
    client.send({ type: 'detach' });
    client.close();
  }
}

/** `/stop`: end chat `sessionId`'s turn AND the servers and background commands it started. The only way a chat's own work is ended
 * from the chat: Esc and Ctrl+C stop the turn and leave it running. False: the chat has no worker running. */
export async function stopChatAndWork(sessionId: string): Promise<boolean> {
  const client = await WorkerClient.attachExisting(sessionId).catch(quiet('worker/chat-deliver'));
  if (!client) return false;
  try {
    client.send({ type: 'cancel', restoreDraft: false, origin: cancelOrigin('window', 'stop-command') });
    return true;
  } finally {
    client.send({ type: 'detach' });
    client.close();
  }
}
