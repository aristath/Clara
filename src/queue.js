// Pi 1.5.2 exposes whole-queue clearing, but no individual queue editor. Keep
// its actual messages (including images) and rebuild synchronously so delivery
// cannot race an edit. Its enqueue helpers avoid rerunning input hooks.
export function editQueue(session, request) {
  if (!['steering', 'followUp'].includes(request.queue) || !Number.isInteger(request.index)) throw new Error('Choose a queued message.');
  const texts = request.queue === 'steering' ? session.getSteeringMessages() : session.getFollowUpMessages();
  if (texts[request.index] !== request.text) throw new Error('This message has already moved. Refresh the queue.');
  if (request.action !== 'send' && (request.action !== 'edit' || typeof request.replacement !== 'string' || !request.replacement.trim() || request.replacement.length > 1024 * 1024)) throw new Error('Write a message before saving.');
  const agent = session.agent;
  const queues = {steering:[...agent.steeringQueue.messages],followUp:[...agent.followUpQueue.messages]};
  const target = queues[request.queue].filter(message => message.role === 'user')[request.index];
  if (!target) throw new Error('This queued message is unavailable.');
  if (request.action === 'send') {
    queues[request.queue].splice(queues[request.queue].indexOf(target), 1);
    queues.steering.push(target);
  } else target.content = [{ type: 'text', text: request.replacement }, ...(Array.isArray(target.content)?target.content.filter(block => block.type !== 'text'):[])];
  for(const messages of Object.values(queues))for(const message of messages)session._queuedMessagesWithImages.delete(message);
  session.clearQueue();
  for (const [kind, messages] of Object.entries(queues)) for (const message of messages) {
    if (message.role !== 'user') { agent[kind === 'steering' ? 'steer' : 'followUp'](message); continue; }
    const text = typeof message.content === 'string' ? message.content : message.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
    const images = Array.isArray(message.content) ? message.content.filter(block => block.type === 'image') : undefined;
    if (kind === 'steering') void session._queueSteer(text, images);
    else void session._queueFollowUp(text, images);
    agent[kind === 'steering' ? 'steeringQueue' : 'followUpQueue'].messages.at(-1).timestamp=message.timestamp;
  }
}
