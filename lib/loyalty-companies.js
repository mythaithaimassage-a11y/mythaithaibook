export function loyaltyCompanyDirectory(rows) {
  return rows.filter((row) => String(row[0] || '').trim()).map((row) => ({
    organization: String(row[0]).trim(), companyId: row[1] || '', companyContactEmail: row[2] || '',
  }));
}

export function groupPlatinumCompanies(directory, members) {
  const companies = new Map();
  for (const company of directory || []) {
    const name = String(company.organization || '').trim();
    const key = name.toLowerCase();
    if (name && !companies.has(key)) companies.set(key, { name, companyId: company.companyId, companyContactEmail: company.companyContactEmail, members: [] });
  }
  for (const member of members || []) {
    const name = String(member.organization || '').trim();
    if (member.membershipType !== 'platinum' || !name) continue;
    const key = name.toLowerCase();
    if (!companies.has(key)) companies.set(key, { name, members: [] });
    companies.get(key).members.push(member);
  }
  return [...companies.values()].sort((first, second) => first.name.localeCompare(second.name));
}