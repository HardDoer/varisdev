export function setConversationProgress(element, message, pending) {
  element.toggleAttribute('data-pending', pending);
  if (element.textContent !== message) element.textContent = message;
}
