export function companyInvitationDraft({ organization, joinUrl }) {
  const subject = `Join ${organization || 'your company'}'s Platinum wellness program`;
  const body = `Hello,\n\nYou're invited to join ${organization || 'your company'}'s Platinum wellness program with MY THAI THAI MASSAGE AND WELLNESS INC.\n\nMY THAI THAI is a top-rated massage and wellness provider, and we're privileged to offer this benefit to our team. We hope it gives you an opportunity to take time for your well-being.\n\nSign up for your Platinum membership:\n${joinUrl}\n\nComplete the short form with your name and work email. Once enrolled, you can book an appointment with MY THAI THAI. Sessions use your company's shared prepaid hours and are subject to the available balance and appointment availability.\n\nWe look forward to sharing this wellness benefit with you.\n\nThank you`;
  const gmail = new URL('https://mail.google.com/mail/');
  gmail.search = new URLSearchParams({ view: 'cm', fs: '1', su: subject, body }).toString();
  const outlook = new URL('https://outlook.office.com/mail/deeplink/compose');
  outlook.search = new URLSearchParams({ subject, body }).toString();
  const mailto = `mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  return { mailto, gmail: gmail.href, outlook: outlook.href };
}