// Every message the demo prints passes through a redactor (Phase 4a spec 8.2 step 9): it removes
// the generated passwords (raw and URL-encoded) and the credentials part of any postgres:// URL,
// so an error from a driver or a child that quotes a connection string never shows a password.

const URL_CREDENTIALS_RE = /\b(postgres(?:ql)?:\/\/)[^\s/@]*@/gi;

export type Redactor = (text: string) => string;

export function createRedactor(secrets: readonly string[]): Redactor {
  const needles = [
    ...new Set(secrets.filter((s) => s.length >= 4).flatMap((s) => [s, encodeURIComponent(s)])),
  ].sort((a, b) => b.length - a.length);
  return (text: string): string => {
    let out = text.replace(URL_CREDENTIALS_RE, '$1***@');
    for (const n of needles) out = out.split(n).join('***');
    return out;
  };
}
