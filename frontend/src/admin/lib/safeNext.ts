/** Only same-app admin paths are accepted as `next` after login (no open redirects). */
export function safeAdminNext(next: string | null): string | null {
  return next && next.startsWith('/admin') && !next.startsWith('//') ? next : null;
}
