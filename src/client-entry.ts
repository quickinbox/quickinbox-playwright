// `@quickinbox/playwright/client`: the QuickInbox client without the Playwright
// fixtures, for global setup files, scripts and other test runners.
export { QuickInbox, DEFAULT_BASE_URL } from './client.js';
export type { QuickInboxOptions, CreateInboxOptions, SendEmailOptions, SendEmailResult, TotpCode, TotpSource } from './client.js';
export { Inbox } from './inbox.js';
export type { NamespaceInfo, WaitForEmailOptions, WaitForCodeOptions, WaitForLinkOptions, ExpectNoEmailOptions } from './inbox.js';
export { Email, Attachment } from './email.js';
export type { EmailHeader } from './email.js';
export { Phone, SmsClient, SmsMessage } from './sms.js';
export type { PhoneNumberInfo, WaitForSmsOptions } from './sms.js';
export { QuickInboxError, isQuickInboxError } from './errors.js';
export type { QuickInboxErrorCode } from './errors.js';
export { findCode, findLink, extractLinks, htmlToText } from './extract.js';
export type { CodeOptions, CodeSource, LinkInfo, LinkOptions } from './extract.js';
export type { TextMatcher } from './util.js';
