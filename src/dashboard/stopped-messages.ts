import type {AgentSession} from '@earendil-works/pi-coding-agent';
import type {ImageContent} from '@earendil-works/pi-ai';
import type {StoppedMessages} from './hub.ts';

/** Preserve attachments before Pi clears its queues and returns their text. */
export function clearSessionQueue(
  session: Pick<AgentSession, 'agent' | 'clearQueue'>,
): StoppedMessages {
  const {agent} = session;
  const steeringMode = agent.steeringMode;
  const followUpMode = agent.followUpMode;
  const messages = new Set<
    ReturnType<typeof agent.peekQueuedMessages>[number]
  >();
  try {
    agent.steeringMode = 'all';
    agent.followUpMode = 'all';
    for (const message of agent.peekQueuedMessages()) messages.add(message);
    agent.clearSteeringQueue();
    for (const message of agent.peekQueuedMessages()) messages.add(message);
  } finally {
    agent.steeringMode = steeringMode;
    agent.followUpMode = followUpMode;
  }
  const queued = session.clearQueue();
  const images: ImageContent[] = [];
  for (const message of messages) {
    if (message.role !== 'user' || !Array.isArray(message.content)) continue;
    for (const part of message.content)
      if (part.type === 'image') images.push(part);
  }
  return {...queued, ...(images.length ? {images} : {})};
}

export function appendStoppedMessages(
  target: StoppedMessages,
  queued: StoppedMessages,
): void {
  target.steering.push(...queued.steering);
  target.followUp.push(...queued.followUp);
  if (queued.images?.length) (target.images ??= []).push(...queued.images);
}
