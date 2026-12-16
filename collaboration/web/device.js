// Only bundled assets can invoke the two macOS Keychain commands.
export const desktop = location.protocol === "tauri:";
export const pilot = desktop || document.body.hasAttribute("data-pilot");
export function address(value) {
  const url = new URL(value);
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
      !(url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1")))
    throw new Error("Use your private HTTPS address or a 127.0.0.1 tunnel.");
  return url.origin;
}

// Browser fallback. A non-exportable key and ciphertext stay in this origin's
// browser profile. As with any browser storage, use only a trusted service.
async function record(operation) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open("dev.blimp.pilot", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("devices");
    request.onsuccess = () => resolve(request.result);
    request.onerror = reject;
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("devices", "readwrite");
      const request = operation(tx.objectStore("devices"));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = reject;
    });
  } finally { db.close(); }
}
export async function loadDevice() {
  if (desktop) return JSON.parse(await window.__TAURI_INTERNALS__.invoke("read_device"));
  const item = await record(store => store.get("current"));
  if (!item) return null;
  const bytes = await crypto.subtle.decrypt({ name: "AES-GCM", iv: item.iv }, item.key, item.data);
  return JSON.parse(new TextDecoder().decode(bytes));
}
export async function saveDevice(device) {
  if (desktop) return window.__TAURI_INTERNALS__.invoke("save_device", { value: device ? JSON.stringify(device) : null });
  if (!device) return record(store => store.delete("current"));
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["decrypt", "encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(device)));
  return record(store => store.put({ iv, key, data }, "current"));
}
