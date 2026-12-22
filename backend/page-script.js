// This function runs inside every page the engine opens. It replaces the few pieces of
// native Chromium UI that cannot be seen in a streamed page.
export function pageScript() {
  if (window.__skerryReady) return;
  Object.defineProperty(window, '__skerryReady', { value: true });

  // Native dropdown lists are drawn outside the page, so they would be invisible.
  // Send the choices to the frontend, which draws its own list.
  const openSelect = async (event, select) => {
    if (select.disabled || select.multiple || select.size > 1 || !window.__skerrySelect) return;
    event.preventDefault();
    select.focus();
    const options = [...select.options].slice(0, 1000).map((o) => ({
      label: (o.label || o.text).slice(0, 200),
      disabled: o.disabled || !!o.parentElement?.disabled,
      group: o.parentElement?.tagName === 'OPTGROUP' ? o.parentElement.label : '',
    }));
    const picked = await window.__skerrySelect({ options, selected: select.selectedIndex });
    if (!Number.isInteger(picked) || picked < 0 || picked === select.selectedIndex) return;
    select.selectedIndex = picked;
    select.dispatchEvent(new Event('input', { bubbles: true }));
    select.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const findSelect = (e) => e.composedPath().find((n) => n instanceof HTMLSelectElement);
  addEventListener('mousedown', (e) => {
    const select = e.isTrusted && e.button === 0 && findSelect(e);
    if (select) openSelect(e, select);
  }, true);
  addEventListener('keydown', (e) => {
    const select = e.isTrusted && (e.key === ' ' || e.key === 'Enter') && findSelect(e);
    if (select) openSelect(e, select);
  }, true);

  // Games take control of the mouse. The frontend then has to do the same on its side.
  document.addEventListener('pointerlockchange', () => window.__skerryLock?.(!!document.pointerLockElement));

  // The native right-click menu would also be invisible. The frontend has its own.
  addEventListener('contextmenu', (e) => e.preventDefault(), true);
}

// Extra script for Onion Mode only: WebRTC is the classic way a page can learn a real
// IP address behind a proxy, so it is removed completely.
export function noWebRTC() {
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel']) {
    try { delete window[name]; } catch { /* already gone */ }
    Object.defineProperty(window, name, { value: undefined, writable: false, configurable: false });
  }
}
