/** Full page navigation (discards all in-memory state). A module so tests can observe it. */
export function navigate(url: string): void {
  window.location.assign(url);
}
