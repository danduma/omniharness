/**
 * Opens an external sign-in page as a sized popup so the app stays visible
 * beside it on desktop. Mobile browsers ignore the size and use their own
 * full-screen view; that part is outside the page's control.
 */
export function openSignInPopup(url: string) {
  const width = Math.min(520, window.screen.availWidth);
  const height = Math.min(720, window.screen.availHeight);
  const left = Math.max(0, Math.round((window.screen.availWidth - width) / 2));
  const top = Math.max(0, Math.round((window.screen.availHeight - height) / 2));
  window.open(url, "claude-sign-in", `popup,width=${width},height=${height},left=${left},top=${top},noopener,noreferrer`);
}
