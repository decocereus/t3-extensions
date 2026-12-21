export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const dialog = document.createElement("dialog");
    const content = document.createElement("textarea");
    content.readOnly = true;
    content.value = text;
    content.setAttribute("aria-label", "Text to copy");
    const close = document.createElement("button");
    close.textContent = "Done";
    close.onclick = () => dialog.close();
    dialog.onclose = () => dialog.remove();
    dialog.append("Clipboard unavailable. Copy the selected text.", content, close);
    document.body.append(dialog);
    dialog.showModal();
    content.select();
    return false;
  }
}
