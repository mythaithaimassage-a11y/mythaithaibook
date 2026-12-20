export function companyInvitationDraft({ recipients, organization, joinUrl }) {
  const addresses = [...new Set(String(recipients || '').split(/[,;\n]+/).map((value) => value.trim()).filter(Boolean))];
  const invalid = addresses.filter((address) => !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(address));
  const subject = `Join ${organization || 'your company'}'s Platinum wellness program`;
  const body = `Hello,\n\nYou're invited to join ${organization || 'your company'}'s Platinum wellness program with MY THAI THAI.\n\nSign up here:\n${joinUrl}\n\nAfter signing up, contact MY THAI THAI to book. Sessions use the company's shared prepaid hours, subject to availability.\n\nThank you`;
  const bcc = addresses.join(',');
  const gmail = new URL('https://mail.google.com/mail/');
  gmail.search = new URLSearchParams({ view: 'cm', fs: '1', bcc, su: subject, body }).toString();
  const outlook = new URL('https://outlook.office.com/mail/deeplink/compose');
  outlook.search = new URLSearchParams({ bcc, subject, body }).toString();
  const mailto = `mailto:?bcc=${encodeURIComponent(bcc)}&subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  return { addresses, invalid, mailto, gmail: gmail.href, outlook: outlook.href };
}