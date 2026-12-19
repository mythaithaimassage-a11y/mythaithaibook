export type ScannedGoldCard =
  | { kind: 'card'; token: string }
  | { kind: 'canva'; url: string };

export function parseGoldCardLink(value: string, appOrigin: string): ScannedGoldCard {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error('Scan a valid Gold card QR code or paste its full card link.');
  }
  if (url.username || url.password) {
    throw new Error('Scan a valid Gold card QR code or paste its full card link.');
  }
  if (url.protocol === 'https:' && url.host === 'www.canvaqr.com') {
    return { kind: 'canva', url: url.href };
  }
  const isAppOrigin = url.origin === appOrigin || url.origin === 'https://mythaithaibook.vercel.app';
  const match = /^\/card\/([A-Za-z0-9_-]{43})\/?$/.exec(url.pathname);
  if (!isAppOrigin || !match) {
    throw new Error('This QR code is not a Gold card link for this app.');
  }
  return { kind: 'card', token: match[1] };
}
