/** Date → ISO UTC string ("...Z"); null-safe. Use for every timestamptz going into a DTO. */
export function toIso(value: Date): string;
export function toIso(value: Date | null): string | null;
export function toIso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}
