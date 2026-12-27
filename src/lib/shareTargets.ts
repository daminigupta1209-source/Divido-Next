import { isTouchDevice } from './nativeShare';

// Links opened by the share buttons (invite, after-expense and reminder boxes).

// Telegram shows `url` itself, above the text, so the link is taken out of the
// message; otherwise it would appear twice.
export function telegramShareUrl(message: string, url?: string): string {
  const link = url || message.match(/https?:\/\/\S+/)?.[0] || 'https://www.fussky.com';
  const text = message
    .split('\n')
    .map((line) => {
      if (!line.includes(link)) return line;
      const rest = line.replace(link, '').trim();
      // "See the details: <link>" → nothing useful left without the link.
      return rest.endsWith(':') ? '' : rest;
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .replace(/:$/, '');
  return `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(text)}`;
}

// Computers often have no email app set up, so `mailto:` does nothing there.
// Everyone signs in with Google, so open Gmail in the browser instead.
export function emailShareUrl(subject: string, message: string): string {
  const s = encodeURIComponent(subject);
  const b = encodeURIComponent(message);
  return isTouchDevice()
    ? `mailto:?subject=${s}&body=${b}`
    : `https://mail.google.com/mail/?view=cm&fs=1&su=${s}&body=${b}`;
}

// Texting only works from a phone (or a tablet with a texting app).
export const canShareBySms = isTouchDevice;
