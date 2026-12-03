import "./style.css";
export const app = document.querySelector<HTMLElement>("#app")!;
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text = "",
  cls = "",
): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  n.textContent = text;
  if (cls) n.className = cls;
  return n;
}
export function button(
  text: string,
  action: () => unknown,
  cls = "",
): HTMLButtonElement {
  const b = el("button", text, cls);
  b.onclick = () => {
    try {
      Promise.resolve(action()).catch(notice);
    } catch (e) {
      notice(e);
    }
  };
  return b;
}
export async function send(msg: object) {
  const result = await chrome.runtime.sendMessage(msg);
  if (result?.error) throw new Error(result.error);
  return result;
}
export function notice(error: unknown) {
  const n = el(
    "p",
    error instanceof Error ? error.message : String(error),
    "notice",
  );
  app.prepend(n);
  setTimeout(() => n.remove(), 10000);
}
