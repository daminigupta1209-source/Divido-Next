import { afterEach, describe, expect, it, vi } from 'vitest';
import { canShareBySms, emailShareUrl, telegramShareUrl } from './shareTargets';

const device = (touch: boolean) =>
  vi.stubGlobal('window', { matchMedia: () => ({ matches: touch }) });
const LINK = 'https://www.fussky.com/?joinGroupId=abc';
const params = (u: string) => new URL(u).searchParams;

describe('telegramShareUrl', () => {
  it('sends the invite link once', () => {
    const p = params(telegramShareUrl(`Hey! Join "Raipur" 💸\n${LINK}`, LINK));
    expect(p.get('url')).toBe(LINK);
    expect(p.get('text')).toBe('Hey! Join "Raipur" 💸');
  });
  it('leaves no dangling colon after an expense', () => {
    const p = params(telegramShareUrl(`Added "Taxi"\nJoin to track & settle:\n${LINK}`, LINK));
    expect(p.get('text')).toBe('Added "Taxi"\nJoin to track & settle');
  });
  it('finds the link inside a reminder and keeps the payment details', () => {
    const p = params(telegramShareUrl(`Please settle ₹50.\n\nSee the details: ${LINK}\n\nPay UPI ID:\nUPI ID: a@b\nAmount: ₹50`));
    expect(p.get('url')).toBe(LINK);
    expect(p.get('text')).toBe('Please settle ₹50.\n\nPay UPI ID:\nUPI ID: a@b\nAmount: ₹50');
  });
});

describe('email and SMS', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('opens Gmail on computers and hides SMS', () => {
    device(false);
    const u = new URL(emailShareUrl('Join me', `Hi & hello\n${LINK}`));
    expect(u.host).toBe('mail.google.com');
    expect(u.searchParams.get('su')).toBe('Join me');
    expect(u.searchParams.get('body')).toBe(`Hi & hello\n${LINK}`);
    expect(canShareBySms()).toBe(false);
  });
  it('uses the phone email app and keeps SMS', () => {
    device(true);
    expect(emailShareUrl('Join me', 'Hi')).toBe('mailto:?subject=Join%20me&body=Hi');
    expect(canShareBySms()).toBe(true);
  });
});
