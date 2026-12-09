/**
 * Escapes a value for safe interpolation into an HTML string (e.g. SweetAlert `html` templates).
 * Use it for any user-entered value, such as vehicle data typed on the public guest form.
 */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
