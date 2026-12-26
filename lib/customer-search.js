function quickBookingSuggestions(customers, search) {
  const term = search.trim().toLowerCase();
  const phoneTerm = /^[+\d\s().-]+$/.test(term) ? term.replace(/\D/g, '') : '';
  const suggestions = new Map();
  const add = (customer, name, kind, inferred) => {
    const identity = customer.email.trim().toLowerCase() || customer.phone.replace(/\D/g, '');
    const key = `${identity}|${name.toLowerCase()}`;
    const previous = suggestions.get(key);
    if (!previous || (previous.inferred && !inferred)) suggestions.set(key, { ...customer, name, kind, inferred });
  };
  for (const customer of customers) {
    const name = customer.name.trim();
    const parts = name.split(/\s*(?:&|\s+and\s+)\s*/i).map((part) => part.trim());
    const combined = parts.length > 1 && parts.every(Boolean);
    add(customer, name, combined ? 'together' : 'individual', false);
    if (!combined || parts.length !== 2 || parts[0].toLowerCase() === parts[1].toLowerCase()) continue;
    const contactMatches = customer.email.toLowerCase().includes(term) || customer.phone.toLowerCase().includes(term) ||
      Boolean(phoneTerm && customer.phone.replace(/\D/g, '').includes(phoneTerm));
    for (const part of parts) {
      if (contactMatches || part.toLowerCase().includes(term)) add(customer, part, 'individual', true);
    }
  }
  return [...suggestions.values()].sort((a, b) => {
    const rank = (customer) => customer.name.toLowerCase() === term ? 0 : customer.kind === 'individual' ? 1 : 2;
    return rank(a) - rank(b);
  }).slice(0, 8);
}

export async function searchBookingCustomers(bigquery, {
  projectId, datasetId, tableId, wixContactsTableId = '', branchNames = null, search, includeNameVariants = false,
}) {
  if (typeof search !== 'string' || !search.trim() || search.length > 150) {
    throw Object.assign(new Error('Enter a name, email or phone number (up to 150 characters).'), { statusCode: 400 });
  }
  if (!/^[\w-]+$/.test(projectId) || !/^\w+$/.test(datasetId) || !/^\w+$/.test(tableId) ||
      (wixContactsTableId && (!/^\w+$/.test(wixContactsTableId) || wixContactsTableId === tableId))) {
    throw new Error('Invalid customer search table configuration.');
  }
  const ref = (table) => `\`${projectId}.${datasetId}.${table}\``;
  const sources = [
    `SELECT customer_name AS name, email, phone, created_at AS updated_at, 0 AS priority
     FROM ${ref(tableId)}${branchNames === null ? '' : ' WHERE LOWER(TRIM(branch_name)) IN UNNEST(@branchNames)'}`,
  ];
  if (branchNames === null && wixContactsTableId) {
    const [exists] = await bigquery.dataset(datasetId).table(wixContactsTableId).exists();
    if (exists) sources.push(`SELECT name, email, phone, imported_at AS updated_at, 1 AS priority FROM ${ref(wixContactsTableId)}`);
  }
  const [customers] = await bigquery.query({
    query: `WITH customers AS (${sources.join(' UNION ALL ')}),
      normalized AS (
        SELECT TRIM(COALESCE(name, '')) AS name, LOWER(TRIM(COALESCE(email, ''))) AS email,
          TRIM(COALESCE(phone, '')) AS phone, updated_at, priority
        FROM customers
      ),
      matches AS (
        SELECT *, CASE WHEN email != '' THEN CONCAT('email:', email)
          ELSE CONCAT('phone:', REGEXP_REPLACE(phone, r'[^0-9]', '')) END AS identity
        FROM normalized
        WHERE (email != '' OR phone != '') AND (
          STRPOS(LOWER(name), @search) > 0 OR STRPOS(email, @search) > 0
          OR STRPOS(LOWER(phone), @search) > 0
          OR (@phoneSearch != '' AND STRPOS(REGEXP_REPLACE(phone, r'[^0-9]', ''), @phoneSearch) > 0)
        )
      )
      SELECT name, email, phone FROM matches
      QUALIFY ROW_NUMBER() OVER (PARTITION BY identity${includeNameVariants ? ", LOWER(name)" : ''} ORDER BY priority, updated_at DESC, name, phone) = 1
      ORDER BY CASE WHEN LOWER(name) = @search OR email = @search THEN 0 ELSE 1 END, name, email, phone
      LIMIT ${includeNameVariants ? 40 : 8}`,
    params: {
      search: search.trim().toLowerCase(),
      phoneSearch: /^[+\d\s().-]+$/.test(search.trim()) ? search.replace(/\D/g, '') : '',
      ...(branchNames === null ? {} : { branchNames: [...branchNames] }),
    },
    ...(branchNames === null ? {} : { types: { branchNames: ['STRING'] } }),
  });
  return { customers: includeNameVariants ? quickBookingSuggestions(customers, search) : customers };
}
