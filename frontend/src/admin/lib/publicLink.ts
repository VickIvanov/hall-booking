/** Public booking link for the current deployment (origin of the admin app, so dev and docker both work). */
export function publicLink(slug: string): string {
  return `${window.location.origin}/b/${slug}`;
}
